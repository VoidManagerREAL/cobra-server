import { useState } from "react";
import type { Limits, RemoteInstance } from "../../types";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";

/** A whole number in `[min, max]` from a text box, or null when it's empty. */
function bounded(text: string, min: number, max: number): number | null {
  if (text.trim() === "") return null;
  const value = Math.round(Number(text)) || 0;
  return Math.min(max, Math.max(min, value));
}

const field = "w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white";

/** A client's CPU cap, memory trimming and Efficiency mode. */
export function LimitsDialog({ client, onClose, onSave }: { client: RemoteInstance; onClose: () => void; onSave: (limits: Limits) => Promise<void> }) {
  const current = client.limits;
  const [cpu, setCpu] = useState(current.cpuCap ? String(current.cpuCap) : "");
  const [trim, setTrim] = useState(current.trimEveryMin == null ? "" : String(current.trimEveryMin));
  const [eco, setEco] = useState(current.eco);
  const save = () => {
    const cpuCap = bounded(cpu, 1, 100);
    void onSave({ cpuCap: cpuCap || null, eco, trimEveryMin: bounded(trim, 0, 240), affinity: current.affinity });
  };
  return (
    <Dialog label="Limits for this client" onClose={onClose}>
      <form
        className="p-5"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <h2 className="text-base font-semibold text-white">Limits for this client</h2>
        <label className="mt-4 block text-xs text-zinc-400">
          Most CPU it may use, in % (leave empty for no limit)
          <input type="number" min={1} max={100} value={cpu} onChange={(e) => setCpu(e.target.value)} placeholder="25" className={`mt-1 ${field}`} />
        </label>
        <label className="mt-3 block text-xs text-zinc-400">
          Free its memory every so many minutes (0 for never, empty for the app's setting)
          <input type="number" min={0} max={240} value={trim} onChange={(e) => setTrim(e.target.value)} placeholder="15" className={`mt-1 ${field}`} />
        </label>
        <label className="mt-3 flex items-center justify-between rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm text-zinc-200">
          Windows Efficiency mode
          <input type="checkbox" checked={eco} onChange={(e) => setEco(e.target.checked)} className="h-4 w-4 accent-lime-400" />
        </label>
        <div className="mt-5 flex justify-end gap-2">
          <Button size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button size="md" tone="main" type="submit">
            Save limits
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
