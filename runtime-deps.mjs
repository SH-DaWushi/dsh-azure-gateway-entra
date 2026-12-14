import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Local bundles may be symlinked into a profile. Resolve DSH-owned APIs from
// the actual host installation instead of bundling a second Cordis instance.
const own = createRequire(import.meta.url);
const anchors = [
  process.env.DSH_INSTALL_DIR,
  process.resourcesPath && join(process.resourcesPath, "app.asar", "dsh"),
  join(dirname(process.execPath), "resources", "app.asar", "dsh"),
].filter(Boolean);
export async function fromDsh(id) {
  for (const require of [...anchors.map(anchor => createRequire(join(anchor, "package.json"))), own]) {
    let target;
    try { target = require.resolve(id); }
    catch (error) { if (error?.code === "MODULE_NOT_FOUND") continue; throw error; }
    return import(pathToFileURL(target).href);
  }
  throw new Error(`Required DeepSeek Harness package is unavailable: ${id}`);
}
