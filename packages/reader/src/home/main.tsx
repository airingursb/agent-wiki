/**
 * Home page entry (`/`). The server writes the viewer into
 * `<script type="application/json" id="awiki-home">`; pages come from the API.
 */
import { render } from "preact";
import { Home } from "./Home.js";
import { parseHomeInput } from "./input.js";
import "./home.css";

const root = document.getElementById("awiki-root");
let input = null;
try {
  input = parseHomeInput(JSON.parse(document.getElementById("awiki-home")?.textContent ?? ""));
} catch {
  input = null;
}
if (root) {
  if (input) render(<Home input={input} />, root);
  else root.textContent = "This page could not be loaded.";
}
