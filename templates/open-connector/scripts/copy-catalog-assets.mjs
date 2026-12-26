import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const upstreamDirectory = resolve(process.cwd(), ".flareport/upstream");
// The upstream CLI owns provider selection and registry/asset consistency checks.
execFileSync(process.execPath, ["scripts/copy-catalog-assets.ts"], {
  cwd: upstreamDirectory,
  stdio: "inherit",
});
