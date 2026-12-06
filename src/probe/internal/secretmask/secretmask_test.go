package secretmask

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

type caseFile struct {
	Argv []struct {
		In  []string `json:"in"`
		Out []string `json:"out"`
	} `json:"argv"`
	Command []struct {
		In  string `json:"in"`
		Out string `json:"out"`
	} `json:"command"`
}

func TestCases(t *testing.T) {
	body, err := os.ReadFile("cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases caseFile
	if err := json.Unmarshal(body, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Argv {
		if got := Argv(c.In); !reflect.DeepEqual(got, c.Out) {
			t.Errorf("Argv(%q)\n got %q\nwant %q", c.In, got, c.Out)
		}
	}
	for _, c := range cases.Command {
		if got := Command(c.In); got != c.Out {
			t.Errorf("Command(%q)\n got %q\nwant %q", c.In, got, c.Out)
		}
	}
}

func TestArgvKeepsTheExecutableAndNeverGrows(t *testing.T) {
	in := []string{"/opt/My App/bin", "--token", "x"}
	got := Argv(in)
	if got[0] != in[0] || len(got) != len(in) {
		t.Fatalf("Argv(%q) = %q", in, got)
	}
}
