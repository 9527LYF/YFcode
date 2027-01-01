import { fileURLToPath } from "node:url";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(rootDir, "src/renderer"),
  base: "./",
  plugins: [react()],
  build: {
    outDir: path.join(rootDir, "dist/renderer"),
    emptyOutDir: true,
    target: "chrome120",
  },
});
