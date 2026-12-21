import { useEffect, useRef } from "preact/hooks";

/**
 * Live updates for the shell (§8.8): one `EventSource` on the page's event
 * stream (§15.2). Events carry ids only (D37); the shell fetches what it shows
 * with the viewer's own access. Nothing here is driven by the page in the
 * iframe (D11): the stream comes from our server.
 */
export interface LiveHandlers {
  /** A new version became live. */
  published: (version: { id: string; number: number }) => void;
  /** Something about the threads changed: comments, resolves, reactions, handoffs. */
  threads: () => void;
  /** The page was deleted, or the viewer lost access; the stream has ended. */
  closed: (reason: string) => void;
}

const THREAD_EVENTS = /^(comment|thread|reaction|handoff)\./;
/** Several thread events in a burst (a reply that also resolves) cause one refresh. */
const THREADS_DEBOUNCE_MS = 250;

export function useLive(pageId: string, handlers: LiveHandlers): void {
  const h = useRef(handlers);
  h.current = handlers;

  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const source = new EventSource(`/api/v1/pages/${encodeURIComponent(pageId)}/events`);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const parse = (e: MessageEvent): Record<string, unknown> | null => {
      try {
        const v = JSON.parse(String(e.data)) as unknown;
        return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    const onPublished = (e: MessageEvent) => {
      const data = parse(e)?.data as Record<string, unknown> | undefined;
      const v = data?.version as Record<string, unknown> | undefined;
      if (data?.unchanged === true) return;
      if (typeof v?.id === "string" && typeof v.number === "number") {
        h.current.published({ id: v.id, number: v.number });
      }
    };
    const onAny = (e: MessageEvent) => {
      if (!THREAD_EVENTS.test(e.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        h.current.threads();
      }, THREADS_DEBOUNCE_MS);
    };
    const onClosed = (e: MessageEvent) => {
      const reason = parse(e)?.reason;
      source.close();
      h.current.closed(typeof reason === "string" ? reason : "closed");
    };
    const onDeleted = () => {
      source.close();
      h.current.closed("gone");
    };
    source.addEventListener("page.published", onPublished as EventListener);
    source.addEventListener("page.deleted", onDeleted);
    source.addEventListener("stream.closed", onClosed as EventListener);
    for (const type of [
      "comment.created",
      "comment.edited",
      "comment.deleted",
      "thread.resolved",
      "thread.reopened",
      "reaction.added",
      "reaction.removed",
      "handoff.created",
      "handoff.updated",
    ]) {
      source.addEventListener(type, onAny as EventListener);
    }
    return () => {
      if (timer) clearTimeout(timer);
      source.close();
    };
  }, [pageId]);
}
