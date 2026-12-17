import type { ReactNode } from "react";
import type { PcRuntime } from "../transport";

const TONES = {
  warn: "border-amber-400/30 bg-amber-400/10 text-amber-200",
  info: "border-sky-400/30 bg-sky-400/10 text-sky-200",
  plain: "border-white/10 bg-white/5 text-zinc-300",
};

function Notice({ tone, children, clamp = false }: { tone: keyof typeof TONES; children: ReactNode; clamp?: boolean }) {
  return <p className={`rounded-xl border px-4 py-2.5 text-xs ${TONES[tone]} ${clamp ? "line-clamp-3 break-words" : ""}`}>{children}</p>;
}

/** What the person should know about a connected PC before using it. */
export function Notices({ runtime }: { runtime: PcRuntime }) {
  const snapshot = runtime.snapshot!;
  return (
    <>
      {runtime.problem && <Notice tone="warn">{runtime.problem}</Notice>}
      {runtime.lastNotice?.error && (
        <Notice tone="warn" clamp>
          {runtime.lastNotice.message}
        </Notice>
      )}
      {snapshot.windowsLocked && (
        <Notice tone="warn">
          <strong>Windows is locked.</strong> Commands still work, but Windows stops live previews while it's locked. To keep watching, turn the monitor off instead of locking.
        </Notice>
      )}
      {snapshot.vaultLocked && (
        <Notice tone="info">
          <strong>
            Cobra is locked on <bdi>{runtime.pc.pcName}</bdi>.
          </strong>{" "}
          You can watch and close clients, but launching or rejoining needs it unlocked on the PC.
        </Notice>
      )}
      {snapshot.role === "readonly" && (
        <Notice tone="plain">
          This device is paired as <strong>View only</strong>. To control the PC from here, change that in Cobra under Settings → Remote.
        </Notice>
      )}
    </>
  );
}
