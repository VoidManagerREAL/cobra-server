import type { RemoteSnapshot } from "../types";

/** Clients that are running or about to run again. */
export const runningCount = (snapshot: RemoteSnapshot | null | undefined) => snapshot?.instances.filter((c) => c.state !== "exited" || c.relaunching).length ?? 0;
