// Bundles the dashboard into ONE self-contained HTML file: dashboard/dist/index.html
// Usage: node dashboard/build.mjs   (needs esbuild, react, react-dom resolvable)
import { build } from "esbuild";
import { mkdirSync, writeFileSync, readdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nodePaths = [join(here, "../offchain/node_modules"), ...(process.env.NODE_PATH ?? "").split(":").filter(Boolean)];

const result = await build({
  entryPoints: [join(here, "src/main.tsx")],
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  write: false,
  outdir: "out",
  nodePaths,
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".ts": "ts", ".tsx": "tsx", ".css": "css" },
  logLevel: "warning",
});

const js = result.outputFiles.find((f) => f.path.endsWith(".js")).text;
const css = result.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
// keep @import (Google Fonts) at the very top of the style block
const imports = css.match(/@import[^;]+;/g)?.join("\n") ?? "";
const rest = css.replace(/@import[^;]+;/g, "");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Runway · credit for AI agents on Solana</title>
<meta name="description" content="Working capital for AI agents, repaid from their own x402 revenue." />
<meta name="theme-color" content="#10223a" />
<link rel="manifest" href="manifest.webmanifest" />
<link rel="icon" href="icon-192.png" />
<link rel="apple-touch-icon" href="icon-192.png" />
<style>${imports}\n${rest}</style>
</head>
<body>
<div id="root"></div>
<script>${js.replace(/<\/script/g, "<\\/script")}</script>
<script>if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});</script>
</body>
</html>`;

mkdirSync(join(here, "dist"), { recursive: true });
writeFileSync(join(here, "dist/index.html"), html);
for (const f of readdirSync(join(here, "public"))) copyFileSync(join(here, "public", f), join(here, "dist", f));
console.log(`dashboard/dist/index.html  ${(html.length / 1024).toFixed(0)} KB`);
