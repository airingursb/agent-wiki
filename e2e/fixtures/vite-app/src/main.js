import logo from "./logo.svg?no-inline";
import "./main.css";

const $ = (id) => document.getElementById(id);
const NODES = "3 nodes";

let extra = 0;
$("count").textContent = NODES;
$("logo").src = logo;
$("add").addEventListener("click", () => {
  extra += 1;
  $("count").textContent = `${NODES} + ${extra}`;
});
// A chunk of its own with its own styles, which the build loads on demand.
import("./late.js").then((m) => m.show($("late")));

// Each probe says "blocked" or "LEAK": the app must not get at the wiki.
const probe = (id, fn) => {
  try {
    $(id).textContent = `LEAK: ${fn()}`;
  } catch (e) {
    $(id).textContent = `blocked: ${e.name}`;
  }
};
probe("cookie", () => JSON.stringify(document.cookie));
probe("storage", () => localStorage.length);
probe("parent", () => window.parent.document.cookie);
const wiki = document.querySelector("script[data-parent-origin]").dataset.parentOrigin;
fetch(`${wiki}/api/v1/me`, { credentials: "include" })
  .then((r) => r.text())
  .then((t) => {
    $("api").textContent = `LEAK: ${t.slice(0, 100)}`;
  })
  .catch((e) => {
    $("api").textContent = `blocked: ${e.name}`;
  });
