import type { RemoteBulk } from "../../types";
import { Button } from "../../ui/Button";

/** A batch launch under way: how far it got, and a way to stop it. */
export function BatchBanner({ batch, onCancel }: { batch: RemoteBulk; onCancel?: () => void }) {
  const finished = batch.items.filter((item) => item.stage.kind === "inGame" || item.stage.kind === "done").length;
  const failed = batch.items.filter((item) => item.stage.kind === "failed").length;
  return (
    <section className="glass-card flex items-center justify-between gap-3 rounded-2xl border-lime-400/30 p-4">
      <div>
        <h2 className="text-sm font-semibold text-white">Launching a batch</h2>
        <p className="text-xs text-zinc-400">
          {finished} of {batch.items.length} in{failed > 0 ? `, ${failed} failed` : ""}
        </p>
      </div>
      {onCancel && (
        <Button tone="danger" size="md" onClick={onCancel}>
          Stop the batch
        </Button>
      )}
    </section>
  );
}
