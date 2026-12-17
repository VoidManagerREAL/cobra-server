import { useState, type FormEvent } from "react";
import { isLocalDashboard } from "../../storage";
import { Problem } from "./steps";

/** Codes are at least this long, without the dash. */
export const MIN_CODE_LENGTH = 6;
const field = "w-full rounded-xl border border-white/10 bg-black/40 text-white focus:border-lime-400 focus:outline-none";

type Props = {
  code: string;
  onCode: (code: string) => void;
  deviceName: string;
  onDeviceName: (name: string) => void;
  relayUrl: string;
  onRelayUrl: (url: string) => void;
  connecting: boolean;
  problem: string | null;
  onBack?: () => void;
  onSubmit: () => void;
};

/** Pairing by the code the PC shows, and what to call this device. */
export function CodeForm({ code, onCode, deviceName, onDeviceName, relayUrl, onRelayUrl, connecting, problem, onBack, onSubmit }: Props) {
  const [relayShown, setRelayShown] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-zinc-300">
        On your Windows PC, open <strong>Cobra → Settings → Remote → Pair device</strong>. Scan the QR code it shows, or type its 8-character code here.
      </p>
      <label className="block text-xs font-medium text-zinc-400">
        Pairing code
        <input
          type="text"
          value={code}
          onChange={(e) => onCode(e.target.value.toUpperCase())}
          placeholder="ABCD-1234"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          className={`mt-1 px-4 py-3 text-center font-mono text-xl font-semibold tracking-[0.18em] placeholder:text-zinc-600 ${field}`}
        />
      </label>
      <label className="block text-xs font-medium text-zinc-400">
        Name for this device
        <input type="text" value={deviceName} onChange={(e) => onDeviceName(e.target.value)} maxLength={64} className={`mt-1 px-3.5 py-2.5 text-sm ${field}`} />
      </label>
      {isLocalDashboard() && (
        <div>
          <button type="button" aria-expanded={relayShown} onClick={() => setRelayShown((shown) => !shown)} className="text-xs text-zinc-500 hover:text-zinc-300">
            {relayShown ? "Hide the relay address" : "Use another relay…"}
          </button>
          {relayShown && <input type="url" aria-label="Relay address" value={relayUrl} onChange={(e) => onRelayUrl(e.target.value)} className={`mt-2 rounded-lg px-3 py-2 font-mono text-xs text-zinc-200 ${field}`} />}
        </div>
      )}
      {problem && <Problem>{problem}</Problem>}
      <div className="flex items-center gap-2 pt-1">
        {onBack && (
          <button type="button" onClick={onBack} className="rounded-xl border border-white/10 px-4 py-2.5 text-sm font-medium text-zinc-300 hover:bg-white/5">
            Back
          </button>
        )}
        <button
          type="submit"
          disabled={connecting || code.trim().length < MIN_CODE_LENGTH}
          className="flex-1 rounded-xl bg-lime-400 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-lime-300 disabled:opacity-40"
        >
          {connecting ? "Connecting…" : "Pair"}
        </button>
      </div>
    </form>
  );
}
