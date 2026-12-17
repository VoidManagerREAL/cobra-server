import { useEffect, useRef, useState } from "react";
import { pairWithManualCode, pairWithQr, type PairOffer, type PairTask } from "../pairing";
import { defaultRelayUrl, detectDeviceLabel, type PairedPc } from "../storage";
import { errorText } from "../ui/useCommand";
import { CodeForm, MIN_CODE_LENGTH } from "./pair/CodeForm";
import { CodeStep, OfferStep, QrWaitStep } from "./pair/steps";

/** Where pairing is: the form, waiting on a scanned code, showing a typed code's digits, or the PC's offer. */
type Step = { at: "form"; connecting: boolean } | { at: "qrWait" } | { at: "digits"; digits: string } | { at: "offer"; offer: PairOffer };

const FORM: Step = { at: "form", connecting: false };
const isCancel = (error: unknown) => errorText(error) === "Cancelled";

type Props = {
  qrHash: { pairId: string; secretB64: string } | null;
  pairedPcs: PairedPc[];
  onPaired: (pc: PairedPc) => Promise<void>;
  onCancel?: () => void;
  canCancel: boolean;
};

/** Pairing this browser with a PC, from a scanned QR code (`qrHash`) or a typed code. */
export function PairView({ qrHash, pairedPcs, onPaired, onCancel, canCancel }: Props) {
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(detectDeviceLabel);
  const [relayUrl, setRelayUrl] = useState(defaultRelayUrl);
  const [step, setStep] = useState<Step>(FORM);
  const [accepting, setAccepting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const task = useRef<PairTask | null>(null);

  const follow = (started: PairTask, stillWanted: () => boolean = () => true) => {
    task.current = started;
    started.promise.then(
      (offer) => stillWanted() && setStep({ at: "offer", offer }),
      (error: unknown) => {
        if (!stillWanted()) return;
        if (!isCancel(error)) setProblem(errorText(error));
        setStep(FORM);
      },
    );
  };

  useEffect(() => {
    if (!qrHash) return;
    let wanted = true;
    setProblem(null);
    setStep({ at: "qrWait" });
    const started = pairWithQr(relayUrl, qrHash.pairId, qrHash.secretB64, deviceName);
    follow(started, () => wanted);
    return () => {
      wanted = false;
      started.cancel();
    };
  }, [qrHash]); // eslint-disable-line react-hooks/exhaustive-deps

  const pairByCode = () => {
    const typed = code.trim().toUpperCase();
    if (typed.length < MIN_CODE_LENGTH) return;
    setProblem(null);
    setStep({ at: "form", connecting: true });
    follow(pairWithManualCode(relayUrl, typed, deviceName.trim() || detectDeviceLabel(), (digits) => setStep({ at: "digits", digits })));
  };

  const cancel = () => {
    task.current?.cancel();
    task.current = null;
    setStep(FORM);
    if (qrHash) onCancel?.();
  };

  /** Said yes: the PC enrolls this browser, then it's saved here. */
  const accept = async (offer: PairOffer) => {
    setAccepting(true);
    setProblem(null);
    try {
      await onPaired(await offer.confirm());
    } catch (error) {
      setProblem(errorText(error));
      setStep(FORM);
    } finally {
      setAccepting(false);
    }
  };

  let body;
  switch (step.at) {
    case "offer":
      body = <OfferStep offer={step.offer} paired={pairedPcs} accepting={accepting} onAccept={() => void accept(step.offer)} onCancel={cancel} />;
      break;
    case "digits":
      body = <CodeStep digits={step.digits} onCancel={cancel} />;
      break;
    case "qrWait":
      body = <QrWaitStep onCancel={cancel} />;
      break;
    case "form":
      body = (
        <CodeForm
          code={code}
          onCode={setCode}
          deviceName={deviceName}
          onDeviceName={setDeviceName}
          relayUrl={relayUrl}
          onRelayUrl={setRelayUrl}
          connecting={step.connecting}
          problem={problem}
          onBack={canCancel ? onCancel : undefined}
          onSubmit={pairByCode}
        />
      );
  }

  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <div className="glass-card rounded-2xl p-6 shadow-2xl">
        <header className="mb-5 flex items-center gap-3">
          <img src="/icon.png" alt="" className="h-10 w-10 rounded-xl" />
          <div>
            <h1 className="text-lg font-semibold text-white">Pair with a Cobra PC</h1>
            <p className="text-xs text-zinc-400">Encrypted end to end, no account needed</p>
          </div>
        </header>
        {body}
        <p className="mt-5 border-t border-white/5 pt-4 text-[11px] leading-relaxed text-zinc-500">
          The keys for your PCs stay in this browser, and commands and pictures are encrypted end to end. The relay can still see which PCs this browser talks to and when, and whoever hosts
          this page could change its code. Roblox cookies and your vault password never leave your PC.
        </p>
      </div>
    </main>
  );
}
