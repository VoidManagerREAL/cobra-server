import type { ButtonHTMLAttributes } from "react";

/** The page's buttons: `quiet` for everyday actions, `main` for the one to press, `danger` for closing and stopping. */
export type Tone = "quiet" | "main" | "danger" | "on";

const TONES: Record<Tone, string> = {
  quiet: "border border-white/10 bg-white/5 text-zinc-200 hover:bg-white/10",
  main: "bg-lime-400 font-semibold text-zinc-950 hover:bg-lime-300",
  danger: "border border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20",
  on: "border border-lime-400/30 bg-lime-400/10 text-lime-300",
};

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone; size?: "sm" | "md" };

export function Button({ tone = "quiet", size = "sm", className = "", type = "button", ...rest }: Props) {
  const padding = size === "sm" ? "rounded-lg px-2.5 py-1.5 text-xs" : "rounded-xl px-4 py-2 text-xs";
  return <button type={type} className={`${padding} ${TONES[tone]} transition disabled:opacity-50 ${className}`} {...rest} />;
}
