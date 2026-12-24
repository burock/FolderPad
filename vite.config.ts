import { defineConfig, type Plugin } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
const host = process.env.TAURI_DEV_HOST;

/** Character maps, fonts and image decoders that pdf.js loads by URL, served and bundled under /pdfjs/. */
function pdfjsAssets(): Plugin {
  const root = "node_modules/pdfjs-dist/", dirs = ["cmaps", "standard_fonts", "wasm", "iccs"];
  return {
    name: "pdfjs-assets",
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const m = /^\/(\w+)\/([\w.-]+)$/.exec((req.url ?? "").split("?")[0]);
        if (!m || !dirs.includes(m[1]) || !fs.existsSync(root + m[1] + "/" + m[2])) return next();
        res.end(fs.readFileSync(root + m[1] + "/" + m[2]));
      });
    },
    generateBundle() {
      for (const d of dirs) for (const f of fs.readdirSync(root + d)) {
        if (f.startsWith("quickjs")) continue;   // PDF scripting, which is off
        this.emitFile({ type: "asset", fileName: `pdfjs/${d}/${f}`, source: fs.readFileSync(`${root}${d}/${f}`) });
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [pdfjsAssets()],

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
