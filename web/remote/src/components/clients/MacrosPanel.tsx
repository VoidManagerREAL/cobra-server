import { useEffect, useState } from "react";
import type { PcRuntime, RemoteManager } from "../../transport";
import { Button } from "../../ui/Button";
import { useCommand, type Toast } from "../../ui/useCommand";

/** The PC's saved macros, to start and stop from here. */
export function MacrosPanel({ runtime, manager, toast, viewOnly }: { runtime: PcRuntime; manager: RemoteManager; toast: Toast; viewOnly: boolean }) {
  const macros = runtime.snapshot?.macros ?? [];
  const { pending, send } = useCommand(manager, runtime.pc.pcId, toast);
  // What the PC last said is running: from the snapshot, then from each answer.
  const fromSnapshot = () => macros.filter((m) => m.running).map((m) => m.id);
  const [running, setRunning] = useState<string[]>(fromSnapshot);
  const snapshotKey = macros.map((m) => `${m.id}=${m.running}`).join(",");
  useEffect(() => setRunning(fromSnapshot()), [snapshotKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (key: string, command: Record<string, unknown>, done: string) => {
    const answer = await send<{ running?: unknown[] }>(key, command, done);
    if (Array.isArray(answer?.running)) setRunning(answer.running.filter((id): id is string => typeof id === "string"));
  };

  return (
    <section className="glass-card space-y-3 rounded-2xl p-4">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">Macros</h2>
        {!viewOnly && running.length > 0 && (
          <Button tone="danger" disabled={pending !== null} onClick={() => void act("all", { op: "macrosStopAll" }, "Stopped all macros")}>
            Stop all
          </Button>
        )}
      </header>
      <ul className="space-y-1.5">
        {macros.map((macro) => {
          const isRunning = running.includes(macro.id);
          return (
            <li key={macro.id} className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/30 px-3 py-2">
              <span className="flex min-w-0 items-center gap-2 text-sm text-zinc-200">
                {isRunning && <span className="h-2 w-2 shrink-0 rounded-full bg-lime-400" aria-label="Running" />}
                <bdi className="truncate">{macro.name}</bdi>
              </span>
              {!viewOnly && (
                <Button
                  tone={isRunning ? "quiet" : "main"}
                  disabled={pending !== null}
                  onClick={() => void act(macro.id, { op: isRunning ? "macroStop" : "macroRun", id: macro.id }, isRunning ? `Stopped ${macro.name}` : `Started ${macro.name}`)}
                >
                  {isRunning ? "Stop" : "Run"}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
