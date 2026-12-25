import type { AlertSeverity } from './alerts';

// Never carries the topic URL: whoever holds it can read and post to the topic.
export type NotificationSettings = { configured: boolean; min_severity: AlertSeverity };
