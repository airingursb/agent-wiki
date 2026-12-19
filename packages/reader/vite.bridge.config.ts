import { defineConfig } from "vite";

/** Bridge script: one self-contained IIFE, injected into page bodies by the content origin. */
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "es2020",
    lib: {
      entry: "src/bridge/main.ts",
      formats: ["iife"],
      name: "awikiBridge",
      fileName: () => "bridge.js",
    },
  },
});
