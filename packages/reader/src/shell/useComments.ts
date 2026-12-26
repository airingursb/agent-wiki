import type { Anchor, ReactionName, TextAnchor } from "@awiki/core/anchors";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import type {
  BridgeMessage,
  HighlightItem,
  PickedPart,
  ShellMessage,
  ViewRect,
} from "../protocol.js";
import { ApiError } from "./api.js";
import {
  type Comment,
  deleteComment,
  editComment,
  handOff,
  listThreads,
  postComment,
  react,
  setThreadState,
  type Thread,
} from "./comments-api.js";
import { isPhone } from "./useDeck.js";

/** A selection in the page, kept with the page's scroll position when it was made. */
export interface PageSelection {
  anchor: TextAnchor;
  rect: ViewRect;
  scrollY: number;
}

/** A new thread being written: on something in the page, or on the whole page. */
export interface Draft {
  anchor: Anchor | null;
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "unauthenticated") return "Sign in to comment.";
    if (err.code === "rate_limited") return "That's a lot of comments at once. Wait a minute.";
    return err.message;
  }
  return "Something went wrong. Try again.";
}

const located = (a: Anchor) => a.type !== "page";

/** Where each thread sits in the page, once the bridge has looked. */
export interface Placement {
  top: Map<string, number>;
  missing: Set<string>;
  /** The slide each one is on, in a deck. */
  slide: Map<string, number>;
}

/**
 * Comment state for the shell. Page messages only move the UI (selection,
 * positions, which thread is clicked); every write starts from a click in the
 * shell (D11).
 */
export function useComments(input: ShellInput, send: (m: ShellMessage) => void) {
  const enabled = input.display.comments !== "off";
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [place, setPlace] = useState<Placement | null>(null);
  const [active, setActiveState] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<PageSelection | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [scrollY, setScrollY] = useState(0);
  const [picking, setPicking] = useState(false);
  const [part, setPart] = useState<PickedPart | null>(null);
  const pickingRef = useRef(false);
  pickingRef.current = picking;
  const scrollRef = useRef(0);
  const sendRef = useRef(send);
  sendRef.current = send;

  const reload = useCallback(async () => {
    try {
      setThreads(await listThreads(input.page.id));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, [input.page.id]);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);

  const highlights = useMemo<HighlightItem[]>(
    () =>
      (threads ?? [])
        .filter((t) => !t.deleted || t.replies.some((r) => !r.deleted))
        .filter((t) => located(t.anchor))
        .map((t) => ({ id: t.id, anchor: t.anchor, resolved: t.state === "resolved" })),
    [threads],
  );
  const highlightsRef = useRef(highlights);
  highlightsRef.current = highlights;
  const pushHighlights = useCallback(() => {
    if (enabled) sendRef.current({ type: "highlight", items: highlightsRef.current });
  }, [enabled]);
  useEffect(pushHighlights, [highlights]);

  const activeRef = useRef<string | null>(null);
  activeRef.current = active;
  /** Selects a thread and scrolls the page to it (once, not on every click inside it). */
  const setActive = useCallback((id: string | null) => {
    if (activeRef.current === id) return;
    activeRef.current = id;
    setActiveState(id);
    sendRef.current({ type: "focus", id });
  }, []);

  /** `/p/pg_…#cm_…`, from a notification: shows that thread once the page has placed it. */
  const target = useRef<string | null>(null);
  /**
   * The threads the page has looked for. Not `highlightsRef`: right after the
   * threads load, the page may still be answering an earlier, empty list, and
   * a focus sent then is lost.
   */
  const lookedFor = useRef<ReadonlySet<string>>(new Set());
  const showTarget = useCallback(() => {
    const id = target.current;
    if (id === null || !lookedFor.current.has(id)) return;
    sendRef.current({ type: "focus", id });
    target.current = null;
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const onHash = () => {
      const id = /^#(cm_[0-9a-z]{12})$/.exec(location.hash)?.[1];
      if (!id) return;
      target.current = id;
      setOpen(true);
      setActiveState(id);
      showTarget();
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [enabled, showTarget]);

  const startPick = useCallback(() => {
    setPicking(true);
    setPart(null);
    setSelection(null);
    // The panel would cover the page.
    if (isPhone()) setOpen(false);
    sendRef.current({ type: "pick", on: true });
  }, []);
  const stopPick = useCallback(() => {
    setPicking(false);
    setPart(null);
    sendRef.current({ type: "pick", on: false });
  }, []);
  const pickStep = useCallback(
    (to: "wider" | "narrower") => sendRef.current({ type: "pick-step", to }),
    [],
  );
  /** Phones: the part is chosen first, then written about. */
  const commentOnPart = () => {
    if (part) setDraft({ anchor: part.anchor });
    setOpen(true);
    stopPick();
  };
  useEffect(() => {
    if (!picking) return;
    const on = (e: KeyboardEvent) => {
      if (e.key === "Escape") stopPick();
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [picking, stopPick]);

  /** Messages from the page: none of them writes anything. */
  const onBridge = useCallback(
    (msg: BridgeMessage) => {
      if (!enabled) return;
      if (msg.type === "ready") {
        lookedFor.current = new Set(); // a new document knows no threads yet
        pushHighlights();
        if (pickingRef.current) sendRef.current({ type: "pick", on: true });
      } else if (msg.type === "scroll") {
        scrollRef.current = msg.y;
        setScrollY(msg.y);
      } else if (msg.type === "selection") {
        setSelection(
          msg.anchor && msg.rect
            ? { anchor: msg.anchor, rect: msg.rect, scrollY: scrollRef.current }
            : null,
        );
      } else if (msg.type === "anchors") {
        setPlace({
          top: new Map(msg.found.map((f) => [f.id, f.top])),
          missing: new Set(msg.missing),
          slide: new Map(
            msg.found.flatMap((f) => (f.slide === undefined ? [] : [[f.id, f.slide]])),
          ),
        });
        lookedFor.current = new Set([...msg.found.map((f) => f.id), ...msg.missing]);
        showTarget();
      } else if (msg.type === "thread-click") {
        setOpen(true);
        setActive(msg.id);
      } else if (msg.type === "picked" && pickingRef.current) {
        setPart(msg.part);
        if (msg.part && !isPhone()) {
          setDraft({ anchor: msg.part.anchor });
          setOpen(true);
        }
      } else if (msg.type === "key" && msg.key === "Escape" && pickingRef.current) stopPick();
    },
    [enabled, pushHighlights, setActive, showTarget, stopPick],
  );

  const startDraft = useCallback((anchor: Anchor | null) => {
    setDraft({ anchor });
    setOpen(true);
    setSelection(null);
  }, []);

  const cancelDraft = useCallback(() => {
    setDraft(null);
    sendRef.current({ type: "clear-selection" });
    if (pickingRef.current) stopPick();
  }, [stopPick]);

  /** Runs a write, then reloads the threads; returns an error message or null. */
  const write = useCallback(
    async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
      } catch (err) {
        return errorText(err);
      }
      await reload();
      return null;
    },
    [reload],
  );

  const pageId = input.page.id;
  const versionNumber = String(input.version.number);
  const actions = useMemo(
    () => ({
      post: (body: string, anchor: Anchor | null) =>
        write(async () => {
          const made = await postComment(pageId, {
            body,
            version: versionNumber,
            ...(anchor ? { anchor } : {}),
          });
          setDraft(null);
          sendRef.current({ type: "clear-selection" });
          if (pickingRef.current) stopPick();
          setActiveState(made.id);
        }),
      reply: (threadId: string, body: string) =>
        write(() => postComment(pageId, { body, parent_id: threadId })),
      edit: (id: string, body: string) => write(() => editComment(id, body)),
      remove: (id: string) => write(() => deleteComment(id)),
      resolve: (id: string, note?: string) => write(() => setThreadState(id, true, note)),
      reopen: (id: string) => write(() => setThreadState(id, false)),
      handOff: (id: string) => write(() => handOff(id)),
      react: (c: Comment, name: ReactionName) =>
        write(() => react(c.id, name, !c.reactions.some((r) => r.name === name && r.mine))),
    }),
    [write, pageId, versionNumber, stopPick],
  );

  return {
    enabled,
    threads,
    loadError,
    place,
    active,
    setActive,
    open,
    setOpen,
    selection,
    scrollY,
    draft,
    startDraft,
    cancelDraft,
    picking,
    part,
    startPick,
    stopPick,
    pickStep,
    commentOnPart,
    onBridge,
    pushHighlights,
    actions,
    /** Fetch the threads again (live updates, §8.8). */
    refresh: reload,
  };
}

export type CommentsState = ReturnType<typeof useComments>;
