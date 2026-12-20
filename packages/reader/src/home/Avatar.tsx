/**
 * A person's picture, or their initial on a colour picked from the handle
 * (D33). `url` comes from the server (`avatar_url`), always a same-origin path.
 */
const COLORS = ["#0969da", "#1a7f37", "#8250df", "#bf3989", "#9a6700", "#cf222e", "#0a7d8c"];

export function avatarColor(handle: string): string {
  let h = 0;
  for (const ch of handle) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return COLORS[h % COLORS.length] as string;
}

export function initial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "?";
}

/** Only our own API paths (a user's or a team space's picture); anything else falls back. */
export function safeAvatarUrl(url: string | null | undefined): string | null {
  return url &&
    (/^\/api\/v1\/users\/usr_[0-9a-z]{12}\/avatar\?v=[0-9a-f]{1,64}$/.test(url) ||
      /^\/api\/v1\/spaces\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/avatar\?v=[0-9a-f]{1,64}$/.test(
        url,
      ))
    ? url
    : null;
}

export function Avatar(props: {
  name: string;
  handle: string;
  url?: string | null | undefined;
  size?: number;
  /** Rounded square, for a team space's picture. */
  square?: boolean;
}) {
  const size = props.size ?? 32;
  const shape = props.square ? " awiki-pic-square" : "";
  const url = safeAvatarUrl(props.url);
  const ref = (el: HTMLElement | null) => {
    // CSP blocks style attributes; CSSOM is allowed.
    if (!el) return;
    el.style.width = el.style.height = `${size}px`;
    el.style.fontSize = `${Math.round(size * 0.42)}px`;
    if (!url) el.style.background = avatarColor(props.handle);
  };
  return url ? (
    <img class={`awiki-pic${shape}`} ref={ref} src={url} alt="" width={size} height={size} />
  ) : (
    <span class={`awiki-pic awiki-pic-initial${shape}`} ref={ref} aria-hidden="true">
      {initial(props.name)}
    </span>
  );
}
