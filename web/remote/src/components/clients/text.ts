import type { RemoteAccount, RemoteInstance } from "../../types";

/** How long a client has run, as "42m" or "3h 5m". */
export function runningFor(startedAt: number, endedAt: number | null): string {
  const minutes = Math.floor(Math.max(0, (endedAt ?? Date.now()) - startedAt) / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** What to show where a client's picture would be, from the PC's capture status. */
export function noPictureText(status: number | undefined, previewsOff: boolean, large = false): string {
  if (previewsOff) return "This PC doesn't share live previews with View-only devices";
  switch (status) {
    case 1:
      return "The window is minimized";
    case 2:
      return "The game window hasn't opened yet";
    case 4:
      return "The PC can't capture this window";
    default:
      return large ? "Loading the live view…" : "Loading picture…";
  }
}

/** The label and colours of a client's state. */
export function stateTag(client: RemoteInstance): { label: string; tint: string } {
  const sky = "bg-sky-400/15 text-sky-300 border-sky-400/30";
  if (client.relaunching) return { label: "Rejoining", tint: "bg-amber-400/15 text-amber-300 border-amber-400/30" };
  switch (client.state) {
    case "inGame":
      return { label: "In game", tint: "bg-emerald-400/15 text-emerald-300 border-emerald-400/30" };
    case "starting":
      return { label: "Starting", tint: sky };
    case "joining":
      return { label: "Joining", tint: sky };
    case "disconnected":
      return { label: "Disconnected", tint: "bg-red-500/20 text-red-300 border-red-400/30" };
    case "exited":
      return { label: "Closed", tint: "bg-zinc-700/40 text-zinc-400 border-white/10" };
  }
}

/** The name an account goes by on the PC. */
export function accountName(account: RemoteAccount | undefined, id: number, short = false): string {
  return account?.alias || account?.displayName || account?.username || (short ? `#${id}` : `Account #${id}`);
}
