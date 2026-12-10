package ebpf

import (
	"errors"
	"io"
	"testing"
)

func TestWriterPartsRollBackOnAttachFailure(t *testing.T) {
	attached := map[Hook]string{}
	for _, spec := range coreHooks {
		attached[spec.hook] = spec.symbols[0]
	}
	var opened, closed int
	attach := func(spec hookSpec, symbol string) (io.Closer, error) {
		if spec.hook == HookCreateReturn {
			return nil, errors.New("attachment rejected")
		}
		opened++
		return writerTestLink(func() { closed++ }), nil
	}

	links, err := attachWriterParts(attached, nil, attach)
	if err == nil || len(links) != 0 || opened == 0 || opened != closed {
		t.Fatalf("partial attach left links: %v, opened=%d closed=%d err=%v", links, opened, closed, err)
	}

	shared := []io.Closer{writerTestLink(func() { t.Error("shared return link was closed") })}
	_, err = attachWriterParts(attached, map[part][]io.Closer{partReturns: shared}, attach)
	if err == nil || opened != closed {
		t.Fatalf("partial attach leaked optional links: opened=%d closed=%d err=%v", opened, closed, err)
	}
}

type writerTestLink func()

func (f writerTestLink) Close() error { f(); return nil }
