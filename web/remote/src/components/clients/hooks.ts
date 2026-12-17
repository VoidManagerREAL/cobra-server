import { useCallback, useEffect, useRef, useState } from "react";
import type { PcRuntime, RemoteManager } from "../../transport";
import type { RemoteInstance, RemotePreviewTarget } from "../../types";

/** True once nobody has touched the page for `ms`. */
export function useIdle(ms: number): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    const kinds = ["pointerdown", "keydown", "wheel", "scroll", "touchstart"] as const;
    let timer = 0;
    const restart = () => {
      window.clearTimeout(timer);
      setIdle(false);
      timer = window.setTimeout(() => setIdle(true), ms);
    };
    restart();
    kinds.forEach((kind) => window.addEventListener(kind, restart, { passive: true, capture: true }));
    return () => {
      window.clearTimeout(timer);
      kinds.forEach((kind) => window.removeEventListener(kind, restart, { capture: true }));
    };
  }, [ms]);
  return idle;
}

/** Whether the page is the one being looked at (not a background tab or a locked phone). */
export function usePageShown(): boolean {
  const [shown, setShown] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setShown(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return shown;
}

/** Which client cards are on screen (or nearly), keyed by their `data-client` attribute. `track`
 * goes on each card's `ref`. */
export function useOnScreen(): { onScreen: Set<string>; track: (id: string) => (element: HTMLElement | null) => void } {
  const [onScreen, setOnScreen] = useState<Set<string>>(() => new Set());
  const observer = useRef<IntersectionObserver | null>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    const watcher = new IntersectionObserver(
      (entries) =>
        setOnScreen((before) => {
          const now = new Set(before);
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.client;
            if (!id) continue;
            if (entry.isIntersecting) now.add(id);
            else now.delete(id);
          }
          return now;
        }),
      { rootMargin: "120px" },
    );
    observer.current = watcher;
    cards.current.forEach((card) => watcher.observe(card));
    return () => {
      watcher.disconnect();
      observer.current = null;
    };
  }, []);
  // One ref callback per card, kept, so React only calls it when the card mounts or unmounts.
  const callbacks = useRef(new Map<string, (element: HTMLElement | null) => void>());
  const track = useCallback((id: string) => {
    let callback = callbacks.current.get(id);
    if (!callback) {
      callback = (element: HTMLElement | null) => {
        const before = cards.current.get(id);
        if (before) observer.current?.unobserve(before);
        if (element) {
          cards.current.set(id, element);
          observer.current?.observe(element);
          return;
        }
        cards.current.delete(id);
        callbacks.current.delete(id);
        setOnScreen((now) => {
          if (!now.has(id)) return now;
          const without = new Set(now);
          without.delete(id);
          return without;
        });
      };
      callbacks.current.set(id, callback);
    }
    return callback;
  }, []);
  return { onScreen, track };
}

const CARD_PICTURE = { maxW: 240, fps: 2 };
const INSPECTOR_PICTURE = { maxW: 640, fps: 30 };
const MAX_CARD_PICTURES = 12;
const IDLE_MS = 2 * 60_000;

/** Asks the PC for pictures of what's on screen: the open inspector at full rate, or else the cards
 * in view at a trickle. Nothing while the page is hidden, idle, or the PC is locked, so the PC stops
 * capturing (which on Windows 10 also takes the yellow border off the game). Returns whether the
 * pictures are paused for being idle. */
export function usePreviewTargets(manager: RemoteManager, runtime: PcRuntime, clients: RemoteInstance[], onScreen: Set<string>, inspected: string | null): boolean {
  const pcId = runtime.pc.pcId;
  const idle = useIdle(IDLE_MS);
  const shown = usePageShown();
  const locked = runtime.snapshot?.windowsLocked ?? false;
  const paused = runtime.status !== "online" || runtime.previewsOff || locked || !shown || idle;

  // Clear this PC's pictures when the view closes or shows another PC, not on every update (that
  // would blank every card).
  useEffect(() => () => manager.setPreviewTargets(pcId, []), [manager, pcId]);

  const clientKey = clients.map((c) => c.id).join(",");
  const screenKey = [...onScreen].sort().join(",");
  useEffect(() => {
    let targets: RemotePreviewTarget[] = [];
    if (paused) {
      targets = [];
    } else if (inspected && clients.some((c) => c.id === inspected)) {
      targets = [{ instanceId: inspected, ...INSPECTOR_PICTURE }];
    } else {
      // Before the observer reports anything, every card counts as on screen.
      const seen = clients.filter((c) => onScreen.size === 0 || onScreen.has(c.id));
      targets = seen.slice(0, MAX_CARD_PICTURES).map((c) => ({ instanceId: c.id, ...CARD_PICTURE }));
    }
    manager.setPreviewTargets(pcId, targets);
  }, [manager, pcId, paused, inspected, clientKey, screenKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return idle;
}
