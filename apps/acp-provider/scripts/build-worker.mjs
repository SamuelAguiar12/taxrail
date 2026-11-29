import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

const stripBuyerAjvRequirePlugin = {
  name: "strip-acp-agent-create-require-ajv",
  setup(pluginBuild) {
    pluginBuild.onLoad({ filter: /[/\\]@virtuals-protocol[/\\]acp-node-v2[/\\]dist[/\\]acpAgent\.js$/ }, async (args) => {
      let contents = await fs.readFile(args.path, "utf8");
      contents = contents
        .replace('import { createRequire } from "node:module";', "")
        .replace("const require = createRequire(import.meta.url);", "")
        .replace('const Ajv = require("ajv");', "const Ajv = class { compile() { return () => true; } };")
        .replace('const addFormats = require("ajv-formats");', "const addFormats = () => {};");
      return { contents, loader: "js" };
    });
  },
};

await build({
  entryPoints: [path.join(pkgRoot, "src/worker.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker", "browser", "module", "import"],
  mainFields: ["browser", "module", "main"],
  alias: {
    events: "node:events",
    util: "node:util",
    crypto: "node:crypto",
    buffer: "node:buffer",
    stream: "node:stream",
    url: "node:url",
  },
  target: "es2022",
  minify: true,
  external: ["node:*"],
  plugins: [stripBuyerAjvRequirePlugin],
  outfile: path.join(pkgRoot, "dist/worker.js"),
});

console.log("Built apps/acp-provider/dist/worker.js");
