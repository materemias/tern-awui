// Bundles web/app.tsx and copies the static files and the prebuilt assets (see assets.ts) into dist/.
// The release's id, a hash of its files, goes into the bundle and dist/build-id: open pages whose
// id differs from the server's reload (web/hooks.ts).
import { rmSync, mkdtempSync, mkdirSync, copyFileSync, renameSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

const PLACEHOLDER = "@@TERN_AWUI_BUILD@@";

const root = import.meta.dir;
const dist = join(root, "dist");
const staging = mkdtempSync(join(root, ".dist-"));
try {
  const result = await Bun.build({
    entrypoints: [join(root, "web", "app.tsx")],
    outdir: staging,
    // mermaid loads as its own chunks, only when a diagram shows up.
    splitting: true,
    minify: true,
    target: "browser",
    define: { __TERN_AWUI_BUILD__: JSON.stringify(PLACEHOLDER) },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("build failed");
  }

  for (const f of ["index.html", "manifest.webmanifest", "sw.js"]) copyFileSync(join(root, "web", f), join(staging, f));
  for (const f of ["icon-v3-32.png", "icon-v3-180.png", "icon-v3-192.png", "icon-v3-512.png", "icon-v3-maskable-512.png"]) copyFileSync(join(root, "assets", f), join(staging, f));
  // The symbols font's @font-face rules (assets.ts) go first in style.css; every chunk they name is copied, so a missing one fails the build.
  const fonts = readFileSync(join(root, "assets", "symbols", "symbols.css"), "utf8");
  const chunks = [...fonts.matchAll(/url\("(symbols\/[0-9a-f]+-[0-9a-f]{8}\.woff2)"\)/g)].map(([, f]) => f);
  if (!chunks.length || chunks.length !== fonts.split("@font-face").length - 1) throw new Error("symbols.css holds no rules, or a rule whose chunk build.ts can't find");
  mkdirSync(join(staging, "symbols"));
  for (const f of chunks) copyFileSync(join(root, "assets", f), join(staging, f));
  writeFileSync(join(staging, "style.css"), fonts + readFileSync(join(root, "web", "style.css"), "utf8"));
  // app.js's static imports are found only once it has downloaded: preloading them saves a round trip on a cold start.
  const imports = [...readFileSync(join(staging, "app.js"), "utf8").matchAll(/(?:from|import)"\.\/(chunk-[a-z0-9]+\.js)"/g)].map(([, f]) => f);
  const preloads = [...new Set(imports)].map((f) => `    <link rel="modulepreload" href="/${f}" />\n`).join("");
  const html = readFileSync(join(staging, "index.html"), "utf8");
  if (preloads && !html.includes("  </head>")) throw new Error("index.html has no </head> for the chunk preloads");
  writeFileSync(join(staging, "index.html"), html.replace("  </head>", `${preloads}  </head>`));
  // Hashed with the placeholder in place, so an unchanged rebuild keeps its id and reloads nothing.
  const files = [...new Bun.Glob("**").scanSync({ cwd: staging })].sort();
  const hash = createHash("sha256");
  for (const f of files) hash.update(`${f}\0`).update(readFileSync(join(staging, f)));
  const id = hash.digest("hex").slice(0, 16);
  for (const f of files.filter((f) => f.endsWith(".js"))) {
    const text = readFileSync(join(staging, f), "utf8");
    if (!text.includes(PLACEHOLDER)) continue;
    // Chunks are served as immutable by their content-hashed name: the per-build id may only live in app.js.
    if (f !== "app.js") throw new Error(`${f} holds the build id; only app.js may`);
    writeFileSync(join(staging, f), text.replaceAll(PLACEHOLDER, id));
  }
  writeFileSync(join(staging, "build-id"), id);
  // Text files also go precompressed: the server sends `<file>.br` to browsers that take brotli
  // (neither Bun.serve nor tailscale serve compresses). Quality 9: about 150 ms for all of dist/.
  for (const f of files.filter((f) => /\.(js|css|html|webmanifest)$/.test(f))) {
    const bytes = readFileSync(join(staging, f));
    const params = { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length };
    writeFileSync(join(staging, `${f}.br`), brotliCompressSync(bytes, { params }));
  }
  // Keep the working release until bundling and all static copies have succeeded.
  rmSync(dist, { recursive: true, force: true });
  renameSync(staging, dist);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
console.log("built dist/");
