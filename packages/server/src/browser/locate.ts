/**
 * Finds what a comment anchor points at in an open page (§11.3) and where it
 * is, in CSS pixels of the document. Runs in the page, in an isolated world.
 * The same rules as the reader's bridge, which stays a script of its own: it
 * lives next to author code and may import nothing from here.
 */
import type { Anchor } from "@awiki/core";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Image pixels per CSS pixel: more than 1 when the image is shown smaller than it is. */
  density: number;
}

const FIND = `((anchor) => {
  let root = document;
  let a = anchor;
  if (a.type === "slide") {
    const slides = [...document.querySelectorAll("section.slide")].filter((s) => !s.parentElement?.closest("section.slide"));
    root = slides[a.index];
    if (!root) return null;
    a = a.anchor && a.anchor.type !== "text" ? a.anchor : null;
  }
  const fits = (el) => !!el && el.tagName.toLowerCase() === a.tag &&
    (!a.text || (el.textContent ?? "").replace(/\\s+/g, " ").trim().startsWith(a.text.trim()));
  const element = () => {
    let el = null;
    try { el = document.querySelector(a.css); } catch {}
    if (fits(el)) return el;
    return a.text ? [...document.getElementsByTagName(a.tag)].find(fits) ?? null : null;
  };
  const image = () => [...document.images].find((i) => i.getAttribute("src") === a.src || i.currentSrc.endsWith(a.src)) ?? null;
  const el = a === null ? root : a.type === "image" ? image() : element();
  if (!el) return null;
  const r = el.getBoundingClientRect();
  let [x, y, width, height] = [r.left + scrollX, r.top + scrollY, r.width, r.height];
  const density = el.tagName === "IMG" && el.naturalWidth && width ? el.naturalWidth / width : 1;
  if (a?.type === "image" && a.rect) {
    x += a.rect.x * width;
    y += a.rect.y * height;
    width *= a.rect.w;
    height *= a.rect.h;
  }
  return width >= 1 && height >= 1 ? { x, y, width, height, density } : null;
})`;

export const locateScript = (anchor: Anchor): string => `${FIND}(${JSON.stringify(anchor)})`;

/** Around the thing, so it is seen in its place. */
const MARGIN = 12;
/** The longest side of the picture, in pixels: enough to read, and what models take in anyway. */
const MAX_SIDE = 1600;

/** The part of the document to photograph, and how much to enlarge or shrink it. */
export function cropClip(b: Box) {
  const x = Math.max(0, Math.floor(b.x - MARGIN));
  const y = Math.max(0, Math.floor(b.y - MARGIN));
  const width = Math.ceil(b.x + b.width + MARGIN) - x;
  // A section can be many screens long: its start says what it is.
  const height = Math.min(Math.ceil(b.y + b.height + MARGIN) - y, 4 * MAX_SIDE);
  const wanted = Math.min(3, Math.max(1, b.density));
  return { x, y, width, height, scale: Math.min(wanted, MAX_SIDE / Math.max(width, height)) };
}
