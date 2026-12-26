import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveInside } from "../packages/adapter-core/src/index.ts";
import { loadCatalog } from "./catalog.ts";

// Create a local repository only. GitHub publication and Cloudflare connection
// require separate, explicit actions by the deployment owner.
export async function initRepo(id: string, parent: string) {
  const repositoryRoot = resolve(import.meta.dirname, "..");
  const project = (await loadCatalog({ repositoryRoot })).find(entry => entry.id === id);
  if (!project) throw new Error(`Unknown template: ${id}`);
  const source = await realpath(join(repositoryRoot, project.templateDirectory));
  const destination = resolve(parent, project.repositoryName);
  const metadata = JSON.parse(await readFile(join(source, "flareport.json"), "utf8"));
  // Never copy an entire working directory: it may contain local secrets or build output.
  const files = [...metadata.managedFiles, ".github/workflows/ci.yml", ".github/workflows/flareport-update.yml"];
  for (const file of files) {
    const path = resolveInside(source, file, "template file");
    if (path !== await realpath(path) || !(await lstat(path)).isFile() ||
        /(^|[\\/])(\.git|\.flareport|\.wrangler|node_modules|flareport\.user\.json|\.(?:env|dev\.vars)(?!\.example$))(?:[.\\/]|$)/i.test(file)) {
      throw new Error(`Unsafe template file: ${file}`);
    }
  }
  await mkdir(destination); // Refuse even an empty existing directory.
  for (const file of files) {
    const target = resolveInside(destination, file, "repository file");
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolveInside(source, file, "template file"), target, constants.COPYFILE_EXCL);
  }
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: destination });
  return destination;
}

if (import.meta.main) {
  const [id, parent = "..", ...extra] = process.argv.slice(2);
  try {
    if (!id || extra.length) throw new Error("Usage: npm run init:repo -- <template-id> [existing-parent-directory]");
    const destination = await initRepo(id, parent);
    console.log(`Local repository: ${destination}\nReview and commit before publishing. No remote resources created.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
