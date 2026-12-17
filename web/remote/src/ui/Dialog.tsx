import { useEffect, type ReactNode } from "react";

/** A dialog over the page, closed by Escape or a tap outside it. */
export function Dialog({ onClose, wide = false, label, children }: { onClose: () => void; wide?: boolean; label: string; children: ReactNode }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const placement = wide ? "items-start overflow-y-auto p-2 sm:items-center sm:p-4" : "items-center p-4";
  return (
    <div className={`fixed inset-0 z-50 flex justify-center bg-black/80 backdrop-blur-sm ${placement}`} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={label} className={`glass-card w-full overflow-hidden rounded-2xl ${wide ? "max-w-3xl" : "max-w-sm"}`} onClick={(event) => event.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}
