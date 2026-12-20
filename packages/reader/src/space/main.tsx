/**
 * Space settings entry (`/spaces/<name>/settings`, D35). The server writes its
 * input into `<script type="application/json" id="awiki-space">`.
 */
import { render } from "preact";
import { parseSpaceInput, type SpaceInput } from "./input.js";
import { SpaceSettings } from "./SpaceSettings.js";
import "../home/home.css";
import "../account/account.css";
import "./space.css";

const root = document.getElementById("awiki-root");
let input: SpaceInput | null = null;
try {
  input = parseSpaceInput(JSON.parse(document.getElementById("awiki-space")?.textContent ?? ""));
} catch {
  input = null;
}
if (root) {
  if (input) render(<SpaceSettings {...input} />, root);
  else root.textContent = "This page could not be loaded.";
}
