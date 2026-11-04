export type MonitorErrorPolicy = "fail-fast" | "continue-on-error";
export interface MonitorConfig {
	readonly intervalSeconds: number;
	readonly timeoutSeconds: number;
	readonly errorPolicy: MonitorErrorPolicy;
	readonly itemTimeoutEnabled: boolean;
	readonly itemTimeoutSeconds: number;
}
export type MonitorEvent =
	| {
			readonly type: "progress";
			readonly completed: number;
			readonly total?: number;
			readonly message?: string;
	  }
	| {
			readonly type: "failure";
			readonly item: string;
			readonly message?: string;
			readonly reason?: "timeout";
	  };
export interface MonitorFailure {
	readonly item: string;
	readonly message?: string;
	readonly reason?: "timeout";
}
export type MonitorReason =
	| "exit"
	| "timeout"
	| "item-failure"
	| "protocol-error"
	| "incomplete-progress"
	| "failure-accounting"
	| "cancelled"
	| "process-error";
export interface MonitorSnapshot {
	readonly config: MonitorConfig;
	readonly revision: number;
	readonly completed?: number;
	readonly total?: number;
	readonly message?: string;
	readonly failures: {
		readonly count: number;
		readonly preview: readonly MonitorFailure[];
		readonly logPath?: string;
		readonly accountingComplete: boolean;
	};
	readonly reason?: MonitorReason;
}
