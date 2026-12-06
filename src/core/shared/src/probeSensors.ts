export type ProbeSensorFailure = {
	name: string;
	failures: number;
	last_error: string;
	last_error_at: number;
	running: boolean;
};
