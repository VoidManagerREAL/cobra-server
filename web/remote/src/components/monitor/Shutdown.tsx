import { useState } from "react";
import { Button } from "../../ui/Button";

/** Shutting the PC down after a while (closing the clients first), or calling that off. */
export function Shutdown({ at, send }: { at: number | null; send: (command: Record<string, unknown>, done: string) => void }) {
  const [minutes, setMinutes] = useState("60");
  const schedule = () => {
    const seconds = Math.max(60, Math.round(Number(minutes) * 60) || 0);
    send({ op: "shutdownSchedule", inSecs: seconds, closeClients: true }, `The PC shuts down in ${Math.round(seconds / 60)} min`);
  };
  return (
    <section className="glass-card space-y-3 rounded-2xl p-4">
      <h2 className="text-sm font-semibold text-white">Shut down the PC later</h2>
      {at ? (
        <>
          <p className="text-xs text-amber-300">Shutting down at {new Date(at).toLocaleTimeString()}</p>
          <Button size="md" onClick={() => send({ op: "shutdownCancel" }, "The shutdown is off")}>
            Don't shut down
          </Button>
        </>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            schedule();
          }}
        >
          <label className="flex items-center gap-2 text-xs text-zinc-400">
            In
            <input type="number" min={1} max={10080} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="w-24 rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white" />
            minutes
          </label>
          <Button size="md" type="submit" className="ml-auto">
            Set
          </Button>
        </form>
      )}
    </section>
  );
}
