import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { readFileSync } from "node:fs";
const host = process.env.TAURI_DEV_HOST;

// The version the UI prints comes from package.json itself, not a literal.
// Drift between package.json and the Cargo manifests is already a CI failure,
// so this keeps the status bar honest without a second place to update.
const pkgVersion: string = (() => {
  try {
    const raw = readFileSync(new URL("./package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],
  // One source of truth for the version the UI displays: the same
  // package.json the drift guard checks against the Cargo manifests.
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("pdfjs-dist")) return "vendor-pdfjs";
          if (id.includes("@codemirror") || id.includes("codemirror") || id.includes("@lezer")) return "vendor-codemirror";
          if (id.includes("@xterm")) return "vendor-xterm";
          if (id.includes("highlight.js")) return "vendor-hljs";
          if (id.includes("node_modules/react")) return "vendor-react";
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
