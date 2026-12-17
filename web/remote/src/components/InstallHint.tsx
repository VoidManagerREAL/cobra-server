import { useEffect, useState } from "react";

/** The browser's install prompt (Chrome and Edge on Android), kept until used. */
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };

const DISMISSED = "voidmanager.installHint";

/** Running as an installed app already (home screen, standalone). */
function installed() {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

const ios = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/** A one-line nudge to put Cobra on the home screen: Android gets an Install button, iPhone the
 * Share > Add to Home Screen steps. Gone once installed or dismissed. */
export function InstallHint() {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(null);
  const [hidden, setHidden] = useState(() => installed() || localStorage.getItem(DISMISSED) === "1");
  useEffect(() => {
    const keep = (e: Event) => {
      e.preventDefault();
      setPrompt(e as InstallPrompt);
    };
    const done = () => setHidden(true);
    window.addEventListener("beforeinstallprompt", keep);
    window.addEventListener("appinstalled", done);
    return () => {
      window.removeEventListener("beforeinstallprompt", keep);
      window.removeEventListener("appinstalled", done);
    };
  }, []);
  if (hidden || (!prompt && !ios())) return null;
  const dismiss = () => {
    localStorage.setItem(DISMISSED, "1");
    setHidden(true);
  };
  return (
    <div className="mx-auto mt-3 flex max-w-6xl items-center gap-3 px-4">
      <div className="glass-card flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm">
        <img src="/icon-192.png" alt="" className="h-9 w-9 rounded-lg" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-white">Put Cobra on your home screen</div>
          <div className="text-xs text-zinc-400">
            {prompt ? "Opens full screen, like an app." : "Tap Share, then Add to Home Screen."}
          </div>
        </div>
        {prompt && (
          <button
            type="button"
            className="rounded-lg bg-lime-400 px-3 py-1.5 text-xs font-bold text-zinc-950"
            onClick={async () => {
              await prompt.prompt();
              const { outcome } = await prompt.userChoice;
              if (outcome === "accepted") setHidden(true);
              setPrompt(null);
            }}
          >
            Install
          </button>
        )}
        <button type="button" aria-label="Dismiss" className="px-1.5 text-lg leading-none text-zinc-400" onClick={dismiss}>
          ×
        </button>
      </div>
    </div>
  );
}
