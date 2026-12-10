export type EnhancedTracingEffective = {
	state: 'off' | 'on' | 'unsupported' | 'failed' | 'partial';
	since_ms: number | null;
	reason?: string;
};

export type EnhancedTracingSetting = {
	requested: boolean;
	effective: EnhancedTracingEffective | null;
};
