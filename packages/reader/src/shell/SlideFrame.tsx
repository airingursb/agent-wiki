import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { acceptMessage, type Slide, shellMessage } from "../protocol.js";
import { SANDBOX } from "./sandbox.js";

/** The screen a small slide is drawn for, before it is scaled down. */
const SCREEN = { width: 1280, height: 720 };

/** One slide, small: the page itself in a frame as contained as the reader's (§8.3). */
export function SlideFrame({
  src,
  index,
  width,
  onSlides,
}: {
  src: string;
  index: number;
  width: number;
  onSlides?: (slides: Slide[]) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const at = useRef(index);
  at.current = index;
  const tell = useRef(onSlides);
  tell.current = onSlides;
  const show = () =>
    frame.current?.contentWindow?.postMessage(
      shellMessage({ type: "present", index: at.current }),
      "*",
    );
  useLayoutEffect(() => {
    const on = (event: MessageEvent) => {
      const msg = acceptMessage(event, frame.current?.contentWindow ?? null);
      if (msg?.type !== "slides") return;
      show();
      setReady(true);
      tell.current?.(msg.items);
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);
  useEffect(show, [index]);
  const scale = width / SCREEN.width;
  return (
    <span
      class={`awiki-slide${ready ? "" : " awiki-skeleton"}`}
      style={{ width: `${width}px`, height: `${Math.round(SCREEN.height * scale)}px` }}
    >
      <iframe
        ref={frame}
        title={`Slide ${index + 1}`}
        src={src}
        sandbox={SANDBOX}
        referrerpolicy="no-referrer"
        tabIndex={-1}
        aria-hidden="true"
        style={{
          width: `${SCREEN.width}px`,
          height: `${SCREEN.height}px`,
          transform: `scale(${scale})`,
        }}
        onLoad={() =>
          frame.current?.contentWindow?.postMessage(shellMessage({ type: "report" }), "*")
        }
      />
    </span>
  );
}
