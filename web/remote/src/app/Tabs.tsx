export type Tab = "clients" | "launch" | "monitor";
export const TABS: { id: Tab; label: string }[] = [
  { id: "clients", label: "Clients" },
  { id: "launch", label: "Launch" },
  { id: "monitor", label: "Monitor" },
];

/** The tabs: along the top on wide screens, along the bottom on phones. */
export function Tabs({ tab, onTab, place }: { tab: Tab; onTab: (tab: Tab) => void; place: "top" | "bottom" }) {
  const top = place === "top";
  return (
    <div role="tablist" aria-label="Sections" className={top ? "flex gap-1 py-1.5" : "fixed inset-x-0 bottom-0 z-30 grid grid-cols-3 border-t border-white/10 bg-zinc-950/95 backdrop-blur-md sm:hidden"}>
      {TABS.map(({ id, label }) => {
        const on = tab === id;
        const look = top ? `rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${on ? "bg-white/10 text-white" : "text-zinc-400 hover:text-zinc-200"}` : `py-3 text-xs font-semibold ${on ? "text-lime-400" : "text-zinc-400"}`;
        return (
          <button key={id} type="button" role="tab" aria-selected={on} onClick={() => onTab(id)} className={look}>
            {label}
          </button>
        );
      })}
    </div>
  );
}
