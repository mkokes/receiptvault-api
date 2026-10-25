// Bundles each Lambda entry point in src/handlers/ into dist/<name>/index.mjs.
// Terraform zips each dist/<name>/ directory with archive_file.
import { build } from "esbuild";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";

const handlersDir = "src/handlers";
const entries = (await readdir(handlersDir))
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
  .map((f) => path.basename(f, ".ts"));

await rm("dist", { recursive: true, force: true });

if (entries.length === 0) {
  console.log("No handlers in src/handlers yet; nothing to build.");
  process.exit(0);
}

await Promise.all(
  entries.map((name) =>
    build({
      entryPoints: [path.join(handlersDir, `${name}.ts`)],
      outfile: `dist/${name}/index.mjs`,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      minify: true,
      // Separate .map file, read only when NODE_OPTIONS=--enable-source-maps is set.
      sourcemap: true,
      // Lets bundled CommonJS dependencies call require() inside an ES module.
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
      },
      logLevel: "warning",
    }),
  ),
);

console.log(`Built ${entries.length} handler(s): ${entries.join(", ")}`);
