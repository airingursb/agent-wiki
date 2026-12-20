import { defineConfig } from "vite";

/** Reader shell: hashed files plus a manifest the server reads to link them. */
export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  build: {
    outDir: "dist/shell",
    emptyOutDir: true,
    manifest: true,
    target: "es2022",
    rollupOptions: {
      input: [
        "src/shell/main.tsx",
        "src/home/main.tsx",
        "src/account/main.tsx",
        "src/space/main.tsx",
      ],
    },
  },
});
