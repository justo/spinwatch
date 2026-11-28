export const DIAGNOSTIC_REASONS = ['bug', 'drive-recognition', 'process-recognition'] as const;
export const DIAGNOSTIC_SECTIONS = ['drives', 'activity', 'processes', 'logs'] as const;
export const DIAGNOSTIC_IDENTIFIERS = ['labelled', 'included'] as const;
export const DIAGNOSTIC_HISTORY_DAYS = 7;
export const DIAGNOSTIC_LOG_HOURS = 24;

export type DiagnosticReason = (typeof DIAGNOSTIC_REASONS)[number];
export type DiagnosticSection = (typeof DIAGNOSTIC_SECTIONS)[number];
export type DiagnosticIdentifiers = (typeof DIAGNOSTIC_IDENTIFIERS)[number];

export type DiagnosticReportRequest = {
	reason: DiagnosticReason;
	sections: DiagnosticSection[];
	identifiers?: DiagnosticIdentifiers;
};
