import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readLock, readManifest, type AdapterManifest, type UpstreamLock } from "../packages/adapter-core/src/index.ts";

export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  adapterVersion: string;
  upstream: AdapterManifest["upstream"];
  cloudflare: AdapterManifest["cloudflare"];
  defaultUpdates: AdapterManifest["updates"];
  lock: UpstreamLock;
  templateDirectory: string;
  repositoryName: string;
  workerName: string;
  deployUrl: string;
}

export interface LoadCatalogOptions {
  repositoryRoot: string;
  publicRepository?: string;
}

// Only validate public templates. An installed copy owns its resource names.
async function deploymentNames(directory: string, manifest: AdapterManifest) {
  const { id } = manifest;
  const repositoryName = `flareport-${id}`;
  const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  const config = JSON.parse(await readFile(join(directory, "wrangler.jsonc"), "utf8"));
  if (pkg.name !== repositoryName || config.name !== id) {
    throw new Error(`${id}: expected package ${repositoryName} and Worker ${id}`);
  }
  for (const [type, collection, field] of [
    ["d1", "d1_databases", "database_name"],
    ["r2", "r2_buckets", "bucket_name"],
  ] as const) {
    const bindings = manifest.cloudflare.bindings.filter(binding => binding.type === type);
    const resources: Record<string, unknown>[] = config[collection] ?? [];
    if (!Array.isArray(resources) || resources.length !== bindings.length) {
      throw new Error(`${id}: ${collection} must match the manifest bindings`);
    }
    for (const { name, resourceName } of bindings) {
      const resource = resources.find(item => item.binding === name);
      if (resourceName !== id || resource?.[field] !== id) {
        throw new Error(`${id}: ${name} must default to ${id} in the manifest and Wrangler`);
      }
    }
  }
  return { repositoryName, workerName: id };
}

export async function loadCatalog(options: LoadCatalogOptions): Promise<CatalogEntry[]> {
  const repositoryRoot = resolve(options.repositoryRoot);
  const adaptersRoot = join(repositoryRoot, "adapters");
  const templatesRoot = join(repositoryRoot, "templates");
  const publicRepository = options.publicRepository ?? "https://github.com/LJAYi/flareport";
  const adapterEntries = await readdir(adaptersRoot, { withFileTypes: true });
  const result: CatalogEntry[] = [];

  for (const directory of adapterEntries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const adapterDirectory = join(adaptersRoot, directory.name);
    const absoluteTemplateDirectory = join(templatesRoot, directory.name);
    const manifest = await readManifest(join(adapterDirectory, "manifest.json"));
    const lock = await readLock(join(adapterDirectory, "upstream.lock.json"), manifest);
    if (manifest.id !== directory.name) {
      throw new Error(`Adapter directory ${directory.name} does not match manifest id ${manifest.id}`);
    }
    const names = await deploymentNames(absoluteTemplateDirectory, manifest);
    const templateSourceUrl = `${publicRepository.replace(/\/$/, "")}/tree/main/templates/${manifest.id}`;
    result.push({
      id: manifest.id,
      ...names,
      name: manifest.name,
      description: manifest.description,
      adapterVersion: manifest.adapterVersion,
      upstream: manifest.upstream,
      cloudflare: manifest.cloudflare,
      defaultUpdates: manifest.updates,
      lock,
      templateDirectory: `templates/${manifest.id}`,
      deployUrl: `https://deploy.workers.cloudflare.com/?url=${encodeURIComponent(templateSourceUrl)}`,
    });
  }

  if (result.length === 0) throw new Error("Catalog contains no adapters");
  return result;
}
