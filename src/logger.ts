/**
 * Where the proxy writes its diagnostics. `detail` is the error or value behind the message, passed
 * only when there is one. Without `warn`, warnings go to `error`.
 */
export type GatewayProxyLogger = {
	error(message: string, detail?: unknown): void;
	warn?(message: string, detail?: unknown): void;
};

// Reads console at call time and keeps the argument count, so a message with no detail logs one argument.
export const consoleLogger: GatewayProxyLogger = {
	error: (...args) => console.error(...args),
	warn: (...args) => console.warn(...args),
};

export function logWarning(logger: GatewayProxyLogger, message: string): void {
	// Method calls, so a logger such as pino keeps its `this`.
	if (logger.warn) {
		logger.warn(message);
	} else {
		logger.error(message);
	}
}
