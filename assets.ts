// Regenerates committed assets (`bun run assets`). Needs ImageMagick's magick, pyftsubset
// (fonttools with brotli) and the Symbols Nerd Font; optipng, when installed, shrinks the PNGs
// losslessly. `bun build.ts` only copies the results.
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = import.meta.dir;
const out = join(root, "assets");
mkdirSync(out, { recursive: true });

/** `ok`: exit codes that aren't failures besides 0. */
function run(argv: string[], ok: number[] = []): void {
  const r = Bun.spawnSync(argv, { stderr: "pipe" });
  if (r.exitCode !== 0 && !ok.includes(r.exitCode)) throw new Error(`${argv[0]} failed: ${r.stderr.toString()}`);
}

// The app icon: assets/icon.png, a 512 px full-bleed ink tern head on cream paper, is the one source
// for the PWA, the favicon and the Android launcher. Bump v3 when it changes.
const paper = "#FCF0DE";
// Every size and crop below assumes a 512 px source.
const src = join(tmpdir(), `tern-awui-icon-${process.pid}.png`);
run(["magick", join(out, "icon.png"), "-resize", "512x512", "-background", paper, "-gravity", "center", "-extent", "512x512", src]);
// Maskable: the ink must fit the 40%-radius safe circle, so the drawing shrinks to 90% on paper.
const tile = join(out, "icon-v3-maskable-512.png");
run(["magick", src, "-resize", "460x460", "-background", paper, "-gravity", "center", "-extent", "512x512", tile]);
const rounded = ["-alpha", "set", "(", "-size", "512x512", "xc:none", "-fill", "white", "-draw", "roundrectangle 0,0,511,511,112,112", ")", "-compose", "DstIn", "-composite"];
for (const size of [180, 192, 512]) {
  run(["magick", src, ...rounded, "-resize", `${size}x${size}`, join(out, `icon-v3-${size}.png`)]);
}
// The favicon crops to the drawing (cap, eye, bill), which at 32 px would otherwise be a thin line.
run(["magick", src, "-crop", "420x420+46+20", "+repage", "-resize", "512x512", ...rounded, "-resize", "32x32", join(out, "icon-v3-32.png")]);
// Android's launcher (android/app/build.gradle.kts copies it; its monochrome vector is traced in these 432 px coordinates).
run(["magick", src, "-resize", "432x432", join(out, "android-icon.png")]);
// Pane titles start with Nerd Font icons; ship the symbols font, private use areas only.
const font = process.env.TERN_AWUI_SYMBOLS_FONT ?? "/usr/share/fonts/TTF/SymbolsNerdFont-Regular.ttf";
run(["pyftsubset", font, "--unicodes=U+E000-F8FF,U+F0000-F1FFF", "--flavor=woff2", `--output-file=${join(out, "symbols.woff2")}`]);
const pngs = [tile, join(out, "android-icon.png"), ...[32, 180, 192, 512].map((size) => join(out, `icon-v3-${size}.png`))];
// pngquant exits 99 when a file can't meet the quality floor: it keeps that file as it was.
if (Bun.which("pngquant")) run(["pngquant", "--quality", "85-100", "--speed", "1", "--strip", "--force", "--ext", ".png", ...pngs], [99]);
else console.log("pngquant not found: PNGs left unquantized");
if (Bun.which("optipng")) run(["optipng", "-quiet", "-o7", "-strip", "all", ...pngs]);
else console.log("optipng not found: PNGs left unoptimized");
rmSync(src);
console.log("regenerated assets/");
