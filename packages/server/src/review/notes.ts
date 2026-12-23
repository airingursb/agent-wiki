/**
 * Notes of a local review (§11.7), one JSON file next to the draft:
 * `.awiki-review/<file>.json`. The same shape as comments (threads with an
 * anchor, replies, resolve), so the reader's comments panel works on them and
 * they can become comments later (D22). One process owns the file at a time.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type Anchor, AwikiError, isId, newId, parseAnchor } from "@awiki/core";

/** Who wrote a note: the person in the browser, or the agent on the command line. */
export type By = "you" | "agent";

interface StoredNote {
  id: string;
  /** Null on a thread's first note. */
  parent_id: string | null;
  thread_id: string;
  by: By;
  body: string;
  created_at: number;
  edited_at: number | null;
  deleted: boolean;
  /** Roots only. */
  anchor?: Anchor;
  /** The draft number the note was made on. */
  made_on?: number;
  resolved?: { by: By; note: string | null; at: number } | null;
  /** When the person last said something here, and when an agent was last given it. */
  touched_at?: number;
  delivered_at?: number | null;
}

interface NotesFile {
  format: 1;
  file: string;
  page_id: string;
  /** Counts up with every change of the draft, across restarts. */
  number: number;
  sha256: string;
  notes: StoredNote[];
}

export const PEOPLE = {
  you: { id: "usr_you", handle: "you", display_name: "You" },
  agent: { id: "usr_agent", handle: "agent", display_name: "Agent" },
} as const;

export const notesPath = (file: string) =>
  join(dirname(file), ".awiki-review", `${basename(file)}.json`);

const noNote = (id: string) =>
  new AwikiError("not_found", `No note ${id} in this review.`, {
    next: ["awiki review status --json"],
  });

export class Notes {
  private saving: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly data: NotesFile,
    private readonly now: () => number,
  ) {}

  static async open(file: string, now: () => number): Promise<Notes> {
    const path = notesPath(file);
    let data: NotesFile = {
      format: 1,
      file: basename(file),
      page_id: newId("page"),
      number: 0,
      sha256: "",
      notes: [],
    };
    const text = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (text !== null) {
      const broken = () =>
        new AwikiError("invalid_argument", `${path} is not a review notes file.`, {
          hint: "Move it away to start a new review, or restore it.",
          details: { field: "notes", reason: "invalid" },
        });
      let raw: NotesFile;
      try {
        raw = JSON.parse(text) as NotesFile;
      } catch {
        throw broken();
      }
      if (raw?.format !== 1 || !isId("page", raw.page_id) || !Array.isArray(raw.notes))
        throw broken();
      // Anchors go to the page's script: the same check as on the way in.
      for (const n of raw.notes) {
        if (!isId("comment", n?.id) || typeof n.body !== "string") throw broken();
        if (n.parent_id === null) n.anchor = parseAnchor(n.anchor) ?? { type: "page" };
      }
      data = raw;
    }
    return new Notes(path, data, now);
  }

  get pageId() {
    return this.data.page_id;
  }
  get number() {
    return this.data.number;
  }

  /** Records the draft as it is now; true when it differs from the last one seen. */
  async draft(sha256: string): Promise<boolean> {
    if (sha256 === this.data.sha256) return false;
    this.data.sha256 = sha256;
    this.data.number++;
    await this.save();
    return true;
  }

  private save(): Promise<void> {
    const write = async () => {
      const dir = dirname(this.path);
      await mkdir(dir, { recursive: true });
      // Notes are local (D22): keep them out of the project's commits.
      await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`);
      await rename(tmp, this.path);
    };
    // One write at a time, in order; a failed one doesn't block the next.
    this.saving = this.saving.catch(() => {}).then(write);
    return this.saving;
  }

  private get(id: string): StoredNote {
    const n = this.data.notes.find((x) => x.id === id);
    if (!n) throw noNote(id);
    return n;
  }
  private root(n: StoredNote): StoredNote {
    return n.parent_id === null ? n : this.get(n.thread_id);
  }
  private touch(root: StoredNote, by: By) {
    if (by === "you") root.touched_at = Math.max(this.now(), (root.delivered_at ?? 0) + 1);
  }

  async add(by: By, body: string, o: { anchor?: Anchor; parentId?: string }) {
    const root = o.parentId ? this.root(this.get(o.parentId)) : null;
    const id = newId("comment");
    const note: StoredNote = {
      id,
      parent_id: root ? root.id : null,
      thread_id: root ? root.id : id,
      by,
      body,
      created_at: this.now(),
      edited_at: null,
      deleted: false,
      ...(root
        ? {}
        : {
            anchor: o.anchor ?? { type: "page" },
            made_on: this.data.number,
            resolved: null,
            delivered_at: null,
          }),
    };
    this.data.notes.push(note);
    this.touch(root ?? note, by);
    await this.save();
    return this.json(note);
  }

  async edit(id: string, by: By, body: string) {
    const n = this.get(id);
    if (n.deleted) throw noNote(id);
    if (n.by !== by)
      throw new AwikiError("forbidden", "Only its author can edit a note.", {
        details: { need: "author" },
      });
    n.body = body;
    n.edited_at = this.now();
    this.touch(this.root(n), by);
    await this.save();
    return this.json(n);
  }

  async remove(id: string) {
    const n = this.get(id);
    n.deleted = true;
    n.body = "";
    await this.save();
  }

  async setResolved(id: string, by: By, resolved: boolean, note: string | null) {
    const root = this.root(this.get(id));
    if (resolved) root.resolved ??= { by, note, at: this.now() };
    else {
      root.resolved = null;
      this.touch(root, by);
    }
    await this.save();
    return this.json(root);
  }

  private json(n: StoredNote) {
    return {
      id: n.id,
      page_id: this.data.page_id,
      thread_id: n.thread_id,
      parent_id: n.parent_id,
      author: PEOPLE[n.by],
      body: n.body,
      reactions: [],
      created_at: n.created_at,
      edited_at: n.edited_at,
      deleted: n.deleted,
      ...(n.parent_id === null
        ? {
            anchor: n.anchor ?? { type: "page" as const },
            anchor_version: { id: `draft-${n.made_on ?? 1}`, number: n.made_on ?? 1 },
            state: n.resolved ? ("resolved" as const) : ("open" as const),
            resolved: n.resolved
              ? { by: PEOPLE[n.resolved.by], note: n.resolved.note, at: n.resolved.at }
              : null,
          }
        : {}),
    };
  }

  private replies(root: StoredNote) {
    return this.data.notes.filter((n) => n.parent_id !== null && n.thread_id === root.id);
  }

  /** `Thread` JSON (api/openapi.yaml), oldest first. */
  threads(pick: (root: StoredNote) => boolean = () => true) {
    return this.data.notes
      .filter((n) => n.parent_id === null && pick(n))
      .map((n) => ({
        ...this.json(n),
        replies: this.replies(n).map((r) => this.json(r)),
        handoff: null,
      }));
  }

  /** Open threads where the person said something no agent has been given yet. */
  private waiting = (n: StoredNote) =>
    !n.resolved &&
    (n.touched_at ?? 0) > (n.delivered_at ?? 0) &&
    (!n.deleted || this.replies(n).some((r) => !r.deleted));

  /** Open threads with what is left of them, for posting as comments (D22). */
  openNotes() {
    return this.data.notes
      .filter((n) => n.parent_id === null && !n.resolved && !n.deleted)
      .map((n) => ({
        id: n.id,
        by: n.by,
        body: n.body,
        anchor: n.anchor && n.anchor.type !== "page" ? n.anchor : null,
        replies: this.replies(n)
          .filter((r) => !r.deleted)
          .map((r) => ({ id: r.id, by: r.by, body: r.body })),
      }));
  }

  counts() {
    const threads = this.threads();
    const open = threads.filter((t) => t.state === "open").length;
    return {
      open,
      resolved: threads.length - open,
      new: this.data.notes.filter((n) => n.parent_id === null && this.waiting(n)).length,
    };
  }

  /** Hands the waiting threads to an agent, once. */
  async deliver() {
    const ready = this.data.notes.filter((n) => n.parent_id === null && this.waiting(n));
    if (!ready.length) return [];
    const out = this.threads((n) => ready.includes(n));
    for (const n of ready) n.delivered_at = Math.max(this.now(), n.touched_at ?? 0);
    await this.save();
    return out;
  }
}

/** The open notes kept for a draft, without starting its review. */
export async function readOpenNotes(file: string) {
  return (await Notes.open(file, Date.now)).openNotes();
}
