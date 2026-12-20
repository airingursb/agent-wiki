import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { activeHeading, showToc, tocItems } from "../display.js";
import type { ShellInput } from "../input.js";
import { acceptMessage, type Heading, shellMessage } from "../protocol.js";
import { Share } from "./Share.js";
import { Toc } from "./Toc.js";

/**
 * The iframe sandbox (design §8.3). Never add `allow-same-origin`: without it
 * the page runs with an opaque origin and can't read any storage or cookies,
 * even if the content origin were misconfigured.
 */
export const SANDBOX =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * The reader shell. Every string from `input` and from the bridge is written
 * by someone else and is rendered as text (JSX children), never as HTML.
 * Messages from the page only move the UI; nothing here writes to the server
 * because of one (D11).
 */
export function App({ input }: { input: ShellInput }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [scrollY, setScrollY] = useState(0);
  const [tocPinned, setTocPinned] = useState(false);

  // Layout effect: listen before the browser paints and the frame can load.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = acceptMessage(event, frame.current?.contentWindow ?? null);
      if (!msg) return;
      if (msg.type === "headings") setHeadings(msg.items);
      else if (msg.type === "scroll") setScrollY(msg.y);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const { page, version, display } = input;
  const items = useMemo(() => tocItems(headings), [headings]);
  const active = activeHeading(headings, scrollY);
  const tocVisible = showToc(display, items.length);

  // The page's origin is opaque (no allow-same-origin), so "*" is the only
  // target origin that reaches it. Messages carry only a heading id or a request.
  const send = (msg: Parameters<typeof shellMessage>[0]) =>
    frame.current?.contentWindow?.postMessage(shellMessage(msg), "*");
  const scrollTo = (id: string) => send({ type: "scroll-to", id });
  const scrollBy = (dy: number) => send({ type: "scroll-by", dy });
  const onPinnedChange = useCallback((p: boolean) => setTocPinned(p), []);

  return (
    <div
      class={`awiki-shell header-${display.header}${tocVisible ? ` with-toc${tocPinned ? " toc-pinned" : ""}` : ""}`}
    >
      {display.header !== "none" && (
        <header class="awiki-topbar">
          <a class="awiki-home-link" href="/" title="All pages">
            <span class="awiki-sr">All pages</span>
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M4 4h10l6 6v10H4zM14 4v6h6M8 14h8M8 17h5" />
            </svg>
          </a>
          <h1 class="awiki-title" title={page.address ?? undefined}>
            {page.title}
          </h1>
          <span class="awiki-version">v{version.number}</span>
          {display.meta === "on" && (
            <span class="awiki-meta">
              <span class="awiki-author" title={`@${version.author.handle}`}>
                {version.author.display_name}
              </span>
              {" · "}
              <time dateTime={new Date(version.created_at).toISOString()}>
                {formatDate(version.created_at)}
              </time>
            </span>
          )}
          <Share pageId={page.id} visibility={page.visibility} share={input.share} />
        </header>
      )}
      {tocVisible && (
        <Toc
          items={items}
          active={active}
          go={scrollTo}
          scrollBy={scrollBy}
          onPinnedChange={onPinnedChange}
        />
      )}
      <main class="awiki-frame">
        <iframe
          ref={frame}
          title={page.title}
          src={input.content_url}
          sandbox={SANDBOX}
          referrerpolicy="no-referrer"
          // Ask again once loaded, in case the first report raced our listener.
          onLoad={() => send({ type: "report" })}
        />
      </main>
    </div>
  );
}
