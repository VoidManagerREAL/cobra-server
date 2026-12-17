import { useEffect, useState } from "react";
import type { SystemUsage } from "../../types";

/** Samples kept for the chart: a few minutes at the PC's update rate. */
const KEPT_SAMPLES = 120;
type Sample = { cpu: number; memory: number };

const memoryShare = (usage: SystemUsage) => Math.min(100, (usage.memUsedMb / Math.max(1, usage.memTotalMb)) * 100);

/** The PC's usage over the last few minutes, sampled as updates arrive and kept on this device only. */
function useHistory(usage: SystemUsage | null): Sample[] {
  const [history, setHistory] = useState<Sample[]>([]);
  const cpu = usage?.cpuPct ?? null;
  const memory = usage ? memoryShare(usage) : null;
  useEffect(() => {
    if (memory === null) return;
    setHistory((before) => [...before, { cpu: cpu ?? 0, memory }].slice(-KEPT_SAMPLES));
  }, [cpu, memory]);
  return history;
}

function Meter({ label, value, share, colour }: { label: string; value: string; share: number; colour: string }) {
  return (
    <div className="glass-card rounded-2xl p-4">
      <h2 className="text-xs text-zinc-400">{label}</h2>
      <p className="mt-1 font-mono text-2xl font-bold text-white">{value}</p>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share)}>
        <div className={`h-full transition-all ${colour}`} style={{ width: `${Math.min(100, share)}%` }} />
      </div>
    </div>
  );
}

function line(samples: Sample[], pick: (sample: Sample) => number): string {
  const step = 120 / (samples.length - 1);
  return samples.map((sample, i) => `${(i * step).toFixed(2)},${(40 - (Math.min(100, pick(sample)) / 100) * 40).toFixed(2)}`).join(" ");
}

/** CPU and memory now, and a chart of the last few minutes. */
export function Usage({ usage }: { usage: SystemUsage | null }) {
  const history = useHistory(usage);
  const cpu = usage?.cpuPct;
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Meter label="CPU" value={cpu != null ? `${Math.round(cpu)}%` : "n/a"} share={cpu ?? 0} colour="bg-lime-400" />
        <Meter label="Memory" value={usage ? `${(usage.memUsedMb / 1024).toFixed(1)} of ${(usage.memTotalMb / 1024).toFixed(0)} GB` : "n/a"} share={usage ? memoryShare(usage) : 0} colour="bg-sky-400" />
      </div>
      {history.length > 2 && (
        <figure className="glass-card rounded-2xl p-4">
          <figcaption className="flex items-center justify-between text-xs text-zinc-400">
            <span>The last few minutes</span>
            <span className="flex gap-3">
              <span className="text-lime-400">CPU</span>
              <span className="text-sky-400">Memory</span>
            </span>
          </figcaption>
          <svg viewBox="0 0 120 40" preserveAspectRatio="none" className="mt-2 h-20 w-full" aria-hidden="true">
            <polyline fill="none" stroke="var(--color-lime-400)" strokeWidth="1.2" vectorEffect="non-scaling-stroke" points={line(history, (s) => s.cpu)} />
            <polyline fill="none" stroke="var(--color-sky-400)" strokeWidth="1.2" vectorEffect="non-scaling-stroke" points={line(history, (s) => s.memory)} />
          </svg>
        </figure>
      )}
    </>
  );
}
