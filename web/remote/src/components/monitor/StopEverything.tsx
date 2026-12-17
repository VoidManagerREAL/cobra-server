import { useState } from "react";
import { Button } from "../../ui/Button";

/** The panic button, behind a second tap. */
export function StopEverything({ pcName, onStop }: { pcName: string; onStop: () => void }) {
  const [asking, setAsking] = useState(false);
  return (
    <section className="glass-card flex flex-col justify-between gap-3 rounded-2xl border-red-500/25 p-4">
      <div>
        <h2 className="text-sm font-semibold text-red-300">Stop everything</h2>
        <p className="mt-1 text-xs text-zinc-400">
          Stops running batches, turns auto-rejoin off and ends every Roblox client on <bdi>{pcName}</bdi> straight away.
        </p>
      </div>
      {asking ? (
        <div className="flex gap-2">
          <Button size="md" className="flex-1" onClick={() => setAsking(false)}>
            Keep them running
          </Button>
          <button
            type="button"
            onClick={() => {
              setAsking(false);
              onStop();
            }}
            className="flex-1 rounded-xl bg-red-600 py-2 text-xs font-semibold text-white hover:bg-red-500"
          >
            End every client
          </button>
        </div>
      ) : (
        <Button tone="danger" size="md" className="w-full font-semibold" onClick={() => setAsking(true)}>
          Stop everything…
        </Button>
      )}
    </section>
  );
}
