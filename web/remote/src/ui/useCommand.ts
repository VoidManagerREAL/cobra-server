import { useState } from "react";
import type { RemoteManager } from "../transport";

export type Toast = (message: string, error?: boolean) => void;

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Sends commands to a PC, remembering which thing is waiting on one and toasting the outcome. */
export function useCommand(manager: RemoteManager, pcId: string, toast: Toast) {
  const [pending, setPending] = useState<string | null>(null);
  const send = async <T = unknown>(key: string, command: Record<string, unknown>, done?: string): Promise<T | undefined> => {
    setPending(key);
    try {
      const answer = await manager.rpc<T>(pcId, command);
      if (done) toast(done);
      return answer;
    } catch (error) {
      toast(errorText(error), true);
      return undefined;
    } finally {
      setPending(null);
    }
  };
  return { pending, send };
}
