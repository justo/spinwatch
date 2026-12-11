package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
	"github.com/justo/spinwatch/src/probe/internal/containers"
	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/diskstats"
	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
	"github.com/justo/spinwatch/src/probe/internal/events/capture"
	"github.com/justo/spinwatch/src/probe/internal/iocapture"
	"github.com/justo/spinwatch/src/probe/internal/jobs"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/kmod"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
	"github.com/justo/spinwatch/src/probe/internal/remedies"
	"github.com/justo/spinwatch/src/probe/internal/schedules"
	"github.com/justo/spinwatch/src/probe/internal/server"
	"github.com/justo/spinwatch/src/probe/internal/smb"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--healthcheck" {
		os.Exit(healthcheckMain())
	}

	log, logCloser, logLevel := newLogger(envOr("LOG_DIR", ""))
	defer logCloser.Close()
	slog.SetDefault(log)
	log.Info("probe starting")

	if os.Getenv("DEVICES") != "" {
		log.Warn("DEVICES is no longer supported and is ignored; every rotational pool member is monitored (#387)")
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	sensors := newSensorSupervisor(log)

	// Preflight runs before anything touches a disk. If a core dependency is
	// missing the probe boots into diagnostic mode instead: no discovery, no
	// sensors, functional endpoints 503. Half-running produces empty results
	// indistinguishable from a genuinely idle NAS, which is what this prevents.
	// eBPF is the default capture backend; SPINWATCH_EBPF=0 keeps fanotify.
	ebpfRequested := os.Getenv("SPINWATCH_EBPF") != "0"
	hostDeps := preflight.HostDeps(capture.Supported)
	hostDeps.FanotifyFallback = ebpfRequested
	report := preflight.Run(hostDeps)

	buf := events.NewBuffer(bufferCapacity())

	// Runs regardless of preflight (#230), whose scope is host binaries: a
	// missing key is fixed through the API, so the transport has to be up in
	// diagnostic mode for an operator to fix it. Discovery reads through it,
	// which is why both are built before anything that consumes a pool.
	middleware := platform.New(platform.Options{Config: platform.FromEnv(os.Getenv), Log: log})
	containerResolver := containers.NewResolver(appContainers(middleware), log)
	sensors.start(ctx, middleware, containerResolver)

	var runner *capture.Runner
	discovered := discovery.New(discovery.Options{
		Disks:    middleware.Disks,
		OnChange: func() { runner.Resync() },
		Log:      log,
	})
	// Assigned before the source starts refreshing, so OnChange never races it.
	// Empty until then: the first refresh fires OnChange, and Run marks from it.
	attributor := attribution.NewAttributor(containerResolver)
	runner = capture.NewRunner(buf, nil,
		func() map[string]string { return drives.DiscoverDatasets(discovered.Pools()) },
		attributor, log)
	runner.SetOwnMounts(capture.OwnZFSMounts)
	runner.SetMonitorable(func() map[string]bool {
		return drives.MonitorablePools(discovered.Pools(), drives.IsRotational)
	})
	ioCapture := iocapture.New(iocapture.Config{
		Requested:       ebpfRequested,
		PreflightFailed: !report.OK,
		Topology: func() (map[string]iocapture.Rotation, bool) {
			pools, current := discovered.CurrentPools()
			if !current {
				return nil, false
			}
			rotation := make(map[string]iocapture.Rotation)
			for device, pool := range pools {
				spins, known := drives.Rotational(device)
				prior, seen := rotation[pool]
				switch {
				case known && spins:
					rotation[pool] = iocapture.Rotational
				case !known && prior != iocapture.Rotational:
					rotation[pool] = iocapture.UnknownRotation
				case !seen:
					rotation[pool] = iocapture.SolidState
				}
			}
			return rotation, true
		},
		Attributor: attributor,
		OnActive:   runner.PauseCapture,
		Log:        log,
	})
	if report.OK {
		sensors.start(ctx, discovered)
	}
	logPreflight(report, log)

	zfsStore := zfs.NewActivityStore(0)
	zpoolStatus := zfs.NewStatusReader()
	txgStore := txg.NewStore(0)
	txgLedger := txg.NewLedger(0)
	diskStatsStore := diskstats.NewStore(diskstats.DefaultCapacity)
	poolNames := discovered.Names
	snapshotStore := zfs.NewSnapshotStore(0)
	zevents := zfs.NewZeventSensor(zfsStore, poolNames, log)
	zevents.SetSnapshots(snapshotStore)

	// Sensors stay stopped in diagnostic mode: every sample calls a host
	// command preflight just proved unavailable, so they would spin uselessly
	// and flood the log with the failure already reported once, clearly.
	if report.OK {
		kicker := zfs.NewStatusKicker(zpoolStatus, poolNames, log)
		zevents.OnStateChange(kicker.Kick)
		ioDone := make(chan struct{})
		go func() {
			defer close(ioDone)
			ioCapture.Run(ctx)
		}()
		defer func() {
			cancel()
			<-ioDone
		}()
		sensors.start(ctx,
			runner,
			zfs.NewSensor(zfsStore, zpoolStatus, poolNames, log),
			zevents,
			kicker,
			txg.NewSensor(txgStore, txgLedger, poolNames, log),
		)
	}

	// Outside that gate deliberately: diskstats is a procfs read, not a host
	// command, so it still answers in diagnostic mode when nothing else can.
	sensors.start(ctx, diskstats.NewSensor(diskStatsStore, func() []string { return nil }, log))

	// Placement facts read the runner's live mount table, so they follow pool
	// imports and exports without a restart. The system dataset (#225) and the
	// apps dataset (#345) are TrueNAS configuration, so they are asked first.
	placements := placement.NewCollector(runner.MountTable, log)
	placements.SetSystemDataset(func(ctx context.Context) (placement.SystemDatasetConfig, error) {
		cfg, err := middleware.SystemDataset(ctx)
		if err != nil {
			return placement.SystemDatasetConfig{}, err
		}
		return placement.SystemDatasetConfig{
			Pool:    cfg.Pool,
			Dataset: cfg.Basename,
			Path:    cfg.Path,
			PoolSet: cfg.PoolSet,
		}, nil
	})
	placements.SetApps(func(ctx context.Context) (placement.AppsConfig, error) {
		cfg, err := middleware.AppsConfig(ctx)
		if err != nil {
			return placement.AppsConfig{}, err
		}
		return placement.AppsConfig{Pool: cfg.Pool, Dataset: cfg.Dataset}, nil
	})
	placements.SetPoolNames(poolNames)

	// Keyed off the same live mount table as placement, so a dataset mounted
	// after startup is swept on the next collection (#235).
	attached := attachments.NewCollector(runner.MountTable, func(ctx context.Context, dataset string) ([]attachments.Attachment, error) {
		found, err := middleware.DatasetAttachments(ctx, dataset)
		if err != nil {
			return nil, err
		}
		out := make([]attachments.Attachment, 0, len(found))
		for _, a := range found {
			out = append(out, attachments.Attachment{Type: a.Type, Service: a.Service, Names: a.Names})
		}
		return out, nil
	}, log)

	registry := schedules.NewCollector(runner.MountTable, middleware.ScheduledTasks, log)

	atime := zfs.NewAtimeCollector(runner.MountTable, poolNames, log)

	jobStore := jobs.NewStore()
	if err := middleware.WatchJobs(ctx, jobs.MethodNames(), jobStore.Apply, jobStore.Seeded); err != nil {
		log.Warn("middleware job feed not started", "err", err)
	}

	// The probe reads its own PID once so its journal reads never attribute a
	// wake to itself.
	selfPID := os.Getpid()

	srv := server.New(server.Config{
		Buffer:      buf,
		IOCapture:   ioCapture,
		WatchPaths:  runner.WatchPaths,
		MountTable:  runner.MountTable,
		PoolAccess:  runner.Access,
		ZFSActivity: zfsStore.Query,
		TxgActivity: txgStore.Query,
		TxgOutcomes: txgLedger.Lookup,
		DiskStats:   diskStatsStore.Query,
		Journal: func(from, to time.Time) ([]journal.Entry, error) {
			return journal.Query(selfPID, from, to)
		},
		SMB:          smb.Query,
		ATA:          drives.NewATA(drives.ATAConfig{Log: log}),
		Standby:      drives.Standby,
		EPCTimers:    drives.ReadEPCTimers,
		Pools:        discovered.Pools,
		HDDStandby:   discovered.HDDStandby,
		AdvPowerMgmt: discovered.AdvPowerMgmt,
		Identity:     discovered.Identity,
		Transport:    drives.Classify,
		ExcludedPools: func(pools map[string]bool) {
			runner.ExcludePools(pools)
			ioCapture.ExcludePools(pools)
		},
		PoolNames: poolNames,
		PoolStatus: func(pool string) (zfs.PoolStatus, error) {
			status, err := zpoolStatus.PoolStatus(pool)
			if err != nil {
				return status, err
			}
			for i := range status.Vdevs {
				vdev := &status.Vdevs[i]
				// A remembered alias can point to a different disk after unplug.
				if rotational, known := drives.Rotational(vdev.Device); known {
					vdev.Rotational = &rotational
				}
				vdev.Device = drives.ResolveMemberPath(vdev.Device, discovered.Aliases())
			}
			return status, nil
		},
		Zvols: func(pool string) (bool, error) { return zfs.HasZvols(zfs.ZvolRoot, pool) },
		CachedIdleSpares: func(pool string) ([]string, time.Time, bool) {
			status, at, ok := zpoolStatus.Cached(pool)
			for i := range status.IdleSpares {
				status.IdleSpares[i] = drives.ResolveMemberPath(status.IdleSpares[i], discovered.Aliases())
			}
			return status.IdleSpares, at, ok
		},
		APIKey:    os.Getenv("API_KEY"),
		DebugPort: os.Getenv("DEBUG_PORT"),
		LogLevel:  logLevel,
		Log:       log,
	})
	srv.SetPreflight(report)
	srv.SetDiscovery(func() server.DiscoveryStatus {
		status := discovered.Status()
		return server.DiscoveryStatus{
			LastRefresh: status.LastRefresh,
			Stale:       status.Stale,
			Error:       status.Error,
		}
	})
	srv.SetPlacement(placements.Facts)
	srv.SetAttachments(attached.Facts)
	srv.SetSchedules(registry.Registry)
	srv.SetJobs(jobStore.Since)
	srv.SetZFSSnapshots(snapshotStore.Query)
	srv.SetZFSAtime(atime.Datasets)
	srv.SetPlatform(middleware.Status, middleware.SetCredential, middleware.Validate)
	srv.SetTagged(middleware.TaggedEntries)
	srv.SetRemedies(remedies.NewRunner(middleware.OpenSession, log))
	srv.SetDrivetemp(kmod.Drivetemp)
	srv.SetSensors(sensors.Failures)

	// Never block on discovery before listening: a key installed from core's UI
	// reaches the probe over this socket, so waiting first can only time out.
	// A failed read still counts as tried.
	srv.SetReady(warmedAfter(ctx, discovered, func(pool string) { zpoolStatus.PoolStatus(pool) })) //nolint:errcheck
	if report.OK {
		go superviseDiscovery(ctx, discovered, func() platform.State { return middleware.Status().State }, srv, report, discoveryGrace, log)
	}

	if err := srv.ListenAndServe(ctx, envOr("SOCKET_PATH", defaultSocketPath)); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}

	log.Info("probe stopped")
}

func logPreflight(report preflight.Report, log *slog.Logger) {
	if report.OK {
		log.Info("preflight passed", "checks", len(report.Checks))
	} else {
		log.Error("preflight failed, starting in diagnostic mode. Functional endpoints will "+
			"return 503 until these are fixed", "failed", report.Failures())
	}
	for _, check := range report.Checks {
		if check.Status != preflight.StatusOK {
			log.Warn("preflight check "+check.Status, "check", check.Name,
				"required", check.Required, "found", check.Found, "detail", check.Detail)
		}
	}
}

func appContainers(middleware *platform.Supervisor) containers.FetchFn {
	return func(ctx context.Context) ([]containers.Container, error) {
		apps, err := middleware.AppContainers(ctx)
		if err != nil {
			return nil, err
		}
		out := make([]containers.Container, len(apps))
		for i, app := range apps {
			out[i] = containers.Container{ID: app.ID, App: app.App, Service: app.Service, Image: app.Image}
		}
		return out, nil
	}
}
