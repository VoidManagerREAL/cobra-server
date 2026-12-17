import type { ReactNode } from "react";
import type { PcRuntime } from "../transport";

function Card({ title, tone = "text-white", children, onForget }: { title: ReactNode; tone?: string; children: ReactNode; onForget?: () => void }) {
  return (
    <section className="glass-card mx-auto max-w-md rounded-2xl p-8 text-center">
      <h2 className={`text-base font-semibold ${tone}`}>{title}</h2>
      {children}
      {onForget && (
        <button type="button" onClick={onForget} className="mt-5 rounded-xl border border-white/10 px-4 py-2 text-xs text-zinc-400 hover:text-red-300">
          Forget this PC
        </button>
      )}
    </section>
  );
}

const Text = ({ children, tone = "text-zinc-400" }: { children: ReactNode; tone?: string }) => <p className={`mt-1.5 text-sm ${tone}`}>{children}</p>;

/** Why a PC isn't showing its tabs: not connected, or turned this browser away. */
export function PcStatus({ runtime, onForget }: { runtime: PcRuntime; onForget: () => void }) {
  const name = <bdi>{runtime.pc.pcName}</bdi>;
  switch (runtime.status) {
    case "tooMany":
      return (
        <Card title="This relay has too many of your PCs" tone="text-red-300" onForget={onForget}>
          <Text>A browser can follow up to 16 PCs on one relay. Forget one you don't use any more, then reload this page.</Text>
        </Card>
      );
    case "tooManyTabs":
      return (
        <Card title={<>{name} is open in 3 other tabs</>}>
          <Text>A PC can be followed from 3 tabs of this browser at once. This one connects when you close another.</Text>
        </Card>
      );
    case "paused":
      return (
        <Card title={<>Remote is paused on {name}</>} onForget={onForget}>
          <Text>This page connects again once Remote is turned back on in Cobra on that PC.</Text>
        </Card>
      );
    case "deviceBusy":
      return (
        <Card title="This device has too many sessions open" onForget={onForget}>
          <Text>This browser already has 3 sessions on {name}. This one connects when one of them ends.</Text>
        </Card>
      );
    default:
      return (
        <Card title={runtime.status === "connecting" ? <>Connecting to {name}…</> : <>{name} is offline</>} onForget={onForget}>
          {runtime.problem && <Text tone="text-amber-300">{runtime.problem}</Text>}
          <Text>Check that Cobra is running on the PC with Remote turned on in Settings → Remote. If you removed this browser there, forget the PC here and pair it again.</Text>
        </Card>
      );
  }
}
