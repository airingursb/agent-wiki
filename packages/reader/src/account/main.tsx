/**
 * Account center (`/account`) and invite sign-up (`/invite`) entry. The server
 * writes its input into `<script type="application/json" id="awiki-account">`.
 */
import { render } from "preact";
import { Account } from "./Account.js";
import { Invite } from "./Invite.js";
import { type AccountInput, parseAccountInput } from "./input.js";
import "../home/home.css";
import "./account.css";

const root = document.getElementById("awiki-root");
let input: AccountInput | null = null;
try {
  input = parseAccountInput(
    JSON.parse(document.getElementById("awiki-account")?.textContent ?? ""),
  );
} catch {
  input = null;
}
if (root) {
  if (input?.mode === "account")
    render(<Account me={input.me} admin={input.admin} origin={location.origin} />, root);
  else if (input?.mode === "invite") render(<Invite signedIn={input.signed_in} />, root);
  else root.textContent = "This page could not be loaded.";
}
