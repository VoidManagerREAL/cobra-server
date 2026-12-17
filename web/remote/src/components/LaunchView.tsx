import { useState } from "react";
import type { PcRuntime, RemoteManager } from "../transport";
import type { LaunchTarget } from "../types";
import { Button } from "../ui/Button";
import { useCommand, type Toast } from "../ui/useCommand";
import { AccountPicker } from "./launch/AccountPicker";
import { BatchBanner } from "./launch/BatchBanner";
import { targetText, useTargetParse } from "./launch/target";

/** Seconds between accounts of a batch launched from here. */
const BATCH_GAP_MS = 6_000;
const field = "rounded-xl border border-white/10 bg-black/40 text-sm text-white placeholder:text-zinc-500";

/** The Launch tab: pick a game or favourite and the accounts to start in it. */
export function LaunchView({ rt: runtime, manager, onToast: toast }: { rt: PcRuntime; manager: RemoteManager; onToast: Toast }) {
  const snapshot = runtime.snapshot!;
  const pcId = runtime.pc.pcId;
  const viewOnly = snapshot.role === "readonly";
  const locked = snapshot.vaultLocked;
  const link = useTargetParse(manager, pcId);
  const { pending, send } = useCommand(manager, pcId, toast);
  const [picked, setPicked] = useState<Set<number>>(() => new Set());
  const [fps, setFps] = useState("");
  const fpsCap = fps ? Number(fps) : null;
  const launching = pending !== null;
  const parsed = link.parsed;
  const target = parsed?.kind === "target" ? parsed.target : null;

  const launch = (to: LaunchTarget) => {
    const ids = [...picked];
    if (viewOnly || ids.length === 0) return;
    if (ids.length === 1) return void send("launch", { op: "launch", accountId: ids[0], target: to, fpsCap }, "Launching the account");
    void send("launch", { op: "bulkLaunch", request: { accountIds: ids, target: to, delayMs: BATCH_GAP_MS, sameServer: "off", fpsCap } }, `Launching ${ids.length} accounts, one at a time`);
  };
  const launchFavourite = (favouriteId: number) => {
    if (!viewOnly) void send("launch", { op: "launchFavourite", favouriteId, accountIds: [...picked], fpsCap }, "Launching the favourite");
  };

  const batch = snapshot.bulkProgress;
  const launchLabel = locked ? "Unlock Cobra on the PC first" : launching ? "Launching…" : picked.size === 1 ? "Launch 1 account" : `Launch ${picked.size} accounts`;

  return (
    <div className="space-y-4">
      {batch && !batch.done && <BatchBanner batch={batch} onCancel={viewOnly ? undefined : () => void manager.rpc(pcId, { op: "bulkCancel", batchId: batch.batchId }).catch(() => {})} />}

      <section className="glass-card space-y-3 rounded-2xl p-4">
        <h2 className="text-sm font-semibold text-white">Where to</h2>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            value={link.text}
            onChange={(e) => void link.change(e.target.value)}
            placeholder="Game, server or share link, or a place ID"
            aria-label="Game or server link"
            className={`flex-1 px-3.5 py-2.5 focus:border-lime-400 focus:outline-none ${field}`}
          />
          <input type="number" min={5} max={360} value={fps} onChange={(e) => setFps(e.target.value)} placeholder="Max FPS" aria-label="Max FPS" className={`w-full px-3 py-2.5 sm:w-28 ${field}`} />
        </div>
        {target && <p className="break-all text-xs text-lime-300">Goes to: {targetText(target)}</p>}
        {(parsed?.kind === "username" || parsed?.kind === "jobIdOnly") && <p className="text-xs text-amber-300">Paste a game, server or share link here. Usernames and server IDs on their own only work in the Cobra app.</p>}
        {(parsed?.kind === "invalid" || parsed?.kind === "unsupported") && <p className="text-xs text-red-300">{parsed.reason}</p>}

        {snapshot.favourites.length > 0 && (
          <div className="pt-1">
            <h3 className="mb-1.5 text-xs text-zinc-400">Favourites</h3>
            <div className="flex flex-wrap gap-1.5">
              {snapshot.favourites.map((favourite) => (
                <Button key={favourite.id} disabled={viewOnly || launching || locked} onClick={() => launchFavourite(favourite.id)} className="px-3 hover:border-lime-400/40 hover:bg-lime-400/10">
                  ★ <bdi>{favourite.name}</bdi>
                </Button>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="glass-card space-y-3 rounded-2xl p-4" aria-label="Accounts">
        <AccountPicker accounts={snapshot.accounts} groups={snapshot.groups} picked={picked} onPick={setPicked} />
        {!viewOnly && (
          <button
            type="button"
            disabled={launching || locked || picked.size === 0 || !target}
            onClick={() => target && launch(target)}
            className="w-full rounded-xl bg-lime-400 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-lime-300 disabled:opacity-40"
          >
            {launchLabel}
          </button>
        )}
      </section>
    </div>
  );
}
