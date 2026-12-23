/**
 * Turns text into vectors through an OpenAI-compatible `/embeddings` route
 * (§13.2, D41). With a hosted provider this is the one place where page text
 * leaves the server, so it only ever gets text: no ids, names or addresses.
 */
export interface EmbeddingsConfig {
  /** Base URL, e.g. `https://api.openai.com/v1` or `http://localhost:11434/v1`. */
  url: string;
  model: string;
  key: string | null;
  /** Vector length to ask for; 0: the model's own. */
  dims: number;
  /** The least cosine similarity that counts as a match. */
  min: number;
}

/** Texts per request. */
const BATCH = 64;
/** Sent per text; longer chunks are cut (most models read about 8,000 tokens). */
const MAX_CHARS = 6000;

export type Vector = Int8Array;

/** One signed byte per dimension, scaled so that the largest is 127. */
export function quantise(values: readonly number[]): Vector {
  let max = 0;
  for (const v of values) max = Math.max(max, Math.abs(v));
  const out = new Int8Array(values.length);
  if (max === 0) return out;
  for (let i = 0; i < values.length; i++) out[i] = Math.round(((values[i] as number) / max) * 127);
  return out;
}

export function length(v: Vector): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] as number) * (v[i] as number);
  return Math.sqrt(sum);
}

export function dot(a: Vector, b: Vector): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

export class Embedder {
  /** What the vectors are comparable by: another model or length starts over. */
  readonly model: string;

  constructor(
    readonly config: EmbeddingsConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.model = `${config.model}/${config.dims}`;
  }

  async embed(texts: readonly string[], timeoutMs: number): Promise<Vector[]> {
    const out: Vector[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      out.push(...(await this.request(texts.slice(i, i + BATCH), timeoutMs)));
    }
    return out;
  }

  private async request(texts: string[], timeoutMs: number): Promise<Vector[]> {
    const { url, model, key, dims } = this.config;
    const res = await this.fetcher(`${url}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        input: texts.map((t) => t.slice(0, MAX_CHARS)),
        encoding_format: "float",
        ...(dims ? { dimensions: dims } : {}),
      }),
      redirect: "error", // the key goes to the configured server only
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The answer may quote what was sent, so only its status goes into errors and logs.
    if (!res.ok) throw new Error(`the embeddings server answered ${res.status}`);
    const { data } = (await res.json()) as { data?: { index?: number; embedding?: unknown }[] };
    const vectors = [...(Array.isArray(data) ? data : [])]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => d.embedding);
    const size = (vectors[0] as unknown[] | undefined)?.length ?? 0;
    if (
      vectors.length !== texts.length ||
      size === 0 ||
      (dims && size !== dims) ||
      !vectors.every(
        (v): v is number[] =>
          Array.isArray(v) && v.length === size && v.every((x) => Number.isFinite(x)),
      )
    ) {
      throw new Error(
        dims && size && size !== dims
          ? `the embeddings model returned ${size} dimensions, not ${dims}; set AWIKI_EMBEDDINGS_DIMS=0`
          : "the embeddings server's answer has another shape",
      );
    }
    return vectors.map(quantise);
  }
}
