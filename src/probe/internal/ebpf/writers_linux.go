//go:build linux && amd64

package ebpf

import (
	"errors"
	"io"
	"maps"
	"syscall"

	"github.com/cilium/ebpf"
)

func (c *Capture) SetTxgWriters(enabled bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if !enabled {
		if c.report.WriterState == WriterOff {
			return
		}
		if err := c.stopWriters(); err != nil {
			c.writerStatus(WriterFailed, err.Error())
		} else {
			c.writerStatus(WriterOff, "")
		}
		return
	}

	if c.txgWriters != nil {
		return
	}
	if err := c.startWriters(); err != nil {
		state := WriterFailed
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.EOPNOTSUPP) {
			state = WriterUnsupported
		}
		c.writerStatus(state, err.Error())
		return
	}
	c.writerStatus(WriterPartial, "Waiting to verify TXG writer capture")
}

func (c *Capture) startWriters() error {
	for _, p := range unitParts[UnitTxgWriters] {
		specs := partHooks[p]
		if c.programs[specs[0].program] != nil {
			continue
		}
		programs := make([]string, 0, len(specs))
		for _, spec := range specs {
			programs = append(programs, spec.program)
		}
		if err := c.loadPrograms(c.spec, programs); err != nil {
			return err
		}
		delete(c.loadErrs, string(p))
	}
	if !c.bytes {
		if err := clearWriterStash(c.maps.ZplCalls); err != nil {
			return err
		}
	}

	writers, err := newStream[spinwatchTxgWriterKey, perCPU](&c.writerMaps, c.spec, StreamTxgWriters, c.maps.TxgWriters)
	if err != nil {
		return errors.Join(err, c.releaseWriterStream())
	}
	links, err := attachWriterParts(c.attached, c.partLinks, c.attach)
	if err != nil {
		return errors.Join(err, c.releaseWriterStream())
	}
	c.beginWriterGeneration()
	// UNVALIDATED(#649): Verify live gate and link changes under load. A late return could otherwise leak across generations.
	if err := c.maps.WriterControl.Put(uint32(0), c.writerGeneration); err != nil {
		return errors.Join(err, closeParts(links), c.releaseWriterStream())
	}
	maps.Copy(c.partLinks, links)
	c.txgWriters = writers
	c.stash = kernelStash{c.maps.ZplCalls}
	c.txgCheck = TxgCheck{}
	return nil
}

func clearWriterStash(m *ebpf.Map) error {
	stash := kernelStash{m}
	entries, err := stash.entries()
	if err != nil {
		return err
	}
	for tid := range entries {
		if _, err := stash.remove(tid); err != nil {
			return err
		}
	}
	return nil
}

func closeParts(parts map[part][]io.Closer) error {
	var errs []error
	for _, links := range parts {
		errs = append(errs, closeAll(links))
	}
	return errors.Join(errs...)
}

func (c *Capture) stopWriters() error {
	errs := []error{c.maps.WriterControl.Put(uint32(0), uint32(0))}
	var running []Unit
	for _, u := range c.report.Units {
		if u.On {
			running = append(running, u.Unit)
		}
	}
	for _, p := range partsOnlyFor(UnitTxgWriters, running) {
		errs = append(errs, closeAll(c.partLinks[p]))
		delete(c.partLinks, p)
	}
	if c.txgWriters != nil {
		c.loseWriters()
	}
	return errors.Join(errs...)
}

func (c *Capture) beginWriterGeneration() {
	c.writerGeneration++
	if c.writerGeneration == 0 {
		c.writerGeneration++ // zero closes the gate
	}
	c.writerStarted = c.mono()
	c.writerSettled = c.writerStarted
}

// loseWriters reports writer rows as possibly missing back to the last watermark: any call that
// could still emit one started after it.
func (c *Capture) loseWriters() {
	from := c.writerSettled + 1
	if c.writerLossFrom == 0 || from < c.writerLossFrom {
		c.writerLossFrom = from
	}
	c.writerLossTo = c.mono()
}

// writerSettledAt is the latest time no call that committed into a TXG was still open; read it before
// the swap so calls returning later are either in that drain or still open.
// UNVALIDATED(#649): Assumes every dmu_tx_commit into a TXG precedes its spa_sync. A later commit would let a writer arrive after core accepted the set.
func writerSettledAt(stash stashMap, generation uint32, readAt uint64) (uint64, error) {
	entries, err := stash.entries()
	if err != nil {
		return 0, err
	}
	settled := readAt
	for _, call := range entries {
		if call.WriterGeneration == generation && call.TxgSpan > 0 && call.StartNs <= settled {
			settled = call.StartNs - 1
		}
	}
	return settled, nil
}

func (c *Capture) releaseWriterStream() error {
	errs := make([]error, 0, len(c.writerMaps))
	for _, m := range c.writerMaps {
		errs = append(errs, m.Close())
	}
	c.writerMaps, c.txgWriters = nil, nil
	if !c.bytes {
		c.stash = nil
	}
	return errors.Join(errs...)
}

func (c *Capture) writersRunning() bool {
	return c.report.WriterState == WriterOn || c.report.WriterState == WriterPartial
}

func (c *Capture) writerCalibration() map[string]bool {
	calibrated := make(map[string]bool)
	for dataset := range c.decode.datasets.active {
		pool := dataset.Pool()
		p := c.txgCheck.pools[pool]
		calibrated[pool] = p != nil && p.result == CheckConfirmed
	}
	return calibrated
}

func (c *Capture) writerStatus(state WriterState, reason string) {
	if c.report.WriterState == state && c.report.WriterReason == reason {
		return
	}
	c.report.WriterState, c.report.WriterReason = state, reason
	unit := UnitStatus{Unit: UnitTxgWriters, On: c.writersRunning(), Reason: reason}
	found := false
	for i, old := range c.report.Units {
		if old.Unit == UnitTxgWriters {
			c.report.Units[i] = unit
			found = true
		}
	}
	if !found {
		c.report.Units = append(c.report.Units, unit)
	}
	c.report.ReturnProbes = nil
	for _, p := range unitParts[UnitTxgWriters] {
		for _, l := range c.partLinks[p] {
			if ret, ok := l.(returnLink); ok {
				c.report.ReturnProbes = append(c.report.ReturnProbes, ret.status)
			}
		}
	}
	c.log.Info("eBPF writer capture changed", "state", state, "reason", reason)
}
