import { useEffect, useRef, useState } from "react";
import { confirmPairedPc, fallBackStalePairings, loadPairedPcs, removePairedPc, upsertPairedPc, type PairedPc } from "../storage";
import { RemoteManager, type PcRuntime, type RelayIssue } from "../transport";
import { errorText } from "../ui/useCommand";

/** How often pairings the PC never confirmed are checked for falling back to the previous one. */
const STALE_CHECK_MS = 60_000;

const RELAY_ISSUES: Record<string, string> = {
  frame_too_large: "The relay dropped a message that was too big for it.",
  rate_limited: "The relay is slowing this browser down. Give it a moment before trying again.",
  bad_version: "The relay dropped a message it couldn't read. Reload this page.",
};

/** The paired PCs saved in this browser and the live connection to them. */
export function useDashboard(toast: (text: string, error?: boolean) => void) {
  const [attempt, setAttempt] = useState(0);
  const [storage, setStorage] = useState<{ ready: boolean; problem: string | null }>({ ready: false, problem: null });
  const [pcs, setPcsState] = useState<PairedPc[]>([]);
  const [runtimes, setRuntimes] = useState<Record<string, PcRuntime>>({});
  const [outdated, setOutdated] = useState(false);
  const manager = useRef<RemoteManager | null>(null);
  const confirming = useRef(new Set<string>());

  /** New paired PCs, for the page and the connection both. */
  const adopt = (next: PairedPc[]) => {
    setPcsState(next);
    manager.current?.setPcs(next);
  };

  useEffect(() => {
    let current = true;
    setStorage({ ready: false, problem: null });
    loadPairedPcs().then(
      (saved) => {
        if (!current) return;
        const connection = new RemoteManager();
        manager.current = connection;
        let lastIssue: RelayIssue | null = null;
        connection.subscribe(() => {
          setRuntimes(connection.getRuntimes());
          setOutdated(connection.isUpgradeRequired());
          const issue = connection.getRelayIssue();
          if (!issue || issue === lastIssue) return;
          lastIssue = issue;
          toast(RELAY_ISSUES[issue.code] ?? issue.code, true);
        });
        adopt(saved);
        setStorage({ ready: true, problem: null });
      },
      (error: unknown) => current && setStorage({ ready: false, problem: errorText(error) }),
    );
    return () => {
      current = false;
      manager.current?.destroy();
      manager.current = null;
    };
  }, [attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new pairing that replaced an old one is kept once the PC has let this browser in with it.
  useEffect(() => {
    for (const pc of pcs) {
      const runtime = runtimes[pc.pcId];
      if (!pc.previous || runtime?.status !== "online") continue;
      const key = `${pc.pcId}/${runtime.pc.deviceId}`;
      if (confirming.current.has(key)) continue;
      confirming.current.add(key);
      confirmPairedPc(pc.pcId, runtime.pc.deviceId)
        .then(adopt, (error: unknown) => console.warn("remote: could not save the confirmed pairing", error))
        .finally(() => confirming.current.delete(key));
    }
  }, [pcs, runtimes]); // eslint-disable-line react-hooks/exhaustive-deps

  // One the PC never confirmed falls back to the pairing before it.
  useEffect(() => {
    if (!storage.ready) return;
    const timer = window.setInterval(() => {
      fallBackStalePairings(Date.now()).then(
        (next) => next && adopt(next),
        (error: unknown) => console.warn("remote: could not fall back to the previous pairing", error),
      );
    }, STALE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [storage.ready]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    ...storage,
    pcs,
    runtimes,
    outdated,
    manager: manager.current,
    retry: () => setAttempt((n) => n + 1),
    paired: async (pc: PairedPc) => adopt(await upsertPairedPc(pc)),
    forget: async (pcId: string) => {
      const next = await removePairedPc(pcId);
      adopt(next);
      return next;
    },
  };
}
