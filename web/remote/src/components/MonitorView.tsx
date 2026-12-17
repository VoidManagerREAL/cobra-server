import type { PcRuntime, RemoteManager } from "../transport";
import { useCommand, type Toast } from "../ui/useCommand";
import { Crashes } from "./monitor/Crashes";
import { Shutdown } from "./monitor/Shutdown";
import { StopEverything } from "./monitor/StopEverything";
import { Usage } from "./monitor/Usage";

/** The Monitor tab: how the PC is doing, shutting it down later, the panic button and crashes. */
export function MonitorView({ rt: runtime, manager, onToast: toast }: { rt: PcRuntime; manager: RemoteManager; onToast: Toast }) {
  const snapshot = runtime.snapshot!;
  const { send } = useCommand(manager, runtime.pc.pcId, toast);
  const act = (key: string) => (command: Record<string, unknown>, done: string) => void send(key, command, done);
  return (
    <div className="space-y-4">
      <Usage usage={snapshot.systemUsage} />
      {snapshot.role !== "readonly" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Shutdown at={snapshot.shutdownAt} send={act("shutdown")} />
          <StopEverything pcName={runtime.pc.pcName} onStop={() => act("panic")({ op: "panicKill", confirmed: true }, "Ended every client")} />
        </div>
      )}
      <Crashes crashes={snapshot.crashes} accounts={snapshot.accounts} />
    </div>
  );
}
