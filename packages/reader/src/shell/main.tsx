/**
 * Shell entry. The server writes the page data as JSON into
 * `<script type="application/json" id="awiki-shell">` and an empty
 * `<div id="awiki-root">`; see the package README.
 */
// Before the components: their own styles build on these.
import "./shell.css";
import "./comments.css";
import "./pick.css";
import "./links.css";
import { render } from "preact";
import { parseShellInput } from "../input.js";
import { App } from "./App.js";
import { Speaker } from "./Speaker.js";
import { canPresent } from "./useDeck.js";

const root = document.getElementById("awiki-root");
const raw = document.getElementById("awiki-shell")?.textContent ?? "";
let input = null;
try {
  input = parseShellInput(JSON.parse(raw));
} catch {
  input = null;
}
if (root) {
  // The speaker's window is the same page with `?speaker` (§14.3).
  const speaker = input && canPresent(input) && new URLSearchParams(location.search).has("speaker");
  if (input) render(speaker ? <Speaker input={input} /> : <App input={input} />, root);
  else root.textContent = "This page could not be loaded.";
}
