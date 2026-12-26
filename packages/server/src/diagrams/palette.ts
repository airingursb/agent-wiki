/**
 * The default look of diagrams (§14.2): the reader's blue, with a dark set for
 * pages that declare a dark `color-scheme`. A page's own `--pele-*` variables
 * win, because these are only the fallbacks inside each `var()`.
 */
const colour = (light: string, dark: string) => `light-dark(${light},${dark})`;

const PALETTE: Record<string, string> = {
  bg: colour("#fff", "#161618"),
  fg: colour("#1d1d1f", "#f2f2f4"),
  muted: colour("#6b6b70", "#a1a1a8"),
  line: colour("#7a8194", "#8d93a5"),
  surface: colour("#eef2fd", "#222b45"),
  "surface-alt": colour("#dde6fb", "#2c3860"),
  border: colour("#a9bbee", "#4a5f9e"),
  accent: colour("#2f5bd3", "#8aa8ff"),
  critical: colour("#c93c37", "#ff9d94"),
  "series-1": colour("#2f5bd3", "#7f9ff5"),
  "series-2": colour("#b8651b", "#e6a45c"),
  "series-3": colour("#2f8064", "#6cc3a0"),
  "series-4": colour("#b8456f", "#dd86a6"),
  "series-5": colour("#6b4fc9", "#ab97f0"),
  "series-6": colour("#1f7f96", "#63bdd3"),
  "series-7": colour("#8a6d1f", "#d0b35c"),
  "series-8": colour("#5f6677", "#a6adbd"),
  radius: "8px",
};

/** Swaps Pele's own fallbacks for ours, in the SVG's tags only, never in its text. */
export function withPalette(svg: string): string {
  return svg.replace(/<[^>]*>/g, (tag) =>
    tag.replace(/var\(--pele-([a-z0-9-]+),[^()]*\)/g, (all, name: string) =>
      PALETTE[name] === undefined ? all : `var(--pele-${name},${PALETTE[name]})`,
    ),
  );
}

export const BACKGROUND = `var(--pele-bg,${PALETTE.bg})`;
