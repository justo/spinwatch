package platform

import "context"

// AppContainer is one container TrueNAS' Apps system runs, from app.query (#232).
type AppContainer struct {
	ID      string
	App     string // the instance name the UI shows, not the `ix-` compose project
	Service string
	Image   string
}

// UNVALIDATED(#279): read from the TS-25.10.6 API model and the research notes,
// not a captured answer. A renamed field leaves every container unnamed, which
// looks exactly like a NAS running no apps.
type appEntry struct {
	Name            string `json:"name"`
	ActiveWorkloads struct {
		ContainerDetails []struct {
			ID          string `json:"id"`
			ServiceName string `json:"service_name"`
			Image       string `json:"image"`
		} `json:"container_details"`
	} `json:"active_workloads"`
}

// Without the select an app's catalog metadata and rendered README come back
// too, which measured megabytes on a seven-app system.
var appQueryOptions = map[string]any{"select": []string{"name", "active_workloads"}}

func (s *Supervisor) AppContainers(ctx context.Context) ([]AppContainer, error) {
	var entries []appEntry
	if err := s.Call(ctx, "app.query", &entries, []any{}, appQueryOptions); err != nil {
		return nil, err
	}
	var out []AppContainer
	for _, entry := range entries {
		for _, c := range entry.ActiveWorkloads.ContainerDetails {
			if c.ID == "" {
				continue
			}
			out = append(out, AppContainer{ID: c.ID, App: entry.Name, Service: c.ServiceName, Image: c.Image})
		}
	}
	return out, nil
}
