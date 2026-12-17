import type { PcRuntime, RemoteManager } from "../../transport";
import type { ClientMetrics, RemoteAccount, RemoteInstance } from "../../types";
import { Button } from "../../ui/Button";
import { LivePreview } from "../LivePreview";
import { accountName, noPictureText, runningFor, stateTag } from "./text";

type Props = {
  client: RemoteInstance;
  account: RemoteAccount | undefined;
  usage: ClientMetrics | undefined;
  runtime: PcRuntime;
  manager: RemoteManager;
  viewOnly: boolean;
  waiting: boolean;
  cardRef: (element: HTMLElement | null) => void;
  onInspect: () => void;
  onLimits: () => void;
  send: (command: Record<string, unknown>, done?: string) => void;
};

/** One running client: its picture, who it is, and the everyday controls. */
export function ClientCard({ client, account, usage, runtime, manager, viewOnly, waiting, cardRef, onInspect, onLimits, send }: Props) {
  const name = accountName(account, client.accountId);
  const tag = stateTag(client);
  const preview = runtime.previews[client.id];
  const locked = runtime.snapshot?.windowsLocked ?? false;
  return (
    <article data-client={client.id} ref={cardRef} className="glass-card flex flex-col overflow-hidden rounded-2xl">
      <button type="button" onClick={onInspect} aria-label={`Open ${name}`} className="group relative aspect-video w-full overflow-hidden bg-zinc-950 text-left">
        {preview?.picture && !locked ? (
          <LivePreview manager={manager} pcId={runtime.pc.pcId} instanceId={client.id} aria-label={name} className="h-full w-full object-cover transition group-hover:scale-[1.02]" />
        ) : (
          <span className="flex h-full w-full items-center justify-center px-4 text-center text-xs text-zinc-500">
            {locked ? "The PC is locked, so previews are paused" : noPictureText(preview?.status, runtime.previewsOff)}
          </span>
        )}
        <span className="absolute left-2.5 top-2.5 flex gap-1.5">
          <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium backdrop-blur ${tag.tint}`}>{tag.label}</span>
          {client.antiAfk && <span className="rounded-full border border-lime-400/30 bg-lime-400/15 px-2 py-0.5 text-[10px] font-medium text-lime-300 backdrop-blur">AFK</span>}
        </span>
        <span className="absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">{runningFor(client.startedAt, client.endedAt)}</span>
      </button>

      <div className="flex flex-1 flex-col gap-2.5 p-3.5">
        <header className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5">
              {account?.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: account.color }} />}
              <bdi className="truncate text-sm font-semibold text-white">{name}</bdi>
            </p>
            <p className="truncate text-xs text-zinc-400">
              @{account?.username ?? "unknown"}
              {client.placeId ? `, place ${client.placeId}` : ""}
            </p>
          </div>
          {usage && (
            <p className="text-right font-mono text-[11px] text-zinc-400">
              {usage.cpuPct != null && (
                <>
                  {usage.cpuPct.toFixed(0)}% CPU
                  <br />
                </>
              )}
              {Math.round(usage.memoryMb)} MB
            </p>
          )}
        </header>

        {client.note && <p className="rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-200">{client.note}</p>}

        {!viewOnly && (
          <div className="mt-auto flex flex-wrap gap-1.5 pt-1">
            <Button disabled={waiting} onClick={() => send({ op: "instanceRejoin", id: client.id }, `Rejoining with ${name}`)}>
              Rejoin
            </Button>
            <Button tone={client.antiAfk ? "on" : "quiet"} disabled={waiting} onClick={() => send({ op: "instanceSetAntiAfk", id: client.id, enabled: !client.antiAfk }, client.antiAfk ? "Anti-AFK is off" : "Anti-AFK is on")}>
              AFK {client.antiAfk ? "on" : "off"}
            </Button>
            <Button onClick={onLimits}>Limits</Button>
            <Button disabled={waiting} onClick={() => send({ op: "instanceShow", id: client.id, what: "focus" }, "Brought the window to the front")}>
              Focus
            </Button>
            <Button tone="danger" className="ml-auto" disabled={waiting} onClick={() => send({ op: "instanceClose", id: client.id, force: false }, `Closing ${name}`)}>
              Close
            </Button>
          </div>
        )}
      </div>
    </article>
  );
}
