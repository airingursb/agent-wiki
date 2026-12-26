import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type { BridgeMessage, PassedKey, ShellMessage, Slide } from "../protocol.js";
import { passedKey } from "../protocol.js";

/**
 * A slide deck in the shell (§14.3): which slide, presenting, the overview,
 * and keeping the speaker's window on the same slide. The page only reports;
 * messages from it move the UI and nothing else (D11).
 */

/** `#slide-3` → 2. */
export function slideInHash(hash: string): number | null {
  const n = Number(/^#slide-([1-9]\d{0,3})$/.exec(hash)?.[1]);
  return n ? n - 1 : null;
}

/** What a key does while presenting. */
export function moveFor(key: PassedKey, at: number, count: number): number | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
    case "PageDown":
    case "Enter":
    case " ":
      return Math.min(at + 1, count - 1);
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return Math.max(at - 1, 0);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * Keeps the show and the speaker's window on one slide. Same origin only, and
 * only while presenting: two people reading a deck in two tabs aren't tied
 * together. The show leads: a window that opens asks it where it is.
 */
export function useSlideSync(
  input: ShellInput,
  at: number,
  onSlide: (index: number) => void,
  role: "show" | "speaker" | null,
) {
  const channel = useRef<BroadcastChannel | null>(null);
  /** The slide the others are on, as far as this window knows. */
  const known = useRef(at);
  const now = useRef(at);
  now.current = at;
  const tell = useRef(onSlide);
  tell.current = onSlide;
  const name = `awiki-deck-${input.page.id}-${input.version.number}`;
  useEffect(() => {
    if (!role || typeof BroadcastChannel === "undefined") return;
    const c = new BroadcastChannel(name);
    channel.current = c;
    known.current = now.current;
    c.onmessage = (e: MessageEvent) => {
      const d = e.data as { slide?: unknown; hello?: unknown } | null;
      if (d?.hello === true) {
        if (role === "show") c.postMessage({ slide: now.current });
      } else if (typeof d?.slide === "number") {
        known.current = d.slide;
        if (d.slide !== now.current) tell.current(d.slide);
      }
    };
    c.postMessage(role === "show" ? { slide: now.current } : { hello: true });
    return () => {
      channel.current = null;
      c.close();
    };
  }, [name, role]);
  useEffect(() => {
    // Not back to the window it came from.
    if (known.current === at) return;
    known.current = at;
    channel.current?.postMessage({ slide: at });
  }, [at]);
}

type FullscreenElement = HTMLElement & { requestFullscreen?: () => Promise<void> };
type KeyboardLock = {
  keyboard?: { lock?: (keys: string[]) => Promise<void>; unlock?: () => void };
};

export function speakerUrl(input: ShellInput, at: number): string {
  const path = input.local ? location.pathname : `/p/${input.page.id}@${input.version.number}`;
  return `${path}?speaker#slide-${at + 1}`;
}

/** Whether the page can be presented, if it turns out to have slides (§8.5 `present`). */
export function canPresent({ display, version }: ShellInput): boolean {
  if (display.present === "auto") return version.kind === "slides";
  return display.present === "on";
}

export const isPhone = () =>
  typeof matchMedia !== "undefined" && matchMedia("(max-width: 720px)").matches;

/** How long after the speaker's window opens a lost full screen is put down to it. */
const POPUP_MS = 3000;

export function useDeck(input: ShellInput, send: (m: ShellMessage) => void) {
  const possible = canPresent(input);
  const [slides, setSlides] = useState<Slide[]>([]);
  const [at, setAt] = useState(0);
  const [presenting, setPresenting] = useState(false);
  /** Presenting works in the window too, where full screen isn't allowed or was lost. */
  const [full, setFull] = useState(false);
  const [overview, setOverview] = useState(false);
  /** Phones show notes under the slide; elsewhere they are in a window of their own. */
  const [notes, setNotes] = useState(false);
  const [commenting, setCommenting] = useState(false);
  /** Bumped by anything that should bring the bar back. */
  const [stir, setStir] = useState(0);
  const sendRef = useRef(send);
  sendRef.current = send;
  const state = useRef({ at, presenting, overview, commenting, count: 0 });
  state.current = { at, presenting, overview, commenting, count: slides.length };
  const wanted = useRef<number | null>(null);
  /** Browsers leave full screen when the speaker's window opens: the show goes on. */
  const opened = useRef(0);

  const go = useCallback((index: number) => {
    const { count, presenting: p } = state.current;
    if (count === 0) return;
    const i = Math.min(Math.max(index, 0), count - 1);
    setAt(i);
    sendRef.current(p ? { type: "present", index: i } : { type: "slide-to", index: i });
  }, []);

  useSlideSync(input, at, go, possible && presenting ? "show" : null);

  const fullScreen = useCallback(() => {
    const root = document.documentElement as FullscreenElement;
    root
      .requestFullscreen?.()
      .then(() =>
        // Esc then closes the overview or the composer first, where the browser allows it.
        (navigator as unknown as KeyboardLock).keyboard?.lock?.(["Escape"]),
      )
      .catch(() => {}); // not allowed here
  }, []);

  const start = useCallback(() => {
    setPresenting(true);
    setOverview(false);
    setStir((n) => n + 1);
    sendRef.current({ type: "present", index: state.current.at });
    fullScreen();
  }, [fullScreen]);

  const exit = useCallback(() => {
    setPresenting(false);
    setOverview(false);
    setCommenting(false);
    sendRef.current({ type: "present", index: null });
    (navigator as unknown as KeyboardLock).keyboard?.unlock?.();
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, []);

  useEffect(() => {
    // Left full screen by the browser's own way: that ends the show.
    const on = () => {
      setFull(document.fullscreenElement !== null);
      if (document.fullscreenElement || !state.current.presenting) return;
      if (Date.now() - opened.current > POPUP_MS) exit();
    };
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, [exit]);

  const openNotes = useCallback(() => {
    if (isPhone()) return setNotes((n) => !n);
    opened.current = Date.now();
    window.open(
      speakerUrl(input, state.current.at),
      "awiki-speaker",
      "popup,width=1200,height=760",
    );
  }, [input]);

  const canComment = input.viewer.can_comment;
  const onKey = useCallback(
    (key: PassedKey) => {
      const s = state.current;
      setStir((n) => n + 1);
      if (key === "Escape") {
        if (s.commenting) setCommenting(false);
        else if (s.overview) setOverview(false);
        else if (s.presenting) exit();
        return;
      }
      if (!s.presenting || s.commenting) return;
      if (key === "g") return setOverview((o) => !o);
      if (s.overview) return;
      if (key === "s") return openNotes();
      if (key === "c") return canComment ? setCommenting(true) : undefined;
      const to = moveFor(key, s.at, s.count);
      if (to !== null) go(to);
    },
    [exit, go, openNotes, canComment],
  );

  const active = presenting || overview;
  useEffect(() => {
    if (!active) return;
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t?.closest?.("input, textarea, select");
      const key = passedKey(e.key);
      if (!key || e.metaKey || e.ctrlKey || e.altKey || (typing && key !== "Escape")) return;
      // Enter and Space still press the button that has the focus.
      if ((key === "Enter" || key === " ") && t?.closest?.("button, a")) return;
      e.preventDefault();
      onKey(key);
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [active, onKey]);

  useEffect(() => {
    if (!possible) return;
    const on = () => {
      const i = slideInHash(location.hash);
      if (i === null) return;
      if (state.current.count > 0) go(i);
      else wanted.current = i;
    };
    on();
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, [possible, go]);

  const onBridge = useCallback(
    (msg: BridgeMessage) => {
      if (!possible) return;
      if (msg.type === "slides") {
        setSlides(msg.items);
        state.current.count = msg.items.length;
        // A deck that loads (again) starts at the top: back to where the reader was.
        const to = wanted.current ?? (state.current.presenting ? state.current.at : null);
        wanted.current = null;
        if (to !== null) go(to);
      } else if (msg.type === "slide" && !state.current.presenting && wanted.current === null) {
        setAt(msg.index);
      } else if (msg.type === "key" && state.current.presenting) onKey(msg.key);
      else if (msg.type === "activity") setStir((n) => n + 1);
    },
    [possible, go, onKey],
  );

  return useMemo(
    () => ({
      slides,
      at,
      presenting,
      full,
      fullScreen,
      overview,
      setOverview,
      notes,
      commenting,
      setCommenting,
      stir,
      wake: () => setStir((n) => n + 1),
      go,
      start,
      exit,
      openNotes,
      onBridge,
    }),
    [
      slides,
      at,
      presenting,
      full,
      fullScreen,
      overview,
      notes,
      commenting,
      stir,
      go,
      start,
      exit,
      openNotes,
      onBridge,
    ],
  );
}

export type DeckState = ReturnType<typeof useDeck>;
