import { useMemo } from "react";
import type { PairedPc } from "../storage";
import type { PcRuntime } from "../transport";
import type { PcConnStatus } from "../types";
import { nameKey } from "../validate";
import { runningCount } from "./running";

const DOT: Record<PcConnStatus, string> = {
  online: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]",
  connecting: "bg-amber-400",
  tooMany: "bg-red-500",
  tooManyTabs: "bg-sky-400",
  deviceBusy: "bg-sky-400",
  paused: "bg-zinc-600",
  offline: "bg-zinc-600",
};

const STATUS_WORD: Record<PcConnStatus, string> = {
  online: "online",
  connecting: "connecting",
  tooMany: "too many PCs",
  tooManyTabs: "open in other tabs",
  deviceBusy: "busy",
  paused: "paused",
  offline: "offline",
};

/** PCs whose names look alike (as paired or as they now call themselves), so they can be told apart. */
function lookalikes(pcs: PairedPc[], runtimes: Record<string, PcRuntime>): Set<string> {
  const byName = new Map<string, Set<string>>();
  for (const pc of pcs) {
    for (const name of [pc.pcName, runtimes[pc.pcId]?.snapshot?.pcName]) {
      if (!name) continue;
      const key = nameKey(name);
      byName.set(key, (byName.get(key) ?? new Set()).add(pc.pcId));
    }
  }
  return new Set([...byName.values()].filter((ids) => ids.size > 1).flatMap((ids) => [...ids]));
}

const tag = "rounded bg-amber-400/15 px-1 text-[10px] text-amber-300";

/** A pill per paired PC with its state, and one to pair another. */
export function PcSwitcher({ pcs, runtimes, selected, onSelect, onPair }: { pcs: PairedPc[]; runtimes: Record<string, PcRuntime>; selected: string | null; onSelect: (pcId: string) => void; onPair: () => void }) {
  const alike = useMemo(() => lookalikes(pcs, runtimes), [pcs, runtimes]);
  return (
    <nav aria-label="Paired PCs" className="flex flex-wrap items-center gap-1.5">
      {pcs.map((pc) => {
        const runtime = runtimes[pc.pcId];
        const status = runtime?.status ?? "connecting";
        const nowCalled = runtime?.snapshot?.pcName;
        const renamed = !!nowCalled && nowCalled !== pc.pcName;
        const current = pc.pcId === selected;
        return (
          <button
            key={pc.pcId}
            type="button"
            aria-current={current ? "page" : undefined}
            aria-label={`${pc.pcName}, ${STATUS_WORD[status]}`}
            onClick={() => onSelect(pc.pcId)}
            title={renamed ? `Paired as “${pc.pcName}”, now calls itself “${nowCalled}”.` : undefined}
            className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition ${current ? "border-lime-400/50 bg-lime-400/15 text-white" : "border-white/10 bg-white/5 text-zinc-300 hover:bg-white/10"}`}
          >
            <span className={`h-2 w-2 rounded-full ${DOT[status]}`} />
            <bdi>{pc.pcName}</bdi>
            {renamed && <span className={tag}>renamed</span>}
            {alike.has(pc.pcId) && (
              <span className={tag}>
                look-alike name, <span className="font-mono">#{pc.deviceId.slice(0, 4)}</span>
              </span>
            )}
            {status === "online" && <span className="font-mono text-[10px] text-lime-300">{runningCount(runtime?.snapshot)}</span>}
          </button>
        );
      })}
      <button type="button" onClick={onPair} className="rounded-full border border-dashed border-white/20 px-3 py-1.5 text-xs text-zinc-300 hover:border-lime-400/50 hover:text-white">
        + Pair a PC
      </button>
    </nav>
  );
}
