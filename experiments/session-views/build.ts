/** Bundles the view and inlines it in view.html: one file, nothing loaded from outside. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = import.meta.dirname;
const result = await build({
  entryPoints: [join(root, "src/view/main.ts")],
  bundle: true,
  write: false,
  format: "esm",
  target: "es2022",
  minify: true,
  platform: "browser",
});
const js = (result.outputFiles[0]?.text ?? "").replaceAll("</script", "<\\/script");
const html = readFileSync(join(root, "src/view/view.html"), "utf8").replace(
  "<!--SCRIPT-->",
  () => `<script type="module">${js}</script>`,
);
mkdirSync(join(root, "dist"), { recursive: true });
writeFileSync(join(root, "dist/view.html"), html);
console.log(`dist/view.html: ${(html.length / 1024).toFixed(0)} KB`);
