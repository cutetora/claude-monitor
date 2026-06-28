import { defineConfig } from "tsup";

export default defineConfig({
  entry: { extension: "src/extension.ts" },
  format: ["cjs"],
  outDir: "dist",
  target: "node18",
  sourcemap: true,
  clean: true,
  // vscode は実行時に host が提供するので bundle しない
  external: ["vscode"],
});
