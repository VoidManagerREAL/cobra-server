import type { ReactNode } from "react";
import type { PairOffer } from "../../pairing";
import type { PairedPc } from "../../storage";
import { nameKey } from "../../validate";
import { Button } from "../../ui/Button";

export function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-300">
      {children}
    </p>
  );
}

function Panel({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-lime-400/40 bg-lime-400/5 p-5 text-center">
      <h2 className="text-xs font-medium text-lime-300">{heading}</h2>
      {children}
    </section>
  );
}

const BigCode = ({ digits, size = "text-3xl" }: { digits: string; size?: string }) => <p className={`my-3 font-mono ${size} font-bold tracking-[0.2em] text-white`}>{digits}</p>;

/** The PC answered: what to check before saying yes. */
export function OfferStep({ offer, paired, accepting, onAccept, onCancel }: { offer: PairOffer; paired: PairedPc[]; accepting: boolean; onAccept: () => void; onCancel: () => void }) {
  // Another paired PC whose name looks the same: someone may be passing as it.
  const twin = paired.find((pc) => pc.pcId !== offer.pc.pcId && nameKey(pc.pcName) === nameKey(offer.pc.pcName));
  return (
    <Panel heading={offer.sas ? "Check the code on your PC" : "Your PC said yes"}>
      <p className="my-3 break-words text-xl font-semibold text-white">
        Pair with <bdi>{offer.pc.pcName}</bdi>?
      </p>
      {twin && (
        <p role="alert" className="mb-3 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3.5 py-2.5 text-xs text-amber-200">
          This isn't <bdi>{twin.pcName}</bdi>, the PC you already paired: it's a different PC with a name that looks the same. Only go on if you meant to add a second PC with this name.
        </p>
      )}
      {offer.sas ? (
        <>
          <BigCode digits={offer.sas} />
          <p className="text-xs text-zinc-300">Only pair if Cobra on your PC shows exactly these digits. If they're different, or Cobra shows none, cancel: someone else answered.</p>
        </>
      ) : (
        <p className="text-xs text-zinc-300">Only go on if it was your own PC's QR code that you scanned.</p>
      )}
      <div className="mt-4 flex justify-center gap-2">
        <Button size="md" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="md" tone="main" disabled={accepting} onClick={onAccept}>
          {accepting ? "Pairing…" : offer.sas ? "They match, pair" : "Pair"}
        </Button>
      </div>
    </Panel>
  );
}

/** A typed code: these digits must show on the PC before it's approved there. */
export function CodeStep({ digits, onCancel }: { digits: string; onCancel: () => void }) {
  return (
    <Panel heading="Check this on your PC">
      <BigCode digits={digits} size="text-4xl" />
      <p className="text-xs text-zinc-300">
        Cobra on your PC should show the same 6 digits. If it does, click <strong>Approve</strong> there, then confirm here.
      </p>
      <Button size="md" className="mt-4" onClick={onCancel}>
        Cancel
      </Button>
    </Panel>
  );
}

/** A scanned QR code, waiting for the PC to approve. */
export function QrWaitStep({ onCancel }: { onCancel: () => void }) {
  return (
    <section className="py-8 text-center" aria-live="polite">
      <span className="mx-auto mb-3 block h-7 w-7 animate-spin rounded-full border-2 border-lime-400 border-t-transparent" />
      <h2 className="text-sm font-medium text-white">Approve this on your PC</h2>
      <p className="mt-1 text-xs text-zinc-400">Click Approve in Cobra on the PC showing the QR code.</p>
      <p className="mt-2 text-xs text-amber-300">
        Cobra should say this device <strong>scanned the QR code</strong>, with no 6-digit code. If it shows 6 digits or says the code was typed in, click Deny: someone else
        answered.
      </p>
      <Button size="md" className="mt-4" onClick={onCancel}>
        Cancel
      </Button>
    </section>
  );
}
