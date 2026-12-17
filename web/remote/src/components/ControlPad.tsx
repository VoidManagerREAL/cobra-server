import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { RemoteManager } from "../transport";
import { errorText } from "../ui/useCommand";
import { LivePreview } from "./LivePreview";
import { TouchControls, type Spot } from "./touchControls";

/** Held keys and camera drags are repeated this often while held. */
const REFRESH_MS = 250;
/** At most one error toast in this long, so a drag or held key doesn't repeat the same one. */
const ERROR_GAP_MS = 3_000;
/** How far the knob travels from the stick's centre, in px. */
const KNOB_TRAVEL = 28;

/** Calls `leave` when the page loses focus or is hidden, since a finger's release may then never
 * arrive and held input must not keep being refreshed. Returns the way to stop. */
export function onPageLeave(leave: () => void): () => void {
  const onHidden = () => document.visibilityState === "hidden" && leave();
  window.addEventListener("blur", leave);
  window.addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", onHidden);
  return () => {
    window.removeEventListener("blur", leave);
    window.removeEventListener("pagehide", leave);
    document.removeEventListener("visibilitychange", onHidden);
  };
}

const spotIn = (event: PointerEvent<HTMLElement>): Spot => {
  const box = event.currentTarget.getBoundingClientRect();
  return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
};

const noMenu = (event: { preventDefault: () => void }) => event.preventDefault();

type Props = {
  manager: RemoteManager;
  pcId: string;
  instanceId: string;
  live: boolean;
  emptyText: string;
  onError: (message: string) => void;
  onFps?: (fps: number) => void;
};

/** The live picture with touch controls over it (see `TouchControls`). The PC lets go of anything
 * still held when this closes or the connection drops; this lets go too when the picture stops. */
export function ControlPad({ manager, pcId, instanceId, live, emptyText, onError, onFps }: Props) {
  const errorShownAt = useRef(0);
  const reportError = useRef(onError);
  reportError.current = onError;
  const [knob, setKnob] = useState<Spot | null>(null);

  const controls = useRef<TouchControls | null>(null);
  const target = `${pcId}/${instanceId}`;
  const made = useRef("");
  if (!controls.current || made.current !== target) {
    made.current = target;
    controls.current = new TouchControls((command, quiet) => {
      manager.rpc(pcId, { id: instanceId, ...command }).catch((error: unknown) => {
        if (quiet || Date.now() - errorShownAt.current <= ERROR_GAP_MS) return;
        errorShownAt.current = Date.now();
        reportError.current(errorText(error));
      });
    });
  }
  const touch = controls.current;

  useEffect(() => {
    const timer = window.setInterval(() => touch.refresh(), REFRESH_MS);
    const letGo = () => {
      touch.letGo();
      setKnob(null);
    };
    const stopWatching = onPageLeave(letGo);
    return () => {
      window.clearInterval(timer);
      stopWatching();
      letGo();
    };
  }, [touch]);

  useEffect(() => {
    if (live) return;
    touch.letGo();
    setKnob(null);
  }, [live, touch]);

  if (!live) return <div className="flex aspect-video w-full items-center justify-center bg-black px-6 text-center text-sm text-zinc-500">{emptyText}</div>;

  const capture = (event: PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const lean = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const dx = (event.clientX - (box.left + box.width / 2)) / (box.width / 2);
    const dy = (event.clientY - (box.top + box.height / 2)) / (box.height / 2);
    const at = touch.leanStick(event.pointerId, dx, dy);
    if (at) setKnob(at);
  };
  const releaseStick = (event: PointerEvent<HTMLDivElement>) => touch.releaseStick(event.pointerId) && setKnob(null);
  const releaseJump = (event: PointerEvent<HTMLButtonElement>) => touch.releaseJump(event.pointerId);
  const lift = (cancelled: boolean) => (event: PointerEvent<HTMLCanvasElement>) => touch.fingerUp(event.pointerId, spotIn(event), cancelled);

  return (
    <div className="relative w-full bg-black">
      <LivePreview
        manager={manager}
        pcId={pcId}
        instanceId={instanceId}
        onFps={onFps}
        aria-label="Live view, tap to click and drag to look around"
        className="block h-auto w-full touch-none select-none"
        onContextMenu={noMenu}
        onPointerDown={(event) => {
          capture(event);
          touch.fingerDown(event.pointerId, spotIn(event), event.clientX, event.clientY);
        }}
        onPointerMove={(event) => touch.fingerMove(event.pointerId, spotIn(event), event.clientX, event.clientY)}
        onPointerUp={lift(false)}
        onPointerCancel={lift(true)}
        onLostPointerCapture={lift(true)}
      />
      <div
        role="presentation"
        className="absolute bottom-3 left-3 h-24 w-24 touch-none select-none rounded-full border-2 border-white/40 bg-black/25"
        onContextMenu={noMenu}
        onPointerDown={(event) => {
          event.preventDefault();
          if (!touch.grabStick(event.pointerId)) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          lean(event);
        }}
        onPointerMove={lean}
        onPointerUp={releaseStick}
        onPointerCancel={releaseStick}
        onLostPointerCapture={releaseStick}
      >
        <span
          className="pointer-events-none absolute left-1/2 top-1/2 h-10 w-10 rounded-full bg-white/70"
          style={{ transform: `translate(calc(-50% + ${(knob?.x ?? 0) * KNOB_TRAVEL}px), calc(-50% + ${(knob?.y ?? 0) * KNOB_TRAVEL}px))` }}
        />
      </div>
      <button
        type="button"
        aria-label="Jump"
        className="absolute bottom-4 right-4 flex h-16 w-16 touch-none select-none items-center justify-center rounded-full border-2 border-white/40 bg-black/25 text-2xl text-white active:bg-white/30"
        onContextMenu={noMenu}
        onPointerDown={(event) => {
          event.preventDefault();
          if (touch.pressJump(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={releaseJump}
        onPointerCancel={releaseJump}
        onLostPointerCapture={releaseJump}
      >
        ⤒
      </button>
    </div>
  );
}
