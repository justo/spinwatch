package platform

import "context"

// AppsConfig is docker.config: the pool the Apps service is configured on, and
// the `<pool>/ix-apps` dataset it keeps there (#345). DockerEntry at
// https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/api/v25_10_0/docker.py#L41-L48
//
// Both are null when Apps has no pool; that decodes to "" and is an answer,
// not a failure. Captured on 25.10.7 and 27.0.0-RC.1 (testdata/midclt).
type AppsConfig struct {
	Pool    string `json:"pool"`
	Dataset string `json:"dataset"`
}

func (s *Supervisor) AppsConfig(ctx context.Context) (AppsConfig, error) {
	var cfg AppsConfig
	if err := s.Call(ctx, "docker.config", &cfg); err != nil {
		return AppsConfig{}, err
	}
	return cfg, nil
}
