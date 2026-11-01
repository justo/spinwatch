package hostsim

import (
	"bufio"
	"bytes"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// StatusReturn is one captured CHECK POWER MODE reply, a line of
// testdata/sgraw/status-return-fields.txt.
type StatusReturn struct {
	Drive    string
	How      string
	Smartctl string // smartctl's ata_value and name at the same moment, "-" when not read
	Fields   string // sg_raw's `count= lba= device= status=` line, verbatim
}

// ParseStatusReturns reads status-return-fields.txt.
func ParseStatusReturns(body []byte) ([]StatusReturn, error) {
	var out []StatusReturn
	scanner := bufio.NewScanner(bytes.NewReader(body))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		cols := strings.Split(line, "|")
		if len(cols) != 4 {
			return nil, fmt.Errorf("want 4 columns: %q", line)
		}
		out = append(out, StatusReturn{
			Drive:    strings.TrimSpace(cols[0]),
			How:      strings.TrimSpace(cols[1]),
			Smartctl: strings.TrimSpace(cols[2]),
			Fields:   strings.TrimSpace(cols[3]),
		})
	}
	return out, scanner.Err()
}

var sgRawField = regexp.MustCompile(`\b(extend|error|count|lba|device|status)=(0x[0-9a-fA-F]+|\d+)`)

// StatusReturnSense builds the sense bytes SG_IO hands back for a reply sg_raw
// printed. sg_raw decodes the descriptor rather than dumping it, so the capture
// pins field values and the layout here is SAT's (descriptor 09h, descriptor
// format, Recovered Error, ASC/ASCQ 00h/1Dh as the capture's header reads).
// A field the text leaves out is zero.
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
