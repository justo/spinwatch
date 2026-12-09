package iocapture

import (
	"reflect"
	"testing"
	"time"
)

func TestFeedCursorAndOverlap(t *testing.T) {
	b := newFeed(3, time.UnixMilli(1000))
	seed := b.next
	b.record([]Row{
		{Kind: "activity", FirstMS: 1010, LastMS: 1030},
		{Kind: "disk_read", FirstMS: 1040, LastMS: 1050},
	}, 1005, 1040, 0, []Gap{{1020, 1022}, {1023, 1028}}, 4, false)

	first := b.read(0, nil, 0, nil)
	if first.FromMS != 1005 || first.ThroughMS != 1040 || first.Dropped != 4 ||
		len(first.Rows) != 2 || first.NextSeq != seed+2 || !reflect.DeepEqual(first.Gaps, []Gap{{1020, 1028}}) {
		t.Fatalf("first drain = %+v", first)
	}
	query := b.read(0, &Gap{1030, 1040}, 0, nil)
	if len(query.Rows) != 2 || query.FromMS != first.FromMS || query.ThroughMS != first.ThroughMS {
		t.Fatalf("inclusive overlap query = %+v", query)
	}
	query = b.read(0, &Gap{1031, 1039}, 0, nil)
	if len(query.Rows) != 0 {
		t.Fatalf("disjoint query = %+v", query)
	}

	b.record([]Row{{Kind: "txg_sync", FirstMS: 1060, LastMS: 1060}}, 1005, 1055, 0, nil, 0, false)
	second := b.read(first.NextSeq, nil, 0, nil)
	if len(second.Rows) != 1 || second.Rows[0].Kind != "txg_sync" || second.NextSeq != first.NextSeq+1 {
		t.Fatalf("second drain = %+v", second)
	}
	if got := b.read(second.NextSeq, nil, 0, nil); len(got.Rows) != 0 || got.NextSeq != second.NextSeq {
		t.Fatalf("caught-up drain = %+v", got)
	}
	restarted := newFeed(3, time.UnixMilli(2000))
	restarted.record([]Row{{Kind: "disk_read", FirstMS: 2010, LastMS: 2010}}, 2005, 2020, 0, nil, 0, false)
	if got := restarted.read(second.NextSeq, nil, 0, nil); !got.CursorReset || len(got.Rows) != 1 || got.FromMS != 2005 {
		t.Fatalf("cursor from earlier process = %+v", got)
	}
	if got := b.read(second.NextSeq+100, nil, 0, nil); len(got.Rows) != 3 || got.NextSeq != second.NextSeq {
		t.Fatalf("cursor from a later sequence range = %+v", got)
	}
}

func TestFeedEvictionAdvancesCoveragePastAggregateEnd(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	seed := b.next
	rows := []Row{
		{FirstMS: 1010, LastMS: 1030},
		{FirstMS: 1020, LastMS: 1020},
		{FirstMS: 1040, LastMS: 1040},
	}
	b.record(rows, 1005, 1040, 0, []Gap{{1011, 1034}}, 1, false)
	got := b.read(seed, nil, 0, nil)
	if got.FromMS != 1031 || got.Dropped != 2 || len(got.Rows) != 2 || !reflect.DeepEqual(got.Gaps, []Gap{{1031, 1034}}) {
		t.Fatalf("after eviction = %+v", got)
	}

	if got := b.read(0, nil, 1041, nil); len(got.Rows) != 0 || got.FromMS != 0 || got.ThroughMS != 0 {
		t.Fatalf("read after all rows expired = %+v", got)
	}
	b.record(nil, 1005, 1080, 1050, nil, 0, false)
	got = b.read(seed, nil, 0, nil)
	if got.FromMS != 1050 || got.ThroughMS != 1080 || len(got.Gaps) != 0 || len(got.Rows) != 0 {
		t.Fatalf("after time retention = %+v", got)
	}

	b.record(nil, 901, 900, 0, nil, 0, true)
	got = b.read(seed, nil, 0, nil)
	if got.FromMS != 0 || got.ThroughMS != 0 || got.NextSeq != seed+4 {
		t.Fatalf("after clock reset = %+v", got)
	}
}

func TestFeedBoundsGapHistory(t *testing.T) {
	b := newFeed(2, time.UnixMilli(1000))
	var gaps []Gap
	for i := range gapCapacity + 1 {
		at := int64(1005 + 2*i)
		gaps = append(gaps, Gap{at, at})
	}
	b.record(nil, 1005, gaps[len(gaps)-1].ToMS, 0, gaps, 0, false)
	got := b.read(0, nil, 0, nil)
	if len(got.Gaps) != gapCapacity || got.FromMS != 1006 || got.Gaps[0] != (Gap{1007, 1007}) {
		t.Fatalf("gap count = %d, from = %d", len(got.Gaps), got.FromMS)
	}
}
