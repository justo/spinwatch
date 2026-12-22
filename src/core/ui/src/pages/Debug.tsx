import { useCaptureHealth } from '../hooks/useCaptureHealth';
import { useSystemInfo } from '../hooks/useSystemInfo';
import { CaptureHealthPanel } from '../components/debug/CaptureHealthPanel';
import { captureHostRelease } from '../components/captureHooks';

export default function Debug() {
	const capture = useCaptureHealth();
	const host = useSystemInfo();

	return (
		<div>
			<div className="page-header">
				<span className="page-title">Debug</span>
			</div>

			<div className="page-content">
				<h2 className="sw-ebpf__title">eBPF capture</h2>
				<CaptureHealthPanel
					health={capture.health}
					connection={capture.connection}
					osVersion={captureHostRelease(host.data)}
				/>
			</div>
		</div>
	);
}
