import { Component, type ReactNode } from "react";

type Props = { where: string; children: ReactNode; fallback: (retry: () => void) => ReactNode };

/** Shows `fallback` instead of `children` if they throw while rendering, with a way to try again. */
export class Boundary extends Component<Props, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch(error: unknown) {
    console.error(`remote: ${this.props.where} crashed`, error);
  }

  render() {
    return this.state.broken ? this.props.fallback(() => this.setState({ broken: false })) : this.props.children;
  }
}

const card = "glass-card max-w-md rounded-2xl p-6 text-center";
const mainButton = "rounded-xl bg-lime-400 px-4 py-2 text-xs font-semibold text-zinc-950";

/** The whole page broke. */
export function PageBoundary({ children }: { children: ReactNode }) {
  return (
    <Boundary
      where="the page"
      fallback={() => (
        <main className="flex min-h-screen items-center justify-center px-4">
          <section className={card}>
            <h1 className="text-base font-semibold text-red-300">The page ran into a problem</h1>
            <p className="mt-1 text-sm text-zinc-400">It can't carry on from here. Your paired PCs are still saved in this browser.</p>
            <button type="button" onClick={() => window.location.reload()} className={`mt-4 ${mainButton}`}>
              Reload
            </button>
          </section>
        </main>
      )}
    >
      {children}
    </Boundary>
  );
}

/** One PC's tabs broke, most likely on data from a newer or older Cobra. */
export function PcBoundary({ pcName, onForget, children }: { pcName: string; onForget: () => void; children: ReactNode }) {
  return (
    <Boundary
      where="a PC's view"
      fallback={(retry) => (
        <section className={`mx-auto ${card}`}>
          <h2 className="text-base font-semibold text-red-300">This PC can't be shown</h2>
          <p className="mt-1 text-sm text-zinc-400">
            <bdi>{pcName}</bdi> sent something this page can't display. Updating Cobra on that PC should fix it, or you can forget the PC here.
          </p>
          <div className="mt-4 flex justify-center gap-2">
            <button type="button" onClick={onForget} className="rounded-xl border border-white/10 px-4 py-2 text-xs text-zinc-300 hover:text-red-300">
              Forget this PC
            </button>
            <button type="button" onClick={retry} className={mainButton}>
              Try again
            </button>
          </div>
        </section>
      )}
    >
      {children}
    </Boundary>
  );
}
