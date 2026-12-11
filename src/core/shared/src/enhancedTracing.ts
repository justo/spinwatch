export type EnhancedTracingEffective = {
	state: 'off' | 'on' | 'unsupported' | 'failed';
	since_ms: number | null;
	reason?: string;
};

export type EnhancedTracingSetting = {
	requested: boolean;
	effective: EnhancedTracingEffective | null;
};
