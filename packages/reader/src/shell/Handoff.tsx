import type { Handoff } from "./comments-api.js";

/**
 * Where a thread's handoff stands (§11.5): waiting, picked up, working, fixed,
 * failed or expired. Live: handoff events refresh the threads (§8.8). The
 * agent's note is written by an agent from page and comment text, so it is
 * rendered as text like any comment.
 */
export function HandoffRow({ h }: { h: Handoff }) {
  const who = `@${h.target.user.handle}`;
  const text =
    h.state === "pending"
      ? `Handed to ${who}'s agent. Waiting for it to pick this up.`
      : h.state === "claimed"
        ? `${who}'s agent picked this up.`
        : h.state === "working"
          ? "Agent is working on this…"
          : h.state === "done"
            ? h.result_version
              ? `Fixed in v${h.result_version.number}.`
              : "The agent finished this."
            : h.state === "failed"
              ? "The agent couldn't finish this."
              : "No agent picked this up in 7 days.";
  return (
    <div class={`awiki-handoff ${h.state}`} role="status">
      <span class="awiki-handoff-dot" aria-hidden="true" />
      <span>
        {text}
        {h.agent_note && h.state !== "pending" && (
          <span class="awiki-handoff-note"> {h.agent_note}</span>
        )}
      </span>
    </div>
  );
}

/** Whether a new handoff can be made: none yet, or the last one is finished. */
export function canHandOffAgain(h: Handoff | null | undefined): boolean {
  return !h || h.state === "done" || h.state === "failed" || h.state === "expired";
}
