package iocapture

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

func TestFeedCursorAndOverlap(t *testing.T) {
	b := newFeed(3, time.UnixMilli(1000))
	seed := b.next
	b.record([]Row{
		{Kind: "activity", FirstMS: 1010, LastMS: 1030},
		{Kind: "disk_read", FirstMS: 1040, LastMS: 1050},
	}, 1005, 1040, 0, []Gap{{FromMS: 1020, ToMS: 1022}, {FromMS: 1023, ToMS: 1028}}, 4, false)

	first := b.read(0, nil, 0, nil)
	if first.FromMS != 1005 || first.ThroughMS != 1040 || first.Dropped != 4 ||
		len(first.Rows) != 2 || first.NextSeq != seed+2 || first.Generation == "" ||
		!reflect.DeepEqual(first.Gaps, []Gap{{FromMS: 1020, ToMS: 1028}}) {
		t.Fatalf("first drain = %+v", first)
	}
	query := b.read(0, &Gap{FromMS: 1030, ToMS: 1040}, 0, nil)
	if len(query.Rows) != 2 || query.FromMS != first.FromMS || query.ThroughMS != first.ThroughMS {
		t.Fatalf("inclusive overlap query = %+v", query)
	}
	query = b.read(0, &Gap{FromMS: 1031, ToMS: 1039}, 0, nil)
	if len(query.Rows) != 0 {
		t.Fatalf("disjoint query = %+v", query)
	}

	b.record([]Row{{Kind: "txg_sync", FirstMS: 1060, LastMS: 1060}}, 1005, 1055, 0, nil, 0, false)
	second := b.read(first.NextSeq, nil, 0, nil)
	if len(second.Rows) != 1 || second.Rows[0].Kind != "txg_sync" || second.NextSeq != first.NextSeq+1 ||
		second.Generation != first.Generation {
		t.Fatalf("second drain = %+v", second)
	}
	if got := b.read(second.NextSeq, nil, 0, nil); len(got.Rows) != 0 || got.NextSeq != second.NextSeq {
		t.Fatalf("caught-up drain = %+v", got)
	}
	restarted := newFeed(3, time.UnixMilli(2000))
	restarted.record([]Row{{Kind: "disk_read", FirstMS: 2010, LastMS: 2010}}, 2005, 2020, 0, nil, 0, false)
	if got := restarted.read(second.NextSeq, nil, 0, nil); !got.CursorReset || len(got.Rows) != 1 || got.FromMS != 2005 ||
		got.Generation == first.Generation {
		t.Fatalf("cursor from earlier process = %+v", got)
	}
	if got := b.read(second.NextSeq+100, nil, 0, nil); len(got.Rows) != 3 || got.NextSeq != second.NextSeq {
		t.Fatalf("cursor from a later sequence range = %+v", got)
	}
}

func TestPrimeAcknowledgesBothStreamsWithoutReplayingOrRemovingHistory(t *testing.T) {
	b := newFeed(1, time.UnixMilli(1000))
	rows := []Row{
		{Kind: "activity", FirstMS: 1020, LastMS: 1020},
		{Kind: "txg_writer", FirstMS: 1030, LastMS: 1030},
	}
	b.record(rows, 1000, 1040, 0, []Gap{{FromMS: 1010, ToMS: 1011}}, 3, false)
	b.settleWriters(1035)
	c := &Collector{feed: b, now: func() time.Time { return time.UnixMilli(1005).Add(feedAge) }}
	head := c.Prime()
	if head.Rows == nil || len(head.Rows) != 0 || head.Gaps == nil || len(head.Gaps) != 0 ||
		head.NextSeq != b.next || head.Dropped != 3 || head.CursorReset || head.Generation != b.generation ||
		head.FromMS != 1005 || head.ThroughMS != 1040 || head.WritersSettledMS != 1035 || b.backlog().Waiting != 0 {
		t.Fatalf("prime = %+v, backlog = %+v", head, b.backlog())
	}
	if history := c.Query(1005, 1040); !reflect.DeepEqual(history.Rows, rows) || len(history.Gaps) != 1 {
		t.Fatalf("lost retained wake evidence: %+v", history)
	}
	next := []Row{
		{Kind: "txg_writer", FirstMS: 1050, LastMS: 1050},
		{Kind: "disk_read", FirstMS: 1060, LastMS: 1060},
	}
	b.record(next, 1000, 1060, 0, nil, 0, false)
	got := c.Drain(head.NextSeq)
	if got.CursorReset || got.Dropped != head.Dropped || !reflect.DeepEqual(got.Rows, next) {
		t.Fatalf("first drain after prime = %+v", got)
	}
}

func TestFeedEvictionAdvancesCoveragePastAggregateEnd(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	primed := b.drain(0, 0, nil)
	seed := primed.NextSeq
	rows := []Row{
		{FirstMS: 1010, LastMS: 1030},
		{FirstMS: 1020, LastMS: 1020},
		{FirstMS: 1040, LastMS: 1040},
	}
	b.record(rows, 1005, 1040, 0, []Gap{{FromMS: 1011, ToMS: 1034, Stream: ebpf.StreamActivity}}, 1, false)
	got := b.read(seed, nil, 0, nil)
	if !got.CursorReset || got.Generation != primed.Generation || got.FromMS != 1031 || got.Dropped != 2 || len(got.Rows) != 2 ||
		!reflect.DeepEqual(got.Gaps, []Gap{{FromMS: 1031, ToMS: 1034, Stream: ebpf.StreamActivity}}) {
		t.Fatalf("after eviction = %+v", got)
	}

	if got := b.read(0, nil, 1041, nil); len(got.Rows) != 0 || got.FromMS != 0 || got.ThroughMS != 0 {
		t.Fatalf("read after all rows expired = %+v", got)
	}
	b.record(nil, 1005, 1080, 1050, nil, 0, false)
	got = b.read(seed, nil, 0, nil)
	if !got.CursorReset || got.Generation != primed.Generation || got.FromMS != 1050 || got.ThroughMS != 1080 ||
		len(got.Gaps) != 0 || len(got.Rows) != 0 {
		t.Fatalf("after time retention = %+v", got)
	}

	b.record(nil, 1005, 1080, 1050, []Gap{{FromMS: 1060, ToMS: 1070, Stream: ebpf.StreamDiskReads}}, 0, false)
	b.record(nil, 901, 900, 0, nil, 0, true)
	got = b.read(seed, nil, 0, nil)
	if !got.CursorReset || got.Generation == primed.Generation || got.FromMS != 0 || got.ThroughMS != 0 ||
		got.NextSeq != seed+4 || len(got.Gaps) != 0 {
		t.Fatalf("after clock reset = %+v", got)
	}
}

func TestFeedBoundsGapHistory(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	var gaps []Gap
	for i := range gapCapacity + 1 {
		at := int64(1005 + 2*i)
		gaps = append(gaps, Gap{FromMS: at, ToMS: at})
	}
	b.record(nil, 1005, gaps[len(gaps)-1].ToMS, 0, gaps, 0, false)
	got := b.read(0, nil, 0, nil)
	if len(got.Gaps) != gapCapacity || got.FromMS != 1006 || got.Gaps[0] != (Gap{FromMS: 1007, ToMS: 1007}) {
		t.Fatalf("gap count = %d, from = %d", len(got.Gaps), got.FromMS)
	}
}

func TestFeedMergesAndClipsGapsByScope(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	b.record(nil, 1005, 1030, 0, []Gap{
		{FromMS: 1014, ToMS: 1027, Stream: ebpf.StreamDiskReads},
		{FromMS: 1010, ToMS: 1018},
		{FromMS: 1012, ToMS: 1020, Stream: ebpf.StreamActivity},
	}, 0, false)
	b.record(nil, 1005, 1040, 1013, []Gap{
		{FromMS: 1019, ToMS: 1021},
		{FromMS: 1020, ToMS: 1030, Stream: ebpf.StreamActivity},
	}, 0, false)

	want := []Gap{
		{FromMS: 1015, ToMS: 1021},
		{FromMS: 1015, ToMS: 1030, Stream: ebpf.StreamActivity},
		{FromMS: 1015, ToMS: 1027, Stream: ebpf.StreamDiskReads},
	}
	for _, bounds := range []*Gap{nil, {FromMS: 1035, ToMS: 1040}} {
		got := b.read(0, bounds, 1015, nil)
		if got.FromMS != 1015 || got.ThroughMS != 1040 || !reflect.DeepEqual(got.Gaps, want) {
			t.Fatalf("feed for bounds %v = %+v, want gaps %v", bounds, got, want)
		}
	}
}

func TestFeedGapCapForgetsTheEarliestEndingGaps(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	gaps := []Gap{
		{FromMS: 1005, ToMS: 1015, Stream: ebpf.StreamActivity},
		{FromMS: 1007, ToMS: 1007},
		{FromMS: 1009, ToMS: 1030, Stream: ebpf.StreamTxgSyncs},
		{FromMS: 1012, ToMS: 1012, Stream: ebpf.StreamExecs},
	}
	for i := range gapCapacity - 2 {
		at := int64(1040 + 2*i)
		gaps = append(gaps, Gap{FromMS: at, ToMS: at, Stream: ebpf.StreamBytes})
	}
	through := gaps[len(gaps)-1].ToMS
	b.record(nil, 1005, through, 0, gaps, 0, false)
	got := b.read(0, nil, 0, nil)
	if got.FromMS != 1013 || got.ThroughMS != through || got.Dropped != 0 || len(got.Gaps) != gapCapacity ||
		got.Gaps[0] != (Gap{FromMS: 1013, ToMS: 1015, Stream: ebpf.StreamActivity}) {
		t.Fatalf("retained bounds = %d..%d, drops = %d, gaps = %d, first = %+v",
			got.FromMS, got.ThroughMS, got.Dropped, len(got.Gaps), got.Gaps[0])
	}
}

func TestFeedGapCapKeepsCoverageBehindALongRunningGap(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	gaps := []Gap{{FromMS: 1001, ToMS: 9000, Stream: ebpf.StreamExecs}}
	for i := range gapCapacity + 1 {
		at := int64(1010 + 2*i)
		gaps = append(gaps, Gap{FromMS: at, ToMS: at, Stream: ebpf.StreamBytes})
	}
	b.record(nil, 1001, 9000, 0, gaps, 0, false)
	got := b.read(0, nil, 0, nil)
	if got.FromMS != 1013 || len(got.Gaps) != gapCapacity ||
		got.Gaps[0] != (Gap{FromMS: 1013, ToMS: 9000, Stream: ebpf.StreamExecs}) {
		t.Fatalf("retained from = %d, gaps = %d, first = %+v", got.FromMS, len(got.Gaps), got.Gaps[0])
	}
}

func TestFeedGapJSONOmitsGlobalScope(t *testing.T) {
	encoded, err := json.Marshal([]Gap{
		{FromMS: 1010, ToMS: 1020},
		{FromMS: 1011, ToMS: 1018, Stream: ebpf.StreamDiskReads},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(encoded), `[{"from_ms":1010,"to_ms":1020},{"from_ms":1011,"to_ms":1018,"stream":"disk_reads"}]`; got != want {
		t.Errorf("gap JSON = %s, want %s", got, want)
	}
}

func TestWriterQueryWindowDoesNotWidenBaselineRows(t *testing.T) {
	b := newFeed(10, time.UnixMilli(100))
	b.record([]Row{
		{Kind: "txg_writer", Pool: "tank", FirstMS: 150, LastMS: 150},
		{Kind: "disk_read", Pool: "tank", FirstMS: 150, LastMS: 150},
		{Kind: "disk_read", Pool: "tank", FirstMS: 210, LastMS: 210},
	}, 100, 220, 100, nil, 0, false)
	feed := b.read(0, &Gap{FromMS: 200, ToMS: 220}, 100, nil, Gap{FromMS: 100, ToMS: 220})
	if len(feed.Rows) != 2 || feed.Rows[0].Kind != "txg_writer" || feed.Rows[1].FirstMS != 210 {
		t.Fatalf("rows = %+v", feed.Rows)
	}
}

func TestFeedEvictionCountsOnlyRowsNeverServed(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	cursor := b.next
	add := func(at int64) {
		b.record([]Row{{Kind: "activity", FirstMS: at, LastMS: at}}, 1005, at, 0, nil, 0, false)
	}
	for at := int64(1010); at < 1020; at++ {
		add(at)
		got := b.drain(cursor, 0, nil)
		if len(got.Rows) != 1 || got.CursorReset || got.Dropped != 0 {
			t.Fatalf("drain at %d = %+v, want one row and no loss", at, got)
		}
		cursor = got.NextSeq
	}
	for at := int64(1020); at < 1023; at++ {
		add(at)
	}
	if got := b.read(cursor, nil, 0, nil); got.Dropped != 1 || !got.CursorReset {
		t.Fatalf("after core fell behind = %+v, want one lost row", got)
	}
}

func TestConcurrentDrainAccountsForEveryRowOnce(t *testing.T) {
	const total = 200_000
	b := newFeed(4, time.UnixMilli(1000))
	cursor := b.drain(0, 0, nil).NextSeq
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range total {
			b.record([]Row{{Kind: "activity", FirstMS: 1010, LastMS: 1010}}, 1005, 1010, 0, nil, 0, false)
		}
	}()
	served := 0
	drain := func() uint64 {
		got := b.drain(cursor, 0, nil)
		cursor = got.NextSeq
		served += len(got.Rows)
		return got.Dropped
	}
	for running := true; running; {
		select {
		case <-done:
			running = false
		default:
			drain()
		}
	}
	if dropped := drain(); served+int(dropped) != total {
		t.Fatalf("served %d + dropped %d = %d, want %d", served, dropped, served+int(dropped), total)
	}
}

func TestWriterEvictionKeepsBaselineCoverageAndCursor(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	seed := b.next
	b.record([]Row{
		{Kind: "disk_read", Pool: "tank", FirstMS: 1010, LastMS: 1010},
		{Kind: "txg_writer", Pool: "tank", Txg: 41, FirstMS: 1020, LastMS: 1020},
	}, 1005, 1025, 0, nil, 0, false)
	cursor := b.drain(0, 0, nil).NextSeq
	b.record([]Row{
		{Kind: "txg_writer", Pool: "tank", Txg: 42, FirstMS: 1030, LastMS: 1030},
		{Kind: "txg_writer", Pool: "pool2", Txg: 7, FirstMS: 1040, LastMS: 1040},
		{Kind: "disk_read", Pool: "tank", FirstMS: 1050, LastMS: 1050},
	}, 1005, 1055, 0, nil, 0, false)

	wantGaps := []Gap{{FromMS: 1005, ToMS: 1020, Stream: ebpf.StreamTxgWriters}}
	for _, since := range []uint64{seed, cursor} {
		got := b.read(since, nil, 0, nil)
		var times []int64
		for _, row := range got.Rows {
			times = append(times, row.FirstMS)
		}
		want := []int64{1030, 1040, 1050}
		if since == seed {
			want = append([]int64{1010}, want...)
		}
		if got.CursorReset || got.FromMS != 1005 || got.ThroughMS != 1055 || got.Dropped != 0 ||
			!reflect.DeepEqual(times, want) || !reflect.DeepEqual(got.Gaps, wantGaps) {
			t.Fatalf("since %d: rows %v, feed %+v", since-seed, times, got)
		}
	}
}

func TestForgottenWriterGapsLeaveBaselineCoverage(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	var gaps []Gap
	for i := range gapCapacity + 1 {
		at := int64(1010 + 2*i)
		gaps = append(gaps, Gap{FromMS: at, ToMS: at, Stream: ebpf.StreamTxgWriters})
	}
	b.record(nil, 1001, 9000, 0, gaps, 0, false)
	got := b.read(0, nil, 0, nil)
	if got.FromMS != 1001 || len(got.Gaps) != gapCapacity+1 ||
		got.Gaps[0] != (Gap{FromMS: 1001, ToMS: 1010, Stream: ebpf.StreamTxgWriters}) ||
		got.Gaps[1] != (Gap{FromMS: 1012, ToMS: 1012, Stream: ebpf.StreamTxgWriters}) {
		t.Fatalf("retained from = %d, gaps = %d, first = %+v", got.FromMS, len(got.Gaps), got.Gaps[:2])
	}
}

func TestProcessJSONUsesEventContainerFieldNames(t *testing.T) {
	encoded, err := json.Marshal(Process{PID: 1, Start: "2", Comm: "node", ContainerImage: "example/photos:1.0", ComposeProject: "photos", ComposeService: "server"})
	if err != nil {
		t.Fatal(err)
	}
	want := `{"pid":1,"start":"2","comm":"node","container_image":"example/photos:1.0","compose_project":"photos","compose_service":"server"}`
	if got := string(encoded); got != want {
		t.Errorf("process JSON = %s, want %s", got, want)
	}
}
