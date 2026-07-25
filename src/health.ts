export function healthPayload(info: {
	runnerId: string;
	version: string;
	dockerOk: boolean;
	activeTasks: number;
	uptimeMs: number;
}): {
	status: 'ok' | 'degraded';
	runnerId: string;
	version: string;
	dockerOk: boolean;
	activeTasks: number;
	uptimeMs: number;
	uiLabel: 'Self-hosted Runner';
} {
	return {
		status: info.dockerOk ? 'ok' : 'degraded',
		runnerId: info.runnerId,
		version: info.version,
		dockerOk: info.dockerOk,
		activeTasks: info.activeTasks,
		uptimeMs: info.uptimeMs,
		uiLabel: 'Self-hosted Runner',
	};
}
