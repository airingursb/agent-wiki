import { useEffect, useRef, useState } from "preact/hooks";
import type { PageLink } from "../input.js";

/** `github.com/acme/app/issues/12`: enough to know where a link goes before following it. */
export function linkText(url: string): string {
  const u = new URL(url);
  const text = `${u.host}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  return text.length > 60 ? `${text.slice(0, 28)}…${text.slice(-31)}` : text;
}

/**
 * The author's links to outside work (§15.6) in the top bar: one opens
 * directly, more open a list. Changing them is `awiki link`.
 */
export function Links({ links }: { links: PageLink[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const [first] = links;
  if (!first) return null;
  const anchor = (l: PageLink, text: string) => (
    <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" title={l.url}>
      <span class="awiki-link-rel">{l.rel}</span>
      <span class="awiki-link-url">{text}</span>
    </a>
  );
  if (links.length === 1) {
    return <span class="awiki-links">{anchor(first, new URL(first.url).host)}</span>;
  }
  return (
    <span class="awiki-links" ref={root}>
      <button type="button" ref={button} aria-expanded={open} onClick={() => setOpen(!open)}>
        {links.length} links
      </button>
      {open && (
        <ul class="awiki-links-list">
          {links.map((l) => (
            <li key={l.url}>{anchor(l, linkText(l.url))}</li>
          ))}
        </ul>
      )}
    </span>
  );
}
