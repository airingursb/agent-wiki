import { useEffect, useState } from "preact/hooks";
import type { ShellInput } from "../input.js";
import { handOff, postComment } from "./comments-api.js";
import { errorText } from "./useComments.js";

/** A web app that is loading, or that failed before it showed anything (§14.4). */

export interface Broken {
  what: "error" | "file";
  text: string;
}

/** After this long the app is shown as it is: it may draw nothing on purpose. */
const LOADING_MS = 8000;

export function AppState({
  input,
  shown,
  broken,
}: {
  input: ShellInput;
  shown: boolean;
  broken: Broken | null;
}) {
  const [late, setLate] = useState(false);
  const [told, setTold] = useState<"no" | "busy" | "yes">("no");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), LOADING_MS);
    return () => clearTimeout(t);
  }, []);
  if (shown || (late && !broken)) return null;
  if (!broken)
    return (
      <div class="awiki-app-state loading" aria-live="polite">
        <span>Loading the app…</span>
      </div>
    );
  const { version, page, viewer } = input;
  const tell = async () => {
    setTold("busy");
    setError(null);
    try {
      const c = await postComment(page.id, {
        body: `The app didn't start in the browser.\n\n${broken.what === "file" ? `${broken.text} didn't load.` : broken.text}`,
        version: String(version.number),
      });
      await handOff(c.id);
      setTold("yes");
    } catch (err) {
      setError(errorText(err));
      setTold("no");
    }
  };
  return (
    <div class="awiki-app-state" role="alert">
      <strong>
        {broken.what === "file" ? "Part of this app is missing" : "This app didn't start"}
      </strong>
      <span>{broken.what === "file" ? `${broken.text} didn't load` : broken.text}</span>
      <div class="row">
        <button type="button" class="awiki-c-btn" onClick={() => location.reload()}>
          Reload
        </button>
        {version.number > 1 && (
          <a class="awiki-c-btn" href={`/p/${page.id}@${version.number - 1}`}>
            Open v{version.number - 1} instead
          </a>
        )}
        {viewer.can_edit && viewer.can_comment && (
          <button
            type="button"
            class="awiki-c-btn primary"
            disabled={told !== "no"}
            onClick={() => void tell()}
          >
            {told === "yes" ? "Told the author's agent" : "Tell the author's agent"}
          </button>
        )}
      </div>
      {error && <p class="awiki-c-error">{error}</p>}
    </div>
  );
}
