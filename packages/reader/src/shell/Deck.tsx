import type { Anchor } from "@awiki/core/anchors";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { freshUrl } from "./api.js";
import { Icon } from "./Icon.js";
import { SlideFrame } from "./SlideFrame.js";
import { Composer } from "./Thread.js";
import type { CommentsState } from "./useComments.js";
import type { DeckState } from "./useDeck.js";
import "./deck.css";

/** The presenter bar, the overview and comments while presenting (§14.3). */

const IDLE_MS = 2000;

/** Open threads on slide `at`: on the slide itself, or on something the page found there. */
export function threadsOn(s: CommentsState, at: number): number {
  return (s.threads ?? []).filter((t) => {
    if (t.state !== "open" || (t.deleted && !t.replies.some((r) => !r.deleted))) return false;
    if (t.anchor.type === "slide") return t.anchor.index === at;
    return s.place?.slide.get(t.id) === at;
  }).length;
}

export function slideLink(input: ShellInput, at: number): string {
  return `${location.origin}${input.local ? location.pathname : `/p/${input.page.id}`}#slide-${at + 1}`;
}

export function DeckBar({
  deck,
  s,
  input,
}: {
  deck: DeckState;
  s: CommentsState;
  input: ShellInput;
}) {
  const { at, slides, presenting } = deck;
  const [copied, setCopied] = useState(false);
  const [idle, setIdle] = useState(false);
  const [held, setHeld] = useState(false);
  // While presenting, the bar gets out of the way until something moves (`stir`).
  useEffect(() => {
    setIdle(false);
    if (!presenting || held) return;
    const t = setTimeout(() => setIdle(true), IDLE_MS);
    return () => clearTimeout(t);
  }, [presenting, held, deck.stir]);
  useEffect(() => {
    if (!presenting) return;
    const on = () => deck.wake();
    addEventListener("pointermove", on);
    addEventListener("pointerdown", on);
    return () => {
      removeEventListener("pointermove", on);
      removeEventListener("pointerdown", on);
    };
  }, [presenting, deck.wake]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(slideLink(input, at));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard access: the address bar still works.
      location.hash = `slide-${at + 1}`;
    }
  };
  const count = s.enabled ? threadsOn(s, at) : 0;
  const hidden = presenting && idle && !deck.commenting;
  return (
    <div
      class={`awiki-deck${presenting ? " on-stage" : ""}${hidden ? " idle" : ""}`}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocusIn={() => setHeld(true)}
      onFocusOut={() => setHeld(false)}
    >
      <button
        type="button"
        aria-label="Previous slide"
        disabled={at === 0}
        onClick={() => deck.go(at - 1)}
      >
        <Icon name="back" />
      </button>
      <span class="n" aria-live="polite">
        {at + 1} / {slides.length}
      </span>
      <button
        type="button"
        aria-label="Next slide"
        disabled={at === slides.length - 1}
        onClick={() => deck.go(at + 1)}
      >
        <Icon name="next" />
      </button>
      <span class="sep" />
      <button
        type="button"
        aria-label="Overview"
        title={presenting ? "Overview (G)" : undefined}
        onClick={() => deck.setOverview(true)}
      >
        <Icon name="grid" />
        {!presenting && <span class="word">Overview</span>}
      </button>
      {presenting && (
        <button
          type="button"
          aria-label="Speaker notes"
          aria-pressed={deck.notes}
          title="Speaker notes (S)"
          onClick={deck.openNotes}
        >
          <Icon name="notes" />
          <span class="word">Notes</span>
        </button>
      )}
      {presenting && s.enabled && (input.viewer.can_comment || count > 0) && (
        <button
          type="button"
          class="talk"
          aria-label={
            input.viewer.can_comment ? "Comment on this slide" : `${count} comments on this slide`
          }
          aria-pressed={deck.commenting}
          title="Comment on this slide (C)"
          disabled={!input.viewer.can_comment}
          onClick={() => deck.setCommenting(!deck.commenting)}
        >
          <Icon name="comment" />
          {count > 0 && <span>{count}</span>}
        </button>
      )}
      <button
        type="button"
        class="copy"
        aria-label="Copy link to this slide"
        onClick={() => void copy()}
      >
        <Icon name="link" />
        {!presenting && <span class="word">{copied ? "Copied" : "Copy link"}</span>}
      </button>
      {presenting ? (
        <>
          <span class="sep" />
          {!deck.full && document.fullscreenEnabled && (
            <button type="button" aria-label="Full screen" onClick={deck.fullScreen}>
              <Icon name="screen" />
              <span class="word">Full screen</span>
            </button>
          )}
          <button type="button" onClick={deck.exit}>
            Exit <kbd>Esc</kbd>
          </button>
        </>
      ) : (
        <button type="button" class="primary" onClick={deck.start}>
          <Icon name="screen" />
          Present
        </button>
      )}
    </div>
  );
}

/** A comment written while presenting: only the number of others shows, never their words. */
export function SlideComment({
  deck,
  s,
  about,
}: {
  deck: DeckState;
  s: CommentsState;
  /** Something selected on the slide. */
  about: Anchor | null;
}) {
  const { at } = deck;
  // The slide it was started on, even if the show goes on.
  const on = useRef(at).current;
  const count = threadsOn(s, on);
  const inner = about && about.type !== "page" && about.type !== "slide" ? about : null;
  return (
    <div class="awiki-deck-comment" role="dialog" aria-label={`Comment on slide ${on + 1}`}>
      <p class="awiki-part">
        <Icon name="screen" size={14} />
        <span>
          On <b>slide {on + 1}</b>
        </span>
        <span class="more">{count > 0 && `${count} on this slide`}</span>
      </p>
      {inner?.type === "text" && <blockquote class="awiki-quote">{inner.quote.exact}</blockquote>}
      <Composer
        placeholder="Comment on this slide"
        autoFocus
        cancel={() => deck.setCommenting(false)}
        submit={async (body) => {
          const err = await s.actions.post(body, {
            type: "slide",
            index: on,
            ...(inner ? { anchor: inner } : {}),
          });
          if (!err) deck.setCommenting(false);
          return err;
        }}
      />
    </div>
  );
}

/** Notes under the slide, on phones held upright. */
export function PhoneNotes({ deck }: { deck: DeckState }) {
  return (
    <div class="awiki-deck-notes">
      <span class="label">Notes</span>
      <Notes text={deck.slides[deck.at]?.notes ?? ""} />
    </div>
  );
}

export function Notes({ text }: { text: string }) {
  if (!text) return <p class="none">No notes for this slide.</p>;
  return (
    <>
      {text.split("\n").map((line, i) => (
        <p key={i}>{line}</p>
      ))}
    </>
  );
}

const THUMB = 260;

export function Overview({
  deck,
  s,
  input,
}: {
  deck: DeckState;
  s: CommentsState;
  input: ShellInput;
}) {
  const src = useFreshUrl(input);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(THUMB);
  useEffect(() => {
    const measure = () => {
      const first = box.current?.querySelector<HTMLElement>(".thumb");
      if (first?.clientWidth) setWidth(first.clientWidth);
    };
    measure();
    box.current?.querySelector<HTMLElement>("[aria-current=true]")?.focus();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, []);
  return (
    <div class="awiki-overview" role="dialog" aria-label="All slides" ref={box}>
      <div class="head">
        <strong>{deck.slides.length} slides</strong>
        <button type="button" class="awiki-c-btn" onClick={() => deck.setOverview(false)}>
          Back to slide {deck.at + 1} <kbd>Esc</kbd>
        </button>
      </div>
      <div class="grid">
        {deck.slides.map((slide, i) => {
          const count = s.enabled ? threadsOn(s, i) : 0;
          return (
            <button
              type="button"
              key={i}
              class="thumb"
              aria-current={i === deck.at}
              onClick={() => {
                deck.go(i);
                deck.setOverview(false);
              }}
            >
              <Lazy width={width}>{src && <SlideFrame src={src} index={i} width={width} />}</Lazy>
              <span class="line">
                <b>{i + 1}</b>
                <span class="name">{slide.title}</span>
                {count > 0 && (
                  <span class="count" title={`${count} comments`}>
                    <Icon name="comment" size={13} />
                    {count}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Each small slide is the whole page again, so only those in view are loaded. */
function Lazy({ width, children }: { width: number; children: preact.ComponentChildren }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !ref.current) return;
    const o = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setSeen(true), {
      rootMargin: "200px",
    });
    o.observe(ref.current);
    return () => o.disconnect();
  }, [seen]);
  return (
    <span ref={ref} class="lazy" style={{ height: `${Math.round((width * 9) / 16)}px` }}>
      {seen ? children : null}
    </span>
  );
}

/** The address of this version with a pass that has just been made: they last ten minutes. */
export function useFreshUrl(input: ShellInput): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const { id } = input.page;
  const version = input.version.id;
  const old = input.content_url;
  useEffect(() => {
    let on = true;
    freshUrl(id, version).then(
      (u) => on && setUrl(u),
      () => on && setUrl(old),
    );
    return () => {
      on = false;
    };
  }, [id, version, old]);
  return url;
}
