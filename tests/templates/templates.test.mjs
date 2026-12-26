import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { readLock, readManifest, validateLock } from "../../packages/adapter-core/src/index.ts";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const templateRoot = resolve(repositoryRoot, "templates");
const adapterRoot = resolve(repositoryRoot, "adapters");
const ids = (await readdir(adapterRoot, { withFileTypes: true }))
  .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

const officialActionPins = {
  "actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/setup-node": "820762786026740c76f36085b0efc47a31fe5020",
  "actions/upload-artifact": "043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
  "actions/download-artifact": "3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
};

test("official actions use the reviewed Node 24-capable immutable releases", async () => {
  const workflowFiles = [
    resolve(repositoryRoot, ".github/workflows/ci.yml"),
    resolve(repositoryRoot, ".github/workflows/upstream-sync.yml"),
    resolve(repositoryRoot, ".github/workflows/upstream-project.yml"),
    ...ids.flatMap((id) => [
      resolve(templateRoot, id, ".github/workflows/ci.yml"),
      resolve(templateRoot, id, ".github/workflows/flareport-update.yml"),
    ]),
  ];
  let references = 0;
  for (const workflowFile of workflowFiles) {
    const workflow = await readFile(workflowFile, "utf8");
    for (const match of workflow.matchAll(/uses:\s+(actions\/(?:checkout|setup-node|upload-artifact|download-artifact))@([0-9a-f]{40})/g)) {
      references += 1;
      assert.equal(match[2], officialActionPins[match[1]], `${workflowFile} has a stale ${match[1]} pin`);
    }
  }
  assert.ok(references >= 10, "expected all central and template workflow action references");
});

test("each adapter has a standalone template and vice versa", async () => {
  const directories = (await readdir(templateRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(directories, ids);
});

for (const id of ids) {
  test(`${id} build schedule override preserves resources and rejects unsafe values before deployment`, async t => {
    const root = await mkdtemp(resolve(tmpdir(), "flareport-schedule-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(resolve(root, "scripts"));
    for (const file of ["scripts/schedule.mjs", "wrangler.jsonc"]) {
      await copyFile(resolve(templateRoot, id, file), resolve(root, file));
    }
    const pkg = await readJson(resolve(templateRoot, id, "package.json"));
    assert.match(pkg.scripts.deploy, /^node scripts\/schedule\.mjs --build && /);
    const read = () => readJson(resolve(root, "wrangler.jsonc"));
    const original = await read();
    const build = value => execFileSync(process.execPath, ["scripts/schedule.mjs", "--build"], {
      cwd: root, stdio: "pipe", env: value === undefined ? {} : { FLAREPORT_BUILD_SCHEDULE: value },
    });
    build(undefined);
    assert.deepEqual(await read(), original);
    build("shared:FP_JOB_CANARY");
    const shared = await read();
    assert.deepEqual(shared, { ...original, triggers: { crons: [] }, vars: { FLAREPORT_SCHEDULE: "shared:FP_JOB_CANARY" } });
    for (const bad of ["", "shared", "shared:DB", "shared:FP_JOB_APP:extra", "disabled:FP_JOB_APP"]) {
      assert.throws(() => build(bad));
    }
    assert.deepEqual(await read(), shared);
    build("disabled");
    assert.deepEqual((await read()).triggers.crons, []);
    build("native");
    assert.deepEqual((await read()).triggers.crons, original.triggers.crons);
  });

  test(`${id} is a standalone, locked Deploy Button root`, async () => {
    const root = resolve(templateRoot, id);
    const required = [
      ".dev.vars.example",
      ".github/scripts/flareport-update.mjs",
      ".github/workflows/ci.yml",
      ".github/workflows/flareport-update.yml",
      ".gitignore",
      "README.md",
      "UPSTREAM.md",
      "flareport.json",
      "flareport.user.example.json",
      "package.json",
      "scripts/prepare-upstream.mjs",
      "scripts/validate-cloudflare.mjs",
      "tests/prepare-upstream.test.mjs",
      "tests/update-security.test.mjs",
      "upstream.lock.json",
      "wrangler.jsonc",
    ];
    await Promise.all(required.map((path) => access(resolve(root, path))));

    const [metadata, lock, adapter, adapterLock, packageJson, wrangler, readme, workflow, validationWorkflow, updater, gitignore, vars] =
      await Promise.all([
        readJson(resolve(root, "flareport.json")),
        readJson(resolve(root, "upstream.lock.json")),
        readManifest(resolve(adapterRoot, id, "manifest.json")),
        readManifest(resolve(adapterRoot, id, "manifest.json")).then((manifest) => readLock(resolve(adapterRoot, id, "upstream.lock.json"), manifest)),
        readJson(resolve(root, "package.json")),
        readFile(resolve(root, "wrangler.jsonc"), "utf8").then(JSON.parse),
        readFile(resolve(root, "README.md"), "utf8"),
        readFile(resolve(root, ".github/workflows/flareport-update.yml"), "utf8"),
        readFile(resolve(root, ".github/workflows/ci.yml"), "utf8"),
        readFile(resolve(root, ".github/scripts/flareport-update.mjs"), "utf8"),
        readFile(resolve(root, ".gitignore"), "utf8"),
        readFile(resolve(root, ".dev.vars.example"), "utf8"),
      ]);

    const validatedTemplateLock = validateLock(lock, adapter);
    assert.equal(metadata.schemaVersion, 1);
    assert.deepEqual(metadata.adapter, lock.adapter);
    assert.deepEqual(validatedTemplateLock.adapter, adapterLock.adapter);
    assert.deepEqual(validatedTemplateLock.upstream, adapterLock.upstream);
    assert.equal(validatedTemplateLock.generatedAt, adapterLock.generatedAt);
    assert.equal(metadata.adapter.id, adapter.id);
    assert.equal(metadata.adapter.version, adapter.adapterVersion);
    assert.equal(metadata.upstream.repository, adapter.upstream.repository);
    assert.equal(metadata.upstream.release, adapter.upstream.release);
    assert.equal(metadata.upstream.commit, adapter.upstream.commit);
    assert.equal(metadata.upstream.archiveSha256, lock.upstream.archiveSha256);
    assert.deepEqual(metadata.upstream, {
      repository: adapterLock.upstream.repository,
      release: adapterLock.upstream.release,
      commit: adapterLock.upstream.commit,
      archiveSha256: adapterLock.upstream.archiveSha256,
    });
    assert.match(lock.upstream.commit, /^[0-9a-f]{40}$/);
    assert.match(lock.upstream.archiveSha256, /^[0-9a-f]{64}$/);
    assert.equal(lock.upstream.archiveUrl, `https://github.com/${lock.upstream.repository}/archive/${lock.upstream.commit}.tar.gz`);

    assert.equal(packageJson.private, true);
    assert.match(packageJson.scripts.build, /prepare:upstream/);
    assert.match(packageJson.scripts.deploy, /wrangler@\d+\.\d+\.\d+/);
    assert.equal(wrangler.main, "worker.mjs");
    const worker = await readFile(resolve(root, wrangler.main), "utf8");
    assert.match(worker, /import upstream from "\.\/\.flareport\/upstream\/src\//);
    assert.match(worker, /export class FlarePortMaintenance extends WorkerEntrypoint/);
    for (const path of ["worker.mjs", "scripts/schedule.mjs"]) assert.ok(metadata.managedFiles.includes(path));
    assert.equal(wrangler.keep_vars, true);
    assert.equal(packageJson.name, `flareport-${id}`);
    assert.equal(packageJson.version, adapter.adapterVersion);
    assert.equal(wrangler.name, id);
    for (const { name, type, resourceName } of adapter.cloudflare.bindings) {
      if (type !== "d1" && type !== "r2") continue;
      assert.equal(resourceName, id);
      if (type === "d1") {
        const database = wrangler.d1_databases.find(binding => binding.binding === name);
        assert.equal(database.database_name, id);
        assert.equal(database.database_id, undefined, "templates must not bind an existing user's database");
      } else {
        const bucket = wrangler.r2_buckets.find(binding => binding.binding === name);
        assert.equal(bucket.bucket_name, id);
      }
    }
    if (id === "nodewarden") {
      assert.equal(wrangler.assets.html_handling, "none", "WebAuthn connectors require exact .html paths without asset redirects");
    }
    assert.match(gitignore, /^\.flareport\/$/m);
    const checkedInSource = await readdir(resolve(root, "src")).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    assert.deepEqual(checkedInSource, [], "upstream source must not be checked in");

    const expectedUrl = `https://deploy.workers.cloudflare.com/?url=https://github.com/LJAYi/flareport/tree/main/templates/${id}`;
    assert.match(readme, /deploy\.workers\.cloudflare\.com\/button/);
    assert.ok(readme.includes(expectedUrl));
    assert.match(readme, /SHA-256/);
    assert.match(readme, /publishes a successful `Validate deployment` Check Run on the exact candidate commit/);
    assert.match(readme, /does not read or verify Branch Protection/);
    assert.match(readme, /GitHub Branch Protection and native auto-merge enforce/);
    assert.doesNotMatch(readme, /updater verifies (?:the |those )?(?:branch )?protections?/i);

    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /schedule:/);
    assert.match(workflow, /contents: write/);
    assert.match(workflow, /checks: write/);
    assert.match(workflow, /pull-requests: write/);
    assert.match(workflow, /secrets\.GITHUB_TOKEN/);
    assert.match(workflow, /persist-credentials: false/g);
    assert.match(workflow, /actions\/upload-artifact@[0-9a-f]{40}/);
    assert.match(workflow, /actions\/download-artifact@[0-9a-f]{40}/);
    assert.ok(workflow.indexOf("Seal candidate") < workflow.indexOf("build untrusted pinned upstream"));
    assert.ok(workflow.indexOf("propose:") < workflow.indexOf("GITHUB_TOKEN:"));
    if (id === "open-connector") {
      const commands = ["prepare:upstream", "patch:upstream", "install:upstream", "build:upstream"];
      const positions = commands.map(command => workflow.indexOf(`npm run ${command} --prefix .flareport-update/candidate`));
      assert.ok(positions.every(position => position >= 0));
      assert.deepEqual(positions, [...positions].sort((a, b) => a - b), "candidate validation must apply the overlay before installing or building");
      assert.match(workflow, /run: npm run validate:cloudflare/);
      assert.doesNotMatch(workflow, /wrangler@4\.114\.0/);
    }
    assert.doesNotMatch(workflow, /pull_request(?:_target)?:/);
    assert.match(validationWorkflow, /pull_request:/);
    assert.match(validationWorkflow, /contents: read/);
    assert.match(validationWorkflow, /persist-credentials: false/);
    assert.match(validationWorkflow, /npm run build/);
    assert.match(validationWorkflow, /npm run validate:cloudflare/);
    assert.doesNotMatch(validationWorkflow, /contents: write|pull-requests: write|secrets\.GITHUB_TOKEN/);
    assert.match(updater, /commits\/\$\{encodeURIComponent\(sourceRef\)\}/);
    assert.match(updater, /sourceCommit/);
    assert.match(updater, /Candidate artifact hash does not match/);
    assert.match(updater, /Sealed candidate SHA-256/);
    assert.match(updater, /Applied managed-tree SHA-256/);
    assert.match(updater, /\/check-runs/);
    assert.match(updater, /head_sha: commit\.sha/);
    assert.match(updater, /enablePullRequestAutoMerge/);
    assert.match(updater, /GitHub will enforce the repository's branch protection rules/);
    assert.match(updater, /flareport\.user\.json/);
    assert.match(updater, /user-owned and cannot be centrally managed/);
    assert.match(updater, /Existing update PR lacks the FlarePort ownership marker/);
    assert.match(updater, /pulls\/\$\{pulls\[0\]\.number\}\/files/);
    assert.ok(updater.indexOf("assertOwnedUpdateBranch({ existingRef") < updater.lastIndexOf("force: true"));
    assert.match(updater, /localMetadata\.management\.autoMergeAllowed === true && nextMetadata\.management\.autoMergeAllowed === true/);
    assert.doesNotMatch(updater, /execFile|spawn\(|git config|http\.proxy|https\.proxy/);
    assert.doesNotMatch(updater, /console\.log\([^\n]*process\.env/);

    for (const path of metadata.managedFiles) {
      assert.ok(!path.startsWith("/") && !path.split("/").includes(".."), `unsafe managed path ${path}`);
      await access(resolve(root, path));
    }
    assert.equal(metadata.managedFiles.includes("flareport.user.json"), false);
    assert.equal(metadata.managedFiles.some((path) => path.startsWith(".github/workflows/")), false);
    assert.equal(metadata.management.autoMergeAllowed, true);
    assert.match(vars, /replace-with-/);
    assert.doesNotMatch(vars, /(?:sk-|ghp_|github_pat_)[A-Za-z0-9_]+/);
  });
}
