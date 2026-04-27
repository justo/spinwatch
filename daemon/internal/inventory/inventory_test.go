package inventory

import "testing"

var exosJSON = []byte(`{
  "json_format_version": [1, 0],
  "smartctl": {"version": [7, 5], "exit_status": 0},
  "device": {"name": "/dev/sdd", "type": "sat", "protocol": "ATA"},
  "model_name": "ST18000NT001-3NF101",
  "serial_number": "WS219P7Y",
  "firmware_version": "SN03",
  "user_capacity": {"blocks": 35156656128, "bytes": 18000519729152}
}`)

var hgstJSON = []byte(`{
  "json_format_version": [1, 0],
  "smartctl": {"version": [7, 5], "exit_status": 0},
  "device": {"name": "/dev/sda", "type": "sat", "protocol": "ATA"},
  "model_name": "HGST HDN726040ALE614",
  "serial_number": "K6HNSTAG",
  "firmware_version": "APGNW7JH"
}`)

var emptyJSON = []byte(`{
  "json_format_version": [1, 0],
  "smartctl": {"version": [7, 5], "exit_status": 4},
  "device": {"name": "/dev/sda", "type": "scsi", "protocol": "SCSI"}
}`)

func TestParseExos(t *testing.T) {
	info := Parse("/dev/sdd", exosJSON)
	if info.Device != "/dev/sdd" {
		t.Errorf("device: got %q", info.Device)
	}
	if info.Model != "ST18000NT001-3NF101" {
		t.Errorf("model: got %q", info.Model)
	}
	if info.Serial != "WS219P7Y" {
		t.Errorf("serial: got %q", info.Serial)
	}
}

func TestParseHGST(t *testing.T) {
	info := Parse("/dev/sda", hgstJSON)
	if info.Model != "HGST HDN726040ALE614" {
		t.Errorf("model: got %q", info.Model)
	}
	if info.Serial != "K6HNSTAG" {
		t.Errorf("serial: got %q", info.Serial)
	}
}

func TestParseNoModelSerial(t *testing.T) {
	info := Parse("/dev/sda", emptyJSON)
	if info.Device != "/dev/sda" {
		t.Errorf("device should always be set: got %q", info.Device)
	}
	if info.Model != "" || info.Serial != "" {
		t.Errorf("expected empty model/serial for SCSI-only response, got model=%q serial=%q", info.Model, info.Serial)
	}
}

func TestParseMalformedJSON(t *testing.T) {
	info := Parse("/dev/sdb", []byte("not json"))
	if info.Device != "/dev/sdb" {
		t.Errorf("device should be set even on parse failure")
	}
}
