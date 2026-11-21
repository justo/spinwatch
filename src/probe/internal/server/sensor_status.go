package server

// SensorStatus is a sensor that has exited with an error at least once. It rides
// /info so a probe whose capture stopped is not mistaken for an idle NAS (#528).
type SensorStatus struct {
	Name        string `json:"name"`
	Failures    int    `json:"failures"`
	LastError   string `json:"last_error"`
	LastErrorAt int64  `json:"last_error_at"`
	Running     bool   `json:"running"`
}

// SetSensors puts the sensors that have failed on /info as `sensor_failures`.
func (s *Server) SetSensors(fn func() []SensorStatus) {
	s.sensorsFn = fn
}
