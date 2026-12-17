import { useMemo, useState } from "react";
import type { RemoteAccount, RemoteGroup } from "../../types";

const chip = (active: boolean) => `rounded-full px-3 py-1 text-xs ${active ? "bg-lime-400 font-semibold text-zinc-950" : "bg-white/5 text-zinc-300"}`;

/** Picks accounts to launch, narrowed by group and a search. */
export function AccountPicker({ accounts, groups, picked, onPick }: { accounts: RemoteAccount[]; groups: RemoteGroup[]; picked: Set<number>; onPick: (picked: Set<number>) => void }) {
  const [group, setGroup] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return accounts.filter((account) => {
      if (group !== null && !account.groupIds.includes(group)) return false;
      return !needle || [account.username, account.displayName, account.alias].some((name) => name.toLowerCase().includes(needle));
    });
  }, [accounts, group, search]);

  const flip = (id: number) => {
    const next = new Set(picked);
    if (!next.delete(id)) next.add(id);
    onPick(next);
  };
  // Alts only: the main account and accounts that need signing in again are left out.
  const pickAlts = () => onPick(new Set(shown.filter((a) => !a.main && a.status !== "invalid").map((a) => a.id)));

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Groups">
          <button type="button" aria-pressed={group === null} onClick={() => setGroup(null)} className={chip(group === null)}>
            Everyone ({accounts.length})
          </button>
          {groups.map((g) => (
            <button key={g.id} type="button" aria-pressed={group === g.id} onClick={() => setGroup(g.id)} className={chip(group === g.id)}>
              <bdi>{g.name}</bdi>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <button type="button" onClick={pickAlts} className="text-xs text-lime-300 hover:underline">
            Pick the alts
          </button>
          <button type="button" onClick={() => onPick(new Set())} className="text-xs text-zinc-400 hover:underline">
            Pick none
          </button>
        </div>
      </div>

      <input
        type="search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search accounts"
        aria-label="Search accounts"
        className="w-full rounded-xl border border-white/10 bg-black/40 px-3.5 py-2 text-sm text-white placeholder:text-zinc-500"
      />

      <ul className="grid max-h-[380px] grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
        {shown.map((account) => {
          const on = picked.has(account.id);
          return (
            <li key={account.id}>
              <button
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() => flip(account.id)}
                className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left transition ${on ? "border-lime-400/50 bg-lime-400/10" : "border-white/5 bg-black/25 hover:bg-white/5"}`}
              >
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5">
                    {account.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: account.color }} />}
                    <bdi className="truncate text-sm font-medium text-white">{account.alias || account.displayName || account.username}</bdi>
                    {account.main && <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-300">Main</span>}
                  </span>
                  <span className="block truncate text-xs text-zinc-500">@{account.username}</span>
                </span>
                <span className={`h-4 w-4 shrink-0 rounded border ${on ? "border-lime-400 bg-lime-400" : "border-zinc-600"}`} />
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
