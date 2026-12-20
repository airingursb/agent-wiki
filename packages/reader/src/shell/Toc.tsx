import { useEffect, useRef, useState } from "preact/hooks";
import {
  railIndexAt,
  TOC_CLOSE_DELAY_MS,
  TOC_OPEN_DELAY_MS,
  TOC_PIN_MIN_WIDTH,
  TOC_PINNED_KEY,
  type TocItem,
  tickWidth,
} from "../display.js";

/**
 * The table of contents (design §8.2): a rail of ticks at the left edge that
 * opens into a list on hover or focus, can be scrubbed by dragging along it,
 * and can be pinned open as a column. Heading text comes from the page and is
 * rendered as text only.
 */
export interface TocProps {
  items: TocItem[];
  active: string | null;
  /** Scroll the page to a heading. */
  go: (id: string) => void;
  /** Scroll the page by a number of CSS pixels (wheel over the rail). */
  scrollBy: (dy: number) => void;
  /** Reports whether the TOC takes a column (pinned) or just the rail. */
  onPinnedChange?: (pinned: boolean) => void;
}

function readPinned(): boolean {
  try {
    return globalThis.localStorage?.getItem(TOC_PINNED_KEY) === "1";
  } catch {
    return false; // storage blocked: just don't remember
  }
}

function writePinned(pinned: boolean): void {
  try {
    if (pinned) globalThis.localStorage?.setItem(TOC_PINNED_KEY, "1");
    else globalThis.localStorage?.removeItem(TOC_PINNED_KEY);
  } catch {
    // storage blocked: the choice lasts for this page view only
  }
}

function useNarrow(): boolean {
  const query = `(max-width: ${TOC_PIN_MIN_WIDTH}px)`;
  const mql = typeof matchMedia === "function" ? matchMedia(query) : null;
  const [narrow, setNarrow] = useState(mql?.matches ?? false);
  useEffect(() => {
    if (!mql) return;
    const on = () => setNarrow(mql.matches);
    mql.addEventListener?.("change", on);
    return () => mql.removeEventListener?.("change", on);
  }, [mql]);
  return narrow;
}

function PinIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M9 4h6l-1 6 3 3H7l3-3-1-6z" />
      <path d="M12 13v7" fill="none" />
    </svg>
  );
}

export function Toc({ items, active, go, scrollBy, onPinnedChange }: TocProps) {
  const narrow = useNarrow();
  const [pinnedPref, setPinnedPref] = useState(readPinned);
  const pinned = pinnedPref && !narrow;
  const [open, setOpen] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const nav = useRef<HTMLElement>(null);

  useEffect(() => onPinnedChange?.(pinned), [pinned, onPinnedChange]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const later = (value: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(value), ms);
  };
  const togglePin = () => {
    const next = !pinned;
    writePinned(next);
    setPinnedPref(next);
    setOpen(false);
  };

  const scrubTo = (rail: HTMLElement, clientY: number) => {
    const r = rail.getBoundingClientRect();
    const i = railIndexAt(clientY - r.top, r.height, items.length);
    const item = items[i];
    if (item && item.id !== active) go(item.id);
  };

  const expanded = pinned || open;
  const state = pinned ? "pinned" : open ? "open" : "collapsed";

  return (
    <nav
      ref={nav}
      class={`awiki-toc toc-${state}`}
      aria-label="Contents"
      onMouseEnter={() => !pinned && later(true, TOC_OPEN_DELAY_MS)}
      onMouseLeave={() => !pinned && !scrubbing && later(false, TOC_CLOSE_DELAY_MS)}
      onFocusIn={() => !pinned && later(true, 0)}
      onFocusOut={(e: FocusEvent) => {
        if (pinned) return;
        const next = e.relatedTarget as Node | null;
        if (next && nav.current?.contains(next)) return;
        // Focus moving away (e.g. a press on the rail blurs the last clicked entry)
        // doesn't close the list while the pointer is still over it.
        if (scrubbing || nav.current?.matches(":hover")) return;
        later(false, TOC_CLOSE_DELAY_MS);
      }}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === "Escape" && open) {
          setOpen(false);
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }}
    >
      {!pinned && (
        <div class="awiki-toc-rail">
          <button
            type="button"
            class="awiki-toc-toggle"
            aria-expanded={expanded}
            aria-label="Contents"
            onClick={() => setOpen(!open)}
          />
          <ol
            class="awiki-toc-ticks"
            aria-hidden="true"
            onPointerDown={(e: PointerEvent) => {
              const rail = e.currentTarget as HTMLElement;
              rail.setPointerCapture?.(e.pointerId);
              setScrubbing(true);
              setOpen(true);
              scrubTo(rail, e.clientY);
            }}
            onPointerMove={(e: PointerEvent) => {
              if (scrubbing) scrubTo(e.currentTarget as HTMLElement, e.clientY);
            }}
            onPointerUp={() => {
              setScrubbing(false);
              // A drag that ended outside the TOC closes it like a mouse-leave.
              if (!nav.current?.matches(":hover")) later(false, TOC_CLOSE_DELAY_MS);
            }}
            onPointerCancel={() => setScrubbing(false)}
            onWheel={(e: WheelEvent) => {
              e.preventDefault();
              scrollBy(e.deltaY);
            }}
          >
            {items.map((item) => (
              <li key={item.id} class={item.id === active ? "active" : undefined}>
                <span
                  class="awiki-toc-tick"
                  style={{ width: `${tickWidth(item.depth, item.id === active)}px` }}
                />
              </li>
            ))}
          </ol>
        </div>
      )}
      <div class="awiki-toc-panel" hidden={!expanded}>
        <div class="awiki-toc-head">
          <span>Contents</span>
          {!narrow && (
            <button
              type="button"
              class="awiki-toc-pin"
              aria-pressed={pinned}
              aria-label={pinned ? "Unpin contents" : "Pin contents"}
              title={pinned ? "Unpin" : "Pin"}
              onClick={togglePin}
            >
              <PinIcon filled={pinned} />
            </button>
          )}
        </div>
        <ol>
          {items.map((item) => (
            <li key={item.id} class={`depth-${item.depth}${item.id === active ? " active" : ""}`}>
              <button
                type="button"
                aria-current={item.id === active ? "location" : undefined}
                onClick={() => go(item.id)}
              >
                {item.text}
              </button>
            </li>
          ))}
        </ol>
      </div>
    </nav>
  );
}
