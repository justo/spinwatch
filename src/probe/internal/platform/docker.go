package platform

import "context"

// AppsConfig is docker.config's DockerEntry (#345), api/v25_10_0/docker.py#L41-L48 at TS-25.10.5.
// A null pool decodes to "": Apps unconfigured, an answer rather than a failure.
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
