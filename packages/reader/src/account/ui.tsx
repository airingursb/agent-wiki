/** Small pieces shared by the account center's tabs. */
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { updatedLabel } from "../home/Home.js";
import { ApiError } from "./api.js";

export const message = (err: unknown) =>
  err instanceof ApiError ? err.message : "Something went wrong. Try again.";

export function Notice({ kind, children }: { kind: "ok" | "err"; children: ComponentChildren }) {
  return (
    <p class={`notice notice-${kind}`} role={kind === "err" ? "alert" : "status"}>
      {children}
    </p>
  );
}

export function Section(props: { title: string; desc?: string; children: ComponentChildren }) {
  return (
    <section class="card">
      <h2>{props.title}</h2>
      {props.desc && <p class="desc">{props.desc}</p>}
      {props.children}
    </section>
  );
}

export function Cli({ cmd }: { cmd: string }) {
  return (
    <p class="cli">
      <span>From a terminal:</span> <code>{cmd}</code>
    </p>
  );
}

export function useList<T>(load: () => Promise<T[]>) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const reload = async () => {
    try {
      setRows(await load());
      setErr(null);
    } catch (e) {
      setErr(message(e));
      setRows((r) => r ?? []);
    }
  };
  // Load once per mount.
  useEffect(() => {
    void reload();
  }, []);
  return { rows, err, setErr, reload };
}

export const when = (ms: number | null) => (ms === null ? "Never" : updatedLabel(ms));
export const date = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
