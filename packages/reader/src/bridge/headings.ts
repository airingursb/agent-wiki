import { type Heading, isHeadingId, LIMITS } from "../protocol.js";

/** Attribute the bridge sets when it can't use (or set) a heading's `id`. */
export const HEADING_ATTR = "data-awiki-heading";

/** A URL-fragment-friendly id from heading text: lower case, hyphens, letters and digits. */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug || "section";
}

/**
 * Finds h1–h6 in document order and gives each a unique key the shell can
 * send back in `scroll-to`. Headings keep a valid author `id`; headings
 * without one get `id` = a slug of their text; headings whose `id` is unusable
 * or duplicated keep it and get `data-awiki-heading` instead, so author
 * styles and links that use the original id keep working.
 */
export function collectHeadings(doc: Document): Heading[] {
  const used = new Set<string>();
  const unique = (base: string) => {
    let id = base;
    for (let n = 2; used.has(id) || doc.getElementById(id) !== null; n++) id = `${base}-${n}`;
    return id;
  };
  const out: Heading[] = [];
  const nodes = doc.querySelectorAll("h1, h2, h3, h4, h5, h6");
  for (const el of Array.from(nodes)) {
    if (out.length >= LIMITS.headings) break;
    let key = el.getAttribute(HEADING_ATTR) ?? el.id;
    if (!isHeadingId(key) || used.has(key)) {
      if (!el.id) {
        key = unique(slugify(el.textContent ?? ""));
        el.id = key;
      } else {
        key = unique(`awiki-${slugify(el.textContent ?? "")}`);
        el.setAttribute(HEADING_ATTR, key);
      }
    }
    used.add(key);
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, LIMITS.headingText);
    const top = Math.max(
      0,
      Math.min(LIMITS.px, el.getBoundingClientRect().top + (doc.defaultView?.scrollY ?? 0)),
    );
    out.push({ id: key, text, level: Number(el.tagName.slice(1)), top });
  }
  return out;
}

/** The element for a key from `collectHeadings`. */
export function findHeading(doc: Document, key: string): Element | null {
  for (const el of Array.from(doc.querySelectorAll(`[${HEADING_ATTR}]`))) {
    if (el.getAttribute(HEADING_ATTR) === key) return el;
  }
  return doc.getElementById(key);
}
