/**
 * The iframe sandbox (design §8.3). Never add `allow-same-origin`: without it
 * the page runs with an opaque origin and can't read any storage or cookies,
 * even if the content origin were misconfigured.
 */
export const SANDBOX =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";
