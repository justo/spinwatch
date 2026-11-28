export const DIAGNOSTIC_REASONS = ['bug', 'drive-recognition', 'process-recognition'] as const;
export const DIAGNOSTIC_SECTIONS = ['drives', 'activity', 'processes'] as const;
export const DIAGNOSTIC_HISTORY_DAYS = 7;

export type DiagnosticReason = (typeof DIAGNOSTIC_REASONS)[number];
export type DiagnosticSection = (typeof DIAGNOSTIC_SECTIONS)[number];

export type DiagnosticReportRequest = {
	reason: DiagnosticReason;
	sections: DiagnosticSection[];
};
