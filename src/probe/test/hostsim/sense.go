package hostsim

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var sgRawField = regexp.MustCompile(`\b(extend|error|count|lba|device|status)=(0x[0-9a-fA-F]+|\d+)`)

// StatusReturnSense builds the sense bytes SG_IO returns for a reply sg_raw printed
// (testdata/sgraw). sg_raw prints fields, not bytes: the capture pins values, the
// layout is SAT's descriptor 09h under the capture's header. An omitted field is zero.
func StatusReturnSense(sgRaw string) ([]byte, error) {
	if strings.Contains(sgRaw, "Fixed format") ||
		(strings.Contains(sgRaw, "Sense key:") && !strings.Contains(sgRaw, "Sense key: Recovered Error")) {
		return nil, fmt.Errorf("only the captured header (descriptor format, Recovered Error) is built: %q", sgRaw)
	}
	fields := map[string]uint64{}
	for _, match := range sgRawField.FindAllStringSubmatch(sgRaw, -1) {
		value, err := strconv.ParseUint(match[2], 0, 32)
		if err != nil {
			return nil, fmt.Errorf("%s=%s: %w", match[1], match[2], err)
		}
		fields[match[1]] = value
	}
	if _, ok := fields["count"]; !ok {
		return nil, fmt.Errorf("no count= field in %q", sgRaw)
	}
	lba := fields["lba"]
	descriptor := []byte{
		0x09, 0x0c, byte(fields["extend"]), byte(fields["error"]),
		0, byte(fields["count"]),
		0, byte(lba), 0, byte(lba >> 8), 0, byte(lba >> 16),
		byte(fields["device"]), byte(fields["status"]),
	}
	header := []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, byte(len(descriptor))}
	return append(header, descriptor...), nil
}

// PowerModeReply is a whole CK_COND reply carrying one captured register line:
// CHECK CONDITION, with sense data, as SG_IO hands it back.
func PowerModeReply(sgRaw string) (status byte, driverStatus uint16, sense []byte, err error) {
	sense, err = StatusReturnSense(sgRaw)
	return 0x02, 0x08, sense, err
}
