import { useMemo, useState } from "react";
import { Notices } from "./app/Notices";
import { PcStatus } from "./app/PcStatus";
import { PcSwitcher } from "./app/PcSwitcher";
import { runningCount } from "./app/running";
import { Tabs, type Tab } from "./app/Tabs";
import { useDashboard } from "./app/useDashboard";
import { Toast, useToast } from "./app/useToast";
import { ClientsView } from "./components/ClientsView";
import { InstallHint } from "./components/InstallHint";
import { LaunchView } from "./components/LaunchView";
import { MonitorView } from "./components/MonitorView";
import { PairView } from "./components/PairView";
import { PcBoundary } from "./components/Boundary";
import type { PairedPc } from "./storage";

type QrHash = { pairId: string; secretB64: string };

/** A pairing QR code opens this page at `#pair=<id>.<secret>`. Reads it and takes it out of the
 * address bar, so the secret doesn't stay in history or get shared with the link. */
function takeQrHash(): QrHash | null {
  const found = /^#pair=([\w-]+)\.([\w-]+)/.exec(window.location.hash);
  if (!found) return null;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return { pairId: found[1], secretB64: found[2] };
}

export function App() {
  const [toast, showToast] = useToast();
  const dashboard = useDashboard(showToast);
  const { pcs, runtimes, manager } = dashboard;
  const [chosen, setChosen] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [qrHash, setQrHash] = useState<QrHash | null>(takeQrHash);
  const [tab, setTab] = useState<Tab>("clients");

  const selected = pcs.some((pc) => pc.pcId === chosen) ? chosen : (pcs[0]?.pcId ?? null);
  const runtime = selected ? (runtimes[selected] ?? null) : null;
  const totalRunning = useMemo(() => Object.values(runtimes).reduce((sum, r) => sum + (r.status === "online" ? runningCount(r.snapshot) : 0), 0), [runtimes]);

  const paired = async (pc: PairedPc) => {
    await dashboard.paired(pc);
    setChosen(pc.pcId);
    setQrHash(null);
    setPairing(false);
    showToast(`Paired with ${pc.pcName}`);
  };
  const forget = async (pcId: string) => {
    const left = await dashboard.forget(pcId);
    if (selected === pcId) setChosen(left[0]?.pcId ?? null);
    showToast("This browser forgot the PC");
  };

  if (dashboard.problem) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center text-sm">
        <h1 className="font-semibold text-red-300">This browser's encrypted storage didn't open</h1>
        <p className="max-w-md text-zinc-400">{dashboard.problem} Private windows and blocked site data can cause this too: the page needs site storage to remember your PCs.</p>
        <button type="button" onClick={dashboard.retry} className="rounded-lg bg-lime-400 px-4 py-1.5 text-xs font-semibold text-zinc-950">
          Try again
        </button>
      </main>
    );
  }

  if (!dashboard.ready || !manager) return <p className="flex min-h-screen items-center justify-center text-sm text-zinc-400">Opening encrypted storage…</p>;

  if (qrHash || pairing || pcs.length === 0) {
    return (
      <div className="min-h-screen">
        <PairView
          qrHash={qrHash}
          pairedPcs={pcs}
          canCancel={pcs.length > 0 || !!qrHash}
          onCancel={() => {
            setQrHash(null);
            setPairing(false);
          }}
          onPaired={paired}
        />
      </div>
    );
  }

  const live = runtime?.status === "online" && runtime.snapshot ? runtime : null;
  const view = live && { rt: live, manager, onToast: showToast };

  return (
    <div className="min-h-screen pb-20 sm:pb-8">
      <InstallHint />
      <header className="sticky top-0 z-30 border-b border-white/10 bg-zinc-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <img src="/icon.png" alt="" className="h-8 w-8 rounded-lg" />
            <h1 className="wordmark text-base text-white">
              <span className="wordmark-accent">Void</span>Manager
            </h1>
            <span className="rounded-full bg-white/10 px-2 py-0.5 font-mono text-[10px] text-zinc-300">{totalRunning} running</span>
          </div>
          <PcSwitcher pcs={pcs} runtimes={runtimes} selected={selected} onSelect={setChosen} onPair={() => setPairing(true)} />
        </div>
        {live?.snapshot && (
          <div className="mx-auto hidden max-w-6xl items-center justify-between border-t border-white/5 px-4 sm:flex">
            <Tabs tab={tab} onTab={setTab} place="top" />
            <div className="flex items-center gap-3 text-xs text-zinc-500">
              {live.snapshot.pcName !== live.pc.pcName && (
                <span className="max-w-[16rem] truncate text-amber-300">
                  Now calls itself “<bdi>{live.snapshot.pcName}</bdi>”
                </span>
              )}
              <span>
                Cobra {live.snapshot.appVersion}, {live.snapshot.role === "readonly" ? "view only" : "full control"}
              </span>
              <button type="button" onClick={() => void forget(live.pc.pcId)} className="hover:text-red-400">
                Forget this PC
              </button>
            </div>
          </div>
        )}
      </header>

      <main className="mx-auto max-w-6xl px-4 py-4">
        {dashboard.outdated && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-2.5 text-xs text-amber-200">
            <span>
              <strong>A newer version of this page is out.</strong> Reload to get it.
            </span>
            <button type="button" onClick={() => window.location.reload()} className="rounded-lg bg-amber-400 px-3 py-1 font-semibold text-zinc-950">
              Reload
            </button>
          </div>
        )}
        {runtime && !view && <PcStatus runtime={runtime} onForget={() => void forget(runtime.pc.pcId)} />}
        {view && live && (
          <>
            <PcBoundary key={live.pc.pcId} pcName={live.pc.pcName} onForget={() => void forget(live.pc.pcId)}>
              <div className="space-y-4">
                <Notices runtime={view.rt} />
                {tab === "clients" && <ClientsView key={live.pc.pcId} {...view} />}
                {tab === "launch" && <LaunchView key={live.pc.pcId} {...view} />}
                {tab === "monitor" && <MonitorView key={live.pc.pcId} {...view} />}
              </div>
            </PcBoundary>
            <div className="mt-6 flex justify-center sm:hidden">
              <button type="button" onClick={() => void forget(live.pc.pcId)} className="text-xs text-zinc-500 hover:text-red-400">
                Forget <bdi>{live.pc.pcName}</bdi>
              </button>
            </div>
          </>
        )}
      </main>

      {view && <Tabs tab={tab} onTab={setTab} place="bottom" />}
      <Toast toast={toast} />
    </div>
  );
}
