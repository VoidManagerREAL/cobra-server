import { useMemo, useState } from "react";
import type { PcRuntime, RemoteManager } from "../transport";
import type { ClientMetrics, Limits, RemoteAccount, RemoteInstance } from "../types";
import { Button } from "../ui/Button";
import { useCommand, type Toast } from "../ui/useCommand";
import { ClientCard } from "./clients/ClientCard";
import { usePreviewTargets, useOnScreen } from "./clients/hooks";
import { Inspector } from "./clients/Inspector";
import { LimitsDialog } from "./clients/LimitsDialog";
import { MacrosPanel } from "./clients/MacrosPanel";
import { accountName } from "./clients/text";

const ENDED_SHOWN = 12;

/** The Clients tab: every running client with its live picture, the ones that ended lately, and macros. */
export function ClientsView({ rt: runtime, manager, onToast: toast }: { rt: PcRuntime; manager: RemoteManager; onToast: Toast }) {
  const snapshot = runtime.snapshot!;
  const viewOnly = snapshot.role === "readonly";
  const { pending, send } = useCommand(manager, runtime.pc.pcId, toast);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [limitsFor, setLimitsFor] = useState<RemoteInstance | null>(null);

  const { running, ended } = useMemo(() => {
    const live = (c: RemoteInstance) => c.state !== "exited" || c.relaunching;
    return { running: snapshot.instances.filter(live), ended: snapshot.instances.filter((c) => !live(c)).slice(0, ENDED_SHOWN) };
  }, [snapshot.instances]);
  const accounts = useMemo(() => new Map<number, RemoteAccount>(snapshot.accounts.map((a) => [a.id, a])), [snapshot.accounts]);
  const usage = useMemo(() => new Map<string, ClientMetrics>(snapshot.metrics.map((m) => [m.instanceId, m])), [snapshot.metrics]);

  const { onScreen, track } = useOnScreen();
  const idle = usePreviewTargets(manager, runtime, running, onScreen, inspectedId);
  const inspected = running.find((c) => c.id === inspectedId) ?? null;
  const usageLine = snapshot.systemUsage && (
    <span className="ml-3 font-mono text-xs text-zinc-400">
      CPU {snapshot.systemUsage.cpuPct != null ? `${Math.round(snapshot.systemUsage.cpuPct)}%` : "n/a"}, RAM {(snapshot.systemUsage.memUsedMb / 1024).toFixed(1)} of {(snapshot.systemUsage.memTotalMb / 1024).toFixed(0)} GB
    </span>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-zinc-400">
          <span className="font-semibold text-white">{running.length}</span> {running.length === 1 ? "client running" : "clients running"}
          {usageLine}
        </p>
        {!viewOnly && running.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            <Button onClick={() => void send("all", { op: "instancesShowAll", what: "minimize" }, "Minimized every client")}>Minimize all</Button>
            <Button onClick={() => void send("all", { op: "instancesShowAll", what: "restore" }, "Restored every client")}>Restore all</Button>
            <Button onClick={() => void send("all", { op: "instancesTile", micro: false }, "Arranged the windows in a grid")}>Arrange in grid</Button>
            <Button tone="danger" onClick={() => void send("all", { op: "instancesCloseAll" }, "Closing every client")}>
              Close all
            </Button>
          </div>
        )}
      </div>

      {idle && running.length > 0 && !runtime.previewsOff && (
        <p className="rounded-xl border border-sky-400/30 bg-sky-400/10 px-4 py-2.5 text-xs text-sky-200">Previews are paused while you're away, to save data. Tap anywhere to bring them back.</p>
      )}

      {running.length === 0 ? (
        <div className="glass-card rounded-2xl p-10 text-center">
          <p className="text-base font-medium text-white">Nothing is running</p>
          <p className="mt-1 text-sm text-zinc-400">
            Start accounts on <bdi>{runtime.pc.pcName}</bdi> from the Launch tab.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {running.map((client) => (
            <ClientCard
              key={client.id}
              client={client}
              account={accounts.get(client.accountId)}
              usage={usage.get(client.id)}
              runtime={runtime}
              manager={manager}
              viewOnly={viewOnly}
              waiting={pending === client.id}
              cardRef={track(client.id)}
              onInspect={() => setInspectedId(client.id)}
              onLimits={() => setLimitsFor(client)}
              send={(command, done) => void send(client.id, command, done)}
            />
          ))}
        </div>
      )}

      {ended.length > 0 && (
        <section className="space-y-2 pt-2">
          <h2 className="text-xs font-medium text-zinc-500">Ended lately</h2>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {ended.map((client) => {
              const name = accountName(accounts.get(client.accountId), client.accountId, true);
              return (
                <li key={client.id} className="glass-card flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5">
                  <div className="min-w-0">
                    <bdi className="block truncate text-sm text-zinc-200">{name}</bdi>
                    <p className="truncate text-xs text-zinc-500">{client.note || "Closed"}</p>
                  </div>
                  {!viewOnly && (
                    <Button className="text-lime-300" onClick={() => void send(client.id, { op: "instanceRejoin", id: client.id }, `Starting ${name} again`)}>
                      Start again
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {inspected && (
        <Inspector
          client={inspected}
          account={accounts.get(inspected.accountId)}
          runtime={runtime}
          manager={manager}
          viewOnly={viewOnly}
          onClose={() => setInspectedId(null)}
          onError={(message) => toast(message, true)}
          send={(command, done) => void send(inspected.id, command, done)}
        />
      )}

      {limitsFor && (
        <LimitsDialog
          client={limitsFor}
          onClose={() => setLimitsFor(null)}
          onSave={async (limits: Limits) => {
            await send(limitsFor.id, { op: "instanceSetLimits", id: limitsFor.id, limits }, "Saved the limits");
            setLimitsFor(null);
          }}
        />
      )}

      {snapshot.macros.length > 0 && <MacrosPanel runtime={runtime} manager={manager} toast={toast} viewOnly={viewOnly} />}
    </div>
  );
}
