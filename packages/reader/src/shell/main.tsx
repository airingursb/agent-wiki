/**
 * Shell entry. The server writes the page data as JSON into
 * `<script type="application/json" id="awiki-shell">` and an empty
 * `<div id="awiki-root">`; see the package README.
 */
import { render } from "preact";
import { parseShellInput } from "../input.js";
import { App } from "./App.js";
import "./shell.css";
import "./comments.css";
import "./links.css";

const root = document.getElementById("awiki-root");
const raw = document.getElementById("awiki-shell")?.textContent ?? "";
let input = null;
try {
  input = parseShellInput(JSON.parse(raw));
} catch {
  input = null;
}
if (root) {
  if (input) render(<App input={input} />, root);
  else root.textContent = "This page could not be loaded.";
}
