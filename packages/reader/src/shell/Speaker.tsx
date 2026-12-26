import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { passedKey, type Slide } from "../protocol.js";
import { listThreads } from "./comments-api.js";
import { Notes } from "./Deck.js";
import { Icon } from "./Icon.js";
import { SlideFrame } from "./SlideFrame.js";
import { moveFor, slideInHash, useSlideSync } from "./useDeck.js";
import { useLive } from "./useLive.js";
import "./deck.css";

/** The speaker's own window (§14.3): this slide, the next one, notes and a clock. */

export function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ""}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

function useTimer() {
  const [running, setRunning] = useState(true);
  const [ms, setMs] = useState(0);
  const last = useRef(Date.now());
  useEffect(() => {
    if (!running) return;
    last.current = Date.now();
    const t = setInterval(() => {
      const now = Date.now();
      const passed = now - last.current;
      last.current = now;
      setMs((m) => m + passed);
    }, 250);
    return () => clearInterval(t);
  }, [running]);
  return { ms, running, setRunning, reset: () => setMs(0) };
}

export function Speaker({ input }: { input: ShellInput }) {
  const [slides, setSlides] = useState<Slide[]>([]);
  const [at, setAt] = useState(() => slideInHash(location.hash) ?? 0);
  const count = slides.length;
  const go = useCallback(
    (i: number) => setAt(count > 0 ? Math.min(Math.max(i, 0), count - 1) : i),
    [count],
  );
  useSlideSync(input, at, go, "speaker");
  const timer = useTimer();
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setTime(new Date()), 5000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    document.title = `Speaker view · ${input.page.title}`;
    const on = (e: KeyboardEvent) => {
      const key = passedKey(e.key);
      if (!key || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((key === "Enter" || key === " ") && (e.target as Element | null)?.closest?.("button"))
        return;
      const to = moveFor(key, at, count);
      if (to === null) return;
      e.preventDefault();
      go(to);
    };
    addEventListener("keydown", on);
    return () => removeEventListener("keydown", on);
  }, [at, count, go, input.page.title]);

  const [on, setOn] = useState<number[]>([]);
  const load = useCallback(() => {
    if (input.display.comments === "off") return;
    listThreads(input.page.id).then(
      (threads) =>
        setOn(
          threads.flatMap((t) =>
            t.state === "open" && t.anchor.type === "slide" ? [t.anchor.index] : [],
          ),
        ),
      () => {},
    );
  }, [input.page.id, input.display.comments]);
  useEffect(load, [load]);
  useLive(input.page.id, { published: () => {}, threads: load, closed: () => {} });
  const comments = on.filter((i) => i === at).length;
  const last = count > 0 && at === count - 1;

  return (
    <div class="awiki-speaker">
      <header>
        <strong>Speaker view</strong>
        <span class="title">{input.page.title}</span>
        <time>{time.toLocaleTimeString(undefined, { timeStyle: "short" })}</time>
        <span class="timer" role="timer">
          {clock(timer.ms)}
        </span>
        <button type="button" class="awiki-c-btn" onClick={() => timer.setRunning(!timer.running)}>
          {timer.running ? "Pause" : "Resume"}
        </button>
        <button type="button" class="awiki-c-btn" onClick={timer.reset}>
          Reset
        </button>
      </header>
      <main>
        <section>
          <SlideFrame src={input.content_url} index={at} width={640} onSlides={setSlides} />
          <div class="controls">
            <button
              type="button"
              class="awiki-c-btn"
              aria-label="Previous slide"
              disabled={at === 0}
              onClick={() => go(at - 1)}
            >
              <Icon name="back" />
            </button>
            <button
              type="button"
              class="awiki-c-btn primary next"
              disabled={last}
              onClick={() => go(at + 1)}
            >
              Next slide <Icon name="next" />
            </button>
            <span class="n">{count > 0 ? `${at + 1} / ${count}` : ""}</span>
          </div>
          {comments > 0 && (
            <p class="quiet">
              <Icon name="comment" /> {comments} {comments === 1 ? "comment" : "comments"} on this
              slide
            </p>
          )}
          <p class="quiet">Close this window any time. The slides stay where they are.</p>
        </section>
        <section>
          <span class="label">Next</span>
          {last ? (
            <p class="quiet">This is the last slide.</p>
          ) : (
            <SlideFrame src={input.content_url} index={at + 1} width={400} />
          )}
          <span class="label">Notes</span>
          <div class="notes">
            <Notes text={slides[at]?.notes ?? ""} />
          </div>
        </section>
      </main>
    </div>
  );
}
