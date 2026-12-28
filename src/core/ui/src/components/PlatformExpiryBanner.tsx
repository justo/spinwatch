import { Link } from 'react-router';
import type { PlatformStatus } from '../api';
import { keyExpiry, expiryPhrase } from '../lib/platformKey';

// The week's notice #243 asked for. Only fires on a key with a real expiry the
// probe could read, so the common case — a key that never expires — shows
// nothing at all.
export function PlatformExpiryBanner({ platform }: { platform: PlatformStatus | null }) {
	const expiry = keyExpiry(platform?.probe?.key);
	if (!expiry?.warn) return null;
	return (
		<div className="sw-compat__banner sw-compat__banner--platform">
			<span className="sw-compat__banner-dot" />
			<span>
				The TrueNAS API key {expiryPhrase(expiry)}.{' '}
				{expiry.expired ? 'SpinWatch has stopped reading the platform.' : 'Replace it before it does.'}
			</span>
			<Link className="sw-compat__banner-link" to="/settings#truenas">
				Settings
			</Link>
		</div>
	);
}
