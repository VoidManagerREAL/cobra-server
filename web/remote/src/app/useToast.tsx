import { useCallback, useState } from "react";

const SHOWN_MS = 3_500;
export type ToastState = { text: string; error: boolean } | null;

/** One toast at a time, cleared after a few seconds unless another replaced it. */
export function useToast(): [ToastState, (text: string, error?: boolean) => void] {
  const [toast, setToast] = useState<ToastState>(null);
  const show = useCallback((text: string, error = false) => {
    const shown = { text, error };
    setToast(shown);
    window.setTimeout(() => setToast((now) => (now === shown ? null : now)), SHOWN_MS);
  }, []);
  return [toast, show];
}

export function Toast({ toast }: { toast: ToastState }) {
  if (!toast) return null;
  const tint = toast.error ? "border-red-500/40 bg-red-950/95 text-red-200" : "border-lime-400/30 bg-zinc-900/95 text-zinc-100";
  return (
    <div role={toast.error ? "alert" : "status"} className={`fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-xl border px-4 py-2.5 text-xs font-medium shadow-xl sm:bottom-6 ${tint}`}>
      {toast.text}
    </div>
  );
}
