import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../src/catalog.ts";
import { runCli } from "../src/cli.ts";
import { initRepo } from "../src/init-repo.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("new repositories separate Git names from Cloudflare names and never overwrite a deployment", async t => {
  const parent = await mkdtemp(resolve(tmpdir(), "fp-init-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(initRepo("../other", parent), /Unknown template/);
  for (const { id } of await loadCatalog({ repositoryRoot })) {
    const cwd = await initRepo(id, parent);
    assert.equal(cwd, resolve(parent, `flareport-${id}`));
    assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).trim(), "main");
    assert.equal(execFileSync("git", ["remote"], { cwd, encoding: "utf8" }), "");
    const config = JSON.parse(await readFile(resolve(cwd, "wrangler.jsonc"), "utf8"));
    assert.equal(config.name, id);
    const files = await readdir(cwd, { recursive: true });
    assert.ok(files.includes("worker.mjs") && files.includes(".dev.vars.example"));
    assert.ok(!files.includes(".dev.vars") && !files.includes(".flareport") && !files.includes(".wrangler"));
    await assert.rejects(initRepo(id, parent), { code: "EEXIST" });
  }
});

test("future adapters cannot silently reintroduce prefixed Cloudflare names", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "fp-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "nodewarden";
  await cp(resolve(repositoryRoot, "adapters", id), resolve(root, "adapters", id), { recursive: true });
  const template = resolve(root, "templates", id);
  await mkdir(template, { recursive: true });
  const config = resolve(template, "wrangler.jsonc");
  await cp(resolve(repositoryRoot, "templates", id, "package.json"), resolve(template, "package.json"));
  const original = JSON.parse(await readFile(resolve(repositoryRoot, "templates", id, "wrangler.jsonc"), "utf8"));
  for (const change of [{ name: "flareport-nodewarden" },
    { d1_databases: [{ binding: "DB", database_name: "nodewarden-db" }] },
    { r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: "nodewarden-attachments" }] }]) {
    await writeFile(config, JSON.stringify({ ...original, ...change }));
    await assert.rejects(loadCatalog({ repositoryRoot: root }), /expected package|must default/);
  }
});

test("loads the original projects and validates naming and deploy URLs for every entry", async () => {
  const catalog = await loadCatalog({ repositoryRoot, publicRepository: "https://github.com/example/flareport" });
  for (const id of ["nodewarden", "open-connector"]) assert.ok(catalog.some(entry => entry.id === id));
  for (const entry of catalog) {
    assert.equal(entry.lock.adapter.id, entry.id);
    assert.equal(entry.repositoryName, `flareport-${entry.id}`);
    assert.equal(entry.workerName, entry.id);
    assert.match(entry.deployUrl, /^https:\/\/deploy\.workers\.cloudflare\.com\/\?url=/);
    assert.match(decodeURIComponent(entry.deployUrl), new RegExp(`/templates/${entry.id}$`));
  }
});

test("CLI validates the integrated catalog", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(["validate", repositoryRoot], {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  assert.equal(code, 0);
  assert.deepEqual(stderr, []);
  assert.match(stdout.join("\n"), /Validated [1-9]\d* adapters/);
});
