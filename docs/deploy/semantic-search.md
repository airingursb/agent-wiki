# Semantic search (optional)

Keyword search needs nothing to set up. Semantic search also finds pages that say the same thing in other words, and improves related pages. It needs a model that turns text into vectors ("embeddings"), and it is off until you configure one.

**What leaves the server.** The text of every page, private pages included, and everything people search for are sent to the embeddings server you name. Titles, people, ids and addresses are not sent on their own, but a page's text may contain any of them. Use a server you run yourself, or a provider you would trust with all of it. The server prints a warning at start when the address isn't on the same machine.

## A local model

With [Ollama](https://ollama.com) on the same machine, nothing leaves it:

```sh
ollama pull bge-m3
export AWIKI_EMBEDDINGS="openai-compatible:http://localhost:11434/v1:bge-m3"
export AWIKI_EMBEDDINGS_DIMS=0
awiki server
```

Pick a model that knows the languages your pages are in.

## A hosted provider

Any server with OpenAI's `POST /embeddings`:

```sh
export AWIKI_EMBEDDINGS="openai-compatible:https://api.openai.com/v1:text-embedding-3-small"
export AWIKI_EMBEDDINGS_KEY="…"
awiki server
```

## Settings

| Setting | Default | |
| --- | --- | --- |
| `AWIKI_EMBEDDINGS` | `none` | `openai-compatible:<base url>:<model>` |
| `AWIKI_EMBEDDINGS_KEY` | none | Sent as a bearer token, to that address only |
| `AWIKI_EMBEDDINGS_DIMS` | `512` | Vector length to ask for. `0` for models that can't shorten their vectors; the server log says so when that is the case |
| `AWIKI_EMBEDDINGS_MIN` | `0.3` | The least similarity that counts. Each model has its own scale: raise it when results are off the subject, lower it when good pages are missing |

After a start with a new model, all pages are embedded again in the background, newest first. Later only sections that changed are. Vectors take about half a kilobyte per section, in the database and in memory; comparing 50,000 sections takes about 30 ms.

To turn it off, remove the setting. `DELETE FROM page_vectors` (in the awiki schema) removes what is stored.
