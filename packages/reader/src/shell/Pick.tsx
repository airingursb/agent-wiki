import type { Anchor } from "@awiki/core/anchors";
import { useState } from "preact/hooks";
import { inWords } from "../part-name.js";
import { Icon } from "./Icon.js";
import type { CommentsState } from "./useComments.js";
import { isPhone } from "./useDeck.js";

/** Picking a part of the page to comment on (§11.1), and how a picked part looks in a thread. */

/** The line over the page while picking, and on phones the sheet with what was tapped. */
export function PickHint({ s }: { s: CommentsState }) {
  const phone = isPhone();
  if (!s.picking) return null;
  const words = s.part ? inWords(s.part.anchor) : null;
  const area = words?.icon === "picture" && !phone;
  return (
    <>
      <div class="awiki-pick-hint" role="status">
        <Icon name="aim" />
        <span>
          {area
            ? "Drag on the picture, or its corners, to mark an area."
            : phone
              ? "Tap a part of the page"
              : "Click any part of the page. Drag on a picture to mark an area."}
        </span>
        {!phone && s.part && (s.part.wider || s.part.narrower) && (
          <>
            <button
              type="button"
              class="awiki-c-btn"
              disabled={!s.part.wider}
              onClick={() => s.pickStep("wider")}
            >
              Wider
            </button>
            {s.part.narrower && (
              <button type="button" class="awiki-c-btn" onClick={() => s.pickStep("narrower")}>
                Narrower
              </button>
            )}
          </>
        )}
        <button type="button" class="awiki-c-btn" onClick={s.stopPick}>
          Done <kbd>Esc</kbd>
        </button>
      </div>
      {phone && s.part && words && (
        <div class="awiki-pick-sheet" role="dialog" aria-label="Picked part">
          <p>
            <strong>{words.what}</strong> <span class="awiki-c-muted">{words.text}</span>
          </p>
          <div class="row">
            <button type="button" disabled={!s.part.wider} onClick={() => s.pickStep("wider")}>
              <Icon name="up" /> Wider
            </button>
            <button
              type="button"
              disabled={!s.part.narrower}
              onClick={() => s.pickStep("narrower")}
            >
              <Icon name="down" /> Narrower
            </button>
          </div>
          <button type="button" class="primary" onClick={s.commentOnPart}>
            Comment
          </button>
        </div>
      )}
    </>
  );
}

const ASSET = /(?:^|\/)assets\/(ast_[0-9a-z]{12})(?:[?#]|$)/;

/** What a thread is about: `Table row under “Latency”`, the quote, and the picture. */
export function About({ anchor, local }: { anchor: Anchor; local: boolean }) {
  const words = inWords(anchor);
  if (!words) return null;
  const icon = { text: "comment", part: "aim", picture: "picture", slide: "screen" } as const;
  const inner = anchor.type === "slide" ? anchor.anchor : anchor;
  const asset = !local && inner?.type === "image" ? ASSET.exec(inner.src)?.[1] : undefined;
  return (
    <>
      {anchor.type !== "text" && (
        <p class="awiki-part">
          <Icon name={icon[words.icon]} size={14} />
          <span>
            <b>{words.what}</b>
            {words.under &&
              (anchor.type === "slide"
                ? ` on ${words.under.toLowerCase()}`
                : ` under “${words.under}”`)}
          </span>
        </p>
      )}
      {words.text && <blockquote class="awiki-quote">{words.text}</blockquote>}
      {asset && inner?.type === "image" && (
        <Crop src={`/api/v1/assets/${asset}/content`} rect={inner.rect ?? null} />
      )}
    </>
  );
}

/** Just the marked area of a picture, cut out by the browser. Nothing when it can't be loaded. */
function Crop({
  src,
  rect,
}: {
  src: string;
  rect: { x: number; y: number; w: number; h: number } | null;
}) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [lost, setLost] = useState(false);
  if (lost) return null;
  const r = rect && rect.w > 0 && rect.h > 0 ? rect : { x: 0, y: 0, w: 1, h: 1 };
  const shape = size ? (r.w * size.w) / (r.h * size.h || 1) : 2;
  return (
    <span
      class="awiki-crop"
      style={{ aspectRatio: String(shape), maxWidth: `min(100%, ${Math.round(160 * shape)}px)` }}
    >
      <img
        src={src}
        alt=""
        loading="lazy"
        onLoad={(e) => {
          const i = e.target as HTMLImageElement;
          setSize({ w: i.naturalWidth, h: i.naturalHeight });
        }}
        onError={() => setLost(true)}
        style={{
          width: `${100 / r.w}%`,
          height: `${100 / r.h}%`,
          left: `${(-r.x / r.w) * 100}%`,
          top: `${(-r.y / r.h) * 100}%`,
        }}
      />
    </span>
  );
}
