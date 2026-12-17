import { useEffect, useState } from "react";
import type { PcRuntime, RemoteManager } from "../../transport";
import type { RemoteAccount, RemoteInstance } from "../../types";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ControlPad } from "../ControlPad";
import { LivePreview } from "../LivePreview";
import { accountName, noPictureText } from "./text";

type Props = {
  client: RemoteInstance;
  account: RemoteAccount | undefined;
  runtime: PcRuntime;
  manager: RemoteManager;
  viewOnly: boolean;
  onClose: () => void;
  onError: (message: string) => void;
  send: (command: Record<string, unknown>, done?: string) => void;
};

/** One client up close: the live picture (with touch control unless View-only) and window actions. */
export function Inspector({ client, account, runtime, manager, viewOnly, onClose, onError, send }: Props) {
  const [fps, setFps] = useState(0);
  useEffect(() => setFps(0), [client.id]);
  const preview = runtime.previews[client.id];
  const empty = noPictureText(preview?.status, runtime.previewsOff, true);
  const name = accountName(account, client.accountId);
  return (
    <Dialog wide label={name} onClose={onClose}>
      <header className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <h2 className="font-semibold text-white">
          <bdi>{name}</bdi>
          {fps > 0 && <span className="ml-2 font-mono text-xs font-normal text-zinc-400">{fps} FPS</span>}
        </h2>
        <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg px-2 py-1 text-sm text-zinc-400 hover:bg-white/10">
          ✕
        </button>
      </header>
      {viewOnly ? (
        <div className="aspect-video w-full bg-black">
          {preview?.picture ? (
            <LivePreview manager={manager} pcId={runtime.pc.pcId} instanceId={client.id} onFps={setFps} aria-label={`Live view of ${name}`} className="h-full w-full object-contain" />
          ) : (
            <p className="flex h-full items-center justify-center px-6 text-center text-sm text-zinc-500">{empty}</p>
          )}
        </div>
      ) : (
        <>
          <ControlPad manager={manager} pcId={runtime.pc.pcId} instanceId={client.id} live={!!preview?.picture} onFps={setFps} emptyText={empty} onError={onError} />
          <footer className="flex flex-wrap items-center gap-2 border-t border-white/10 p-3.5">
            <Button onClick={() => send({ op: "instanceShow", id: client.id, what: "restore" })}>Restore</Button>
            <Button onClick={() => send({ op: "instanceShow", id: client.id, what: "minimize" })}>Minimize</Button>
            <Button onClick={() => send({ op: "instanceTrim", id: client.id }, "Freed up memory")}>Free memory</Button>
            <Button tone="danger" className="ml-auto" onClick={() => send({ op: "instanceClose", id: client.id, force: true }, "Ended the client")}>
              End now
            </Button>
          </footer>
        </>
      )}
    </Dialog>
  );
}
