package platform

import "context"

// SystemDataset is systemdataset.config: where TrueNAS keeps `<pool>/.system`.
//
// netdata's metrics database and Samba's TDBs live under it and are written
// continuously, so a data pool hosting it can never be idle (#225). That makes
// this configuration, not activity — one round trip, four fields, no device IO.
//
// UNVALIDATED(#279): these four field names are from middleware source, not a
// live answer. A rename decodes to an empty Pool, which this deliberately
// reports as "no pool" rather than as an error.
type SystemDataset struct {
	Pool string `json:"pool"`
	// False means the pool was never chosen, only defaulted onto. Telling
	// someone to move a dataset they placed deliberately reads differently.
	PoolSet  bool   `json:"pool_set"`
	Basename string `json:"basename"`
	Path     string `json:"path"`
}

// SystemDataset reads the hosting pool. A blank Pool is reported as-is rather
// than as an error: the caller's question is set membership, and "no pool"
// answers it.
func (s *Supervisor) SystemDataset(ctx context.Context) (SystemDataset, error) {
	var cfg SystemDataset
	if err := s.Call(ctx, "systemdataset.config", &cfg); err != nil {
		return SystemDataset{}, err
	}
	return cfg, nil
}
