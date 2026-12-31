export function logPath(): string;
export function logRun(entry: { event: "start" | "end" | "exit" | "rejected" | "unavailable" } & Record<string, unknown>): Error | undefined;
