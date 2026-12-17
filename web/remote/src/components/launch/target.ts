import { useRef, useState } from "react";
import type { RemoteManager } from "../../transport";
import type { LaunchTarget, ParsedInput } from "../../types";
import { parseTargetParse } from "../../validate";

/** A launch target in words. */
export function targetText(target: LaunchTarget): string {
  switch (target.kind) {
    case "place":
      return target.launchData ? `Place ${target.placeId}, with launch data` : `Place ${target.placeId}`;
    case "server":
      return `Server ${target.jobId} of place ${target.placeId}`;
    case "privateLink":
      return `A private server link for place ${target.placeId}`;
    case "privateAccess":
      return `A private server of place ${target.placeId}`;
    case "shareLink":
      return `Share link ${target.code} (${target.linkType})`;
    case "shareLinkV2":
      return `Share link ${target.code}`;
    case "universe":
      return `Experience ${target.universeId}`;
    case "followUser":
      return `Wherever user ${target.userId} is`;
  }
}

/** What the PC makes of a pasted link, as the text changes. Only the answer for the latest text counts. */
export function useTargetParse(manager: RemoteManager, pcId: string) {
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<ParsedInput | null>(null);
  const latest = useRef(0);
  const change = async (value: string) => {
    const ask = ++latest.current;
    setText(value);
    setParsed(null);
    if (!value.trim()) return;
    const answer = await manager.rpc(pcId, { op: "targetParse", input: value }).then(parseTargetParse, () => null);
    if (ask === latest.current) setParsed(answer);
  };
  return { text, parsed, change };
}
