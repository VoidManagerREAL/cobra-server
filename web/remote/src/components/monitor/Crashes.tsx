import { useMemo } from "react";
import type { RemoteAccount, RemoteCrash } from "../../types";

const SHOWN = 20;

/** Clients that crashed or were disconnected lately, newest first. */
export function Crashes({ crashes, accounts }: { crashes: RemoteCrash[]; accounts: RemoteAccount[] }) {
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  return (
    <section className="glass-card rounded-2xl p-4">
      <h2 className="mb-3 text-sm font-semibold text-white">Crashes and disconnects ({crashes.length})</h2>
      {crashes.length === 0 ? (
        <p className="text-xs text-zinc-500">None so far.</p>
      ) : (
        <ul className="space-y-1.5">
          {crashes.slice(0, SHOWN).map((crash) => {
            const account = byId.get(crash.accountId);
            return (
              <li key={crash.id} className="flex items-center justify-between gap-3 rounded-xl bg-black/30 px-3 py-2 text-xs">
                <span className="min-w-0 truncate">
                  <bdi className="font-medium text-zinc-200">{account?.alias || account?.username || `#${crash.accountId}`}</bdi>
                  <span className="ml-2 text-zinc-400">{crash.reason || crash.kind}</span>
                </span>
                <time className="shrink-0 font-mono text-[11px] text-zinc-500" dateTime={new Date(crash.at).toISOString()}>
                  {new Date(crash.at).toLocaleTimeString()}
                </time>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
