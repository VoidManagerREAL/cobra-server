import { useEffect, useRef, type CanvasHTMLAttributes } from "react";
import type { RemoteManager } from "../transport";

/** Counts calls and reports the rate about once a second. */
function rateMeter(report: (perSecond: number) => void) {
  let count = 0;
  let since = performance.now();
  return () => {
    count += 1;
    const now = performance.now();
    if (now - since < 1000) return;
    report(Math.round((count * 1000) / (now - since)));
    count = 0;
    since = now;
  };
}

type Props = { manager: RemoteManager; pcId: string; instanceId: string; onFps?: (fps: number) => void } & CanvasHTMLAttributes<HTMLCanvasElement>;

/** A client's live picture. Frames are drawn onto the canvas as they come, without a React render for each. */
export function LivePreview({ manager, pcId, instanceId, onFps, ...canvasProps }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const fps = useRef(onFps);
  fps.current = onFps;

  useEffect(() => {
    const drawn = rateMeter((rate) => fps.current?.(rate));
    return manager.watchPreview(pcId, instanceId, async (jpeg) => {
      const image = await createImageBitmap(jpeg);
      try {
        const target = canvas.current;
        if (target) {
          if (target.width !== image.width) target.width = image.width;
          if (target.height !== image.height) target.height = image.height;
          target.getContext("2d")?.drawImage(image, 0, 0);
        }
      } finally {
        image.close();
      }
      drawn();
    });
  }, [manager, pcId, instanceId]);

  return <canvas ref={canvas} width={640} height={360} role="img" {...canvasProps} />;
}
