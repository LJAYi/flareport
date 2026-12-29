import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareTemplateRelease, publishTemplateRelease } from "../src/template-release.ts";
import { artifactDigest, VERSION_FILES } from "../apps/github-bot/src/index.ts";
import { activateRelease, latestAutomaticReleases, versionFilesForRepository } from "../apps/github-bot/src/release.ts";
import { UpdateOrchestrator } from "../apps/github-bot/src/orchestrator.ts";
import { GitHubClient, type UpdatePullRequestInput, type CheckRun, type UpdatePull } from "../apps/github-bot/src/github.ts";
import { MemoryStateStore } from "../apps/github-bot/src/store.ts";
import { createWorker } from "../apps/github-bot/src/worker.ts";
import { hmacSha256 } from "../apps/github-bot/src/crypto.ts";
import { planUpdate } from "../apps/github-bot/src/update-plan.ts";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const env = { ADMIN_TOKEN: "test-admin", ARTIFACT_TOKEN: "test-publisher", WEBHOOK_SECRET: "test-hook", APP_ID: "1234" };
const base = "b".repeat(40), head = "c".repeat(40), merged = "d".repeat(40);

async function fixture(template = "nodewarden") {
  const artifact = await prepareTemplateRelease(root, template);
  const metadata = JSON.parse(artifact.files.find(file => file.path === "flareport.json")!.content);
  const pkg = JSON.parse(artifact.files.find(file => file.path === "package.json")!.content);
  metadata.adapter.version = pkg.version = "0.1.0";
  metadata.management.autoMergeAllowed = false;
  metadata.management.sourceRef = "user-selected-ref";
  pkg.description = "personal setting";
  const store = new MemoryStateStore();
  const calls: UpdatePullRequestInput[] = [];
  const checks: CheckRun[] = [];
  const pulls = new Map<string, UpdatePull>();
  const client = {
    async getRepository() { return { default_branch: "main", allow_auto_merge: false }; },
    async getBranch() { return { protected: false, commit: { sha: base } }; },
    async readJsonFile(_owner: string, _repo: string, path: string, sha: string) {
      assert.equal(sha, base);
      return structuredClone(path === "flareport.json" ? metadata : pkg);
    },
    async createUpdatePullRequest(input: UpdatePullRequestInput) {
      calls.push(input);
      const pull: UpdatePull = { number: calls.length, node_id: `PR_${calls.length}`, html_url: `https://github.test/${input.repo}/pull/${calls.length}`,
        state: "open", draft: false, merged: false, merge_commit_sha: null, mergeable_state: "clean",
        head: { sha: head, ref: input.branch, repo: { full_name: `${input.owner}/${input.repo}` } },
        base: { sha: base, ref: "main", repo: { full_name: `${input.owner}/${input.repo}` } } };
      pulls.set(input.repo, pull);
      return { ...pull, headSha: head };
    },
    async publishArtifactCheck() {},
    async getPull(_owner: string, repo: string) { return structuredClone(pulls.get(repo)!); },
    async getCheck(_owner: string, _repo: string, id: number) { return structuredClone(checks.find(check => check.id === id)!); },
    async pullsForCommit(_owner: string, repo: string) { return [{ number: pulls.get(repo)!.number }]; },
    async checksForCommit() { return []; },
    async mergeExactPull() { throw new Error("A test must never merge without opt-in"); },
  } as unknown as GitHubClient;
  const clients = { async forInstallation(id: number) { assert.equal(id, 42); return client; } };
  const worker = createWorker(store, { githubClientFactory: clients });
  const fetcher: typeof fetch = async (url, init) => worker.fetch(new Request(url, init), env);
  await store.putInstallation({ installationId: 42, account: "octo", active: true, updatedAt: new Date().toISOString() });
  async function register(repo: string, channel: "canary" | "early" | "stable", mode: "manual" | "staged-auto" = "staged-auto") {
    await store.putRepository({ owner: "octo", repo, template: artifact.template, installationId: 42, channel, mode, enabled: true,
      deploymentCheck: `Workers Builds: ${repo}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  return { artifact, metadata, pkg, store, calls, checks, pulls, client, clients, worker, fetcher, register };
}

async function legacySchedule() {
  const f = await fixture();
  // Freeze the reviewed transition even after the public template advances.
  const commit = "a95df3af6a73d6288dbe7c89d51f3bcc55ea0978";
  f.artifact.version = "0.1.10";
  f.artifact.upstreamCommit = commit;
  for (const file of f.artifact.files) {
    if (!file.path.endsWith(".json")) continue;
    const data = JSON.parse(file.content);
    if (data.adapter) {
      data.adapter.version = f.artifact.version;
      data.upstream.commit = commit;
      if (data.upstream.archiveUrl) data.upstream.archiveUrl = "https://github.com/shuaiplus/nodewarden/archive/" + commit + ".tar.gz";
    } else {
      data.version = f.artifact.version;
      data.scripts.deploy = "node scripts/schedule.mjs --build && npx --yes wrangler@4.114.0 deploy";
      data.scripts.schedule = "node scripts/schedule.mjs";
    }
    file.content = JSON.stringify(data);
  }
  f.metadata.upstream.commit = commit;
  f.metadata.adapter.version = f.pkg.version = "0.1.8";
  f.metadata.managedFiles = ["package.json", "scripts/prepare-upstream.mjs"];
  f.pkg.scripts.deploy = "npx --yes wrangler@4.114.0 deploy";
  delete f.pkg.scripts.schedule;
  const lock = JSON.parse(f.artifact.files.find(file => file.path === "upstream.lock.json")!.content);
  lock.adapter.version = "0.1.8";
  const read = f.client.readJsonFile.bind(f.client);
  f.client.readJsonFile = async (...args) => args[2] === "upstream.lock.json" ? lock : read(...args);
  f.client.reviewConflict = async (_owner, _repo, _base, sha, _paths, additions) => {
    assert.equal(sha, base);
    assert.deepEqual(additions, ["scripts/schedule.mjs"]);
    return undefined;
  };
  await f.register("canary", "canary");
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  return { ...f, lock, bot: new UpdateOrchestrator(f.store, f.clients) };
}

test("NodeWarden schedule adoption is one review-only PR, with a runnable, non-mutating default build", async t => {
  const f = await legacySchedule();
  let manualCheck = false;
  f.client.publishArtifactCheck = async (_owner, _repo, _head, _id, manual) => { manualCheck = manual === true; };
  assert.equal((await f.bot.dispatchReleases())[0]?.reason, "template-review-required");
  assert.equal((await f.bot.dispatchReleases())[0]?.reason, "already-dispatched");
  assert.equal(f.calls.length, 1);
  const pr = f.calls[0]!;
  assert.ok(pr.draft && manualCheck);
  assert.match(pr.body, /FLAREPORT_BUILD_SCHEDULE/);
  assert.doesNotMatch(pr.body, /Version-only update/);
  assert.equal((await f.store.getDispatchByPull("octo/canary", 1))?.reviewRequired, "template");
  const files = new Map(pr.files.map(file => [file.path, file.content]));
  assert.deepEqual([...files.keys()].sort(), ["flareport.json", "package.json", "scripts/schedule.mjs", "upstream.lock.json"]);
  const metadata = JSON.parse(files.get("flareport.json")!);
  assert.deepEqual(metadata.management, f.metadata.management);
  assert.deepEqual(metadata.managedFiles, [...f.metadata.managedFiles, "scripts/schedule.mjs"]);
  const pkg = JSON.parse(files.get("package.json")!);
  assert.equal(pkg.description, f.pkg.description);
  assert.equal(pkg.version, "0.1.10");
  assert.equal(pkg.scripts.deploy, "node scripts/schedule.mjs --build && " + f.pkg.scripts.deploy);
  const cwd = await mkdtemp(resolve(tmpdir(), "flareport-schedule-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(resolve(cwd, "scripts"));
  await writeFile(resolve(cwd, "scripts/schedule.mjs"), files.get("scripts/schedule.mjs")!);
  const config = resolve(cwd, "wrangler.jsonc");
  const original = JSON.stringify({ name: "custom", vars: { keep: 42 }, triggers: { crons: [] } });
  await writeFile(config, original);
  const build = (mode?: string) => execFileSync(process.execPath, ["scripts/schedule.mjs", "--build"], {
    cwd, stdio: "pipe", env: mode ? { FLAREPORT_BUILD_SCHEDULE: mode } : {},
  });
  build();
  assert.throws(() => build("shared:FP_JOB_TEST"), /RPC worker migration/);
  assert.equal(await readFile(config, "utf8"), original);
  build("native");
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
    name: "custom", vars: { keep: 42, FLAREPORT_SCHEDULE: "native" }, triggers: { crons: ["*/5 * * * *"] },
  });
});

test("custom wiring, lock edits, an occupied path or a pending adaptation never write a branch", async () => {
  const f = await legacySchedule();
  const skip = async (reason: string) => {
    assert.equal((await f.bot.dispatchReleases())[0]?.reason, reason);
    assert.equal(f.calls.length, 0);
  };
  const deploy = f.pkg.scripts.deploy;
  f.pkg.scripts.deploy = "npm run custom";
  await skip("manual-migration-required:scripts");
  f.pkg.scripts.deploy = deploy;
  f.pkg.dependencies = { local: "1.0.0" };
  await skip("manual-migration-required:scripts,dependencies");
  delete f.pkg.dependencies;
  f.pkg.cloudflare.bindings.EXTRA = { description: "local resource" };
  await skip("manual-migration-required:cloudflare.bindings,scripts");
  delete f.pkg.cloudflare.bindings.EXTRA;
  f.lock.custom = true;
  await skip("manual-migration-required:upstream.lock.json");
  delete f.lock.custom;
  for (const reason of ["existing-file:scripts/schedule.mjs", "pending-review-pr:6"]) {
    f.client.reviewConflict = async () => reason;
    await skip(reason);
  }
  f.client.reviewConflict = async () => {
    await f.store.putInstallation({ installationId: 42, account: "octo", active: false, updatedAt: "now" });
    return undefined;
  };
  await skip("dispatch-policy-changed");
});

test("binding descriptions stay local, while a missing binding blocks even a version-only update", async () => {
  const f = await fixture();
  f.pkg.cloudflare.bindings.DB.description = "My database";
  const plan = planUpdate(f.artifact, f.metadata, f.pkg);
  assert.equal(plan.kind, "version");
  assert.equal(JSON.parse(plan.files.find(file => file.path === "package.json")!.content).cloudflare.bindings.DB.description, "My database");
  delete f.pkg.cloudflare.bindings.DB;
  assert.deepEqual(planUpdate(f.artifact, f.metadata, f.pkg), { kind: "skip", reason: "manual-migration-required:cloudflare.bindings" });
  assert.throws(() => versionFilesForRepository(f.artifact, f.metadata, f.pkg), /cloudflare\.bindings/);
});

test("OpenConnector requires a D1 review on upgrade, not when already current", async () => {
  const f = await fixture("open-connector");
  await f.register("canary", "canary");
  f.client.reviewConflict = async () => undefined;
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  await f.worker.scheduled({}, { ...env, AUTO_DISPATCH_ENABLED: "true" });
  assert.equal(f.calls[0]?.draft, true);
  assert.match(f.calls[0]!.body, /back up D1/);
  assert.deepEqual(f.calls[0]!.files.map(file => file.path), [...VERSION_FILES]);
  assert.equal((await f.store.getDispatchByPull("octo/canary", 1))?.reviewRequired, "high-risk");
  f.metadata.adapter.version = f.artifact.version;
  assert.deepEqual(planUpdate(f.artifact, f.metadata, f.pkg), { kind: "skip", reason: "already-current-or-ahead" });
});

test("both public templates produce deterministic version-only release artifacts", async () => {
  for (const id of ["nodewarden", "open-connector"]) {
    const artifact = await prepareTemplateRelease(root, id);
    assert.deepEqual(artifact.files.map(file => file.path), [...VERSION_FILES]);
    assert.equal(await artifactDigest(artifact), await artifactDigest(await prepareTemplateRelease(root, id)));
    assert.ok(!artifact.files.some(file => /wrangler|\.github|\.env|\.dev.vars|flareport.user/.test(file.path)));
  }
  await assert.rejects(prepareTemplateRelease(root, "../nodewarden"));
});

test("version patch preserves local policy and package settings; mismatches and downgrades fail closed", async () => {
  const f = await fixture();
  const files = versionFilesForRepository(f.artifact, f.metadata, f.pkg)!;
  const metadata = JSON.parse(files.find(file => file.path === "flareport.json")!.content);
  assert.equal(metadata.management.autoMergeAllowed, false);
  assert.equal(metadata.management.sourceRef, "user-selected-ref");
  assert.equal(JSON.parse(files.find(file => file.path === "package.json")!.content).description, "personal setting");
  assert.equal(metadata.adapter.version, f.artifact.version);
  assert.equal(versionFilesForRepository(f.artifact, metadata, f.pkg), undefined);
  assert.equal(versionFilesForRepository(f.artifact, { ...f.metadata, adapter: { id: "nodewarden", version: "99.0.0" } }, f.pkg), undefined);
  assert.throws(() => versionFilesForRepository(f.artifact, f.metadata, { ...f.pkg, scripts: { build: "changed" } }), /manual migration/);
  assert.throws(() => versionFilesForRepository(f.artifact, { ...f.metadata, adapter: { id: "wrong", version: "0.1.0" } }, f.pkg));
});

test("OpenConnector's rebased overlay cannot ship to a 0.1.7 deployment as a version-only update", async () => {
  const artifact = await prepareTemplateRelease(root, "open-connector");
  const metadata = JSON.parse(artifact.files.find(file => file.path === "flareport.json")!.content);
  const pkg = JSON.parse(artifact.files.find(file => file.path === "package.json")!.content);
  metadata.adapter.version = pkg.version = "0.1.7";
  metadata.upstream.commit = "d3ecfdd8bed43ee83f04bf04ec69fb50e25ddc62";
  pkg.scripts["test:upstream"] = "npm test --prefix .flareport/upstream -- scripts/copy-catalog-assets.test.ts src/server/cloudflare/bundled-catalog.test.ts src/server/cloudflare.test.ts";
  assert.throws(() => versionFilesForRepository(artifact, metadata, pkg), /Adapter wiring changed \(scripts\); manual migration required/);
});

test("OpenConnector v1.13's overlay cannot ship to a 0.1.8 deployment as a version-only update", async () => {
  const artifact = await prepareTemplateRelease(root, "open-connector");
  const metadata = JSON.parse(artifact.files.find(file => file.path === "flareport.json")!.content);
  const pkg = JSON.parse(artifact.files.find(file => file.path === "package.json")!.content);
  metadata.adapter.version = pkg.version = "0.1.8";
  metadata.upstream.commit = "3d673b103d5c14b4ade6b8fc4802fcbdafe62091";
  pkg.scripts["test:upstream"] = "npm test --prefix .flareport/upstream -- scripts/copy-catalog-assets.test.ts src/server/cloudflare/bundled-catalog.test.ts src/server/cloudflare/catalog-assets.test.ts src/server/cloudflare.test.ts";
  assert.throws(() => versionFilesForRepository(artifact, metadata, pkg), /Adapter wiring changed \(scripts\); manual migration required/);
});

test("the flareport binding supersedes the old publisher on both routes and grants no admin access", async () => {
  const f = await fixture();
  const rotated = { ...env, flareport: "new-test-publisher" };
  const send: typeof fetch = async (url, init) => f.worker.fetch(new Request(url, init), rotated);
  await assert.rejects(publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, send), /401/);
  const artifactId = await publishTemplateRelease(f.artifact, "https://bot.test", rotated.flareport, send);
  const release = "https://bot.test/api/releases/nodewarden/" + f.artifact.version;
  assert.equal((await send(release, { method: "PUT", headers: { authorization: "Bearer " + env.ARTIFACT_TOKEN },
    body: JSON.stringify({ artifactId }) })).status, 401);
  assert.equal((await send("https://bot.test/api/installations/42", {
    headers: { authorization: "Bearer " + rotated.flareport },
  })).status, 401);
});

test("publisher authentication is separate, retries preserve a pause, and unsafe/stale releases cannot activate", async () => {
  const f = await fixture();
  await assert.rejects(publishTemplateRelease(f.artifact, "https://bot.test", env.ADMIN_TOKEN, f.fetcher), /401/);
  const id = await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  assert.equal((await f.worker.fetch(new Request(`https://bot.test/api/releases/nodewarden/${f.artifact.version}`, {
    method: "PUT", headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body: JSON.stringify({ artifactId: id }),
  }), env)).status, 401);
  const release = (await f.store.getRollout("nodewarden", f.artifact.version))!;
  assert.equal(release.automaticDispatch, true);
  await f.store.putRollout({ ...release, phase: "paused", pausedReason: "test" });
  assert.equal(await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher), id);
  assert.equal((await f.store.getRollout("nodewarden", f.artifact.version))!.phase, "paused");
  await assert.rejects(publishTemplateRelease({ ...f.artifact, releaseNotes: "Different bytes, same adapter version" },
    "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher), /409/);
  assert.equal((await f.store.getRollout("nodewarden", f.artifact.version))!.artifactId, id);
  const unsafe = { ...f.artifact, files: [...f.artifact.files, { path: "wrangler.jsonc", content: "{}" }] };
  await f.store.putArtifact({ ...unsafe, id: "f".repeat(64), contentHash: "f".repeat(64), createdAt: new Date().toISOString() });
  await assert.rejects(activateRelease(f.store, "f".repeat(64)), /four version files/);
  await f.store.putRollout({ ...release, version: "99.0.0", phase: "paused", artifactId: "e".repeat(64) });
  await assert.rejects(activateRelease(f.store, id), /stale/);
  assert.equal(latestAutomaticReleases(await f.store.listRollouts()).get("nodewarden")!.version, "99.0.0");
  for (const origin of ["http://bot.test", "https://token@bot.test", "https://bot.test/path"]) {
    await assert.rejects(publishTemplateRelease(f.artifact, origin, env.ARTIFACT_TOKEN, f.fetcher), /HTTPS origin/);
  }
});

test("scheduled dispatch is opt-in, obeys cohorts, is idempotent and isolates repository failures", async () => {
  const f = await fixture();
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  await f.register("broken", "canary"); await f.register("canary", "canary"); await f.register("stable", "stable"); await f.register("manual", "stable", "manual");
  const read = f.client.readJsonFile.bind(f.client);
  f.client.readJsonFile = async (...args) => { if (args[1] === "broken") throw new Error("Repository unavailable"); return read(...args); };
  await f.worker.scheduled({}, env);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.worker.scheduled({}, { ...env, AUTO_DISPATCH_ENABLED: "true" }), /repository failures/);
  assert.deepEqual(f.calls.map(call => call.repo), ["canary", "manual"]);
  for (const call of f.calls) { assert.equal(call.expectedBaseSha, base); assert.deepEqual(call.files.map(file => file.path), [...VERSION_FILES]); }
  await assert.rejects(f.worker.scheduled({}, { ...env, AUTO_DISPATCH_ENABLED: "true" }), /repository failures/);
  assert.equal(f.calls.length, 2);
  const latest = (await f.store.getRollout("nodewarden", f.artifact.version))!;
  await f.store.putRollout({ ...latest, phase: "paused" });
  await f.register("later", "canary");
  await f.worker.scheduled({}, { ...env, AUTO_DISPATCH_ENABLED: "true" });
  assert.equal(f.calls.length, 2);
});

test("publication -> canary PR -> verified deployment -> next cohort PR works without enabling merges", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture();
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  await f.register("canary", "canary"); await f.register("early", "early"); await f.register("stable", "stable");
  const release = (await f.store.getRollout("nodewarden", f.artifact.version))!;
  const gate = { minimumSuccesses: 1, minimumEvents: 1, observationMs: 0, maximumFailureRate: 0 };
  await f.store.putRollout({ ...release, config: { ...release.config, canary: gate, early: gate } }); // Test-only thresholds.
  const enabled = { ...env, AUTO_DISPATCH_ENABLED: "true" };
  await f.worker.scheduled({}, enabled);
  assert.deepEqual(f.calls.map(call => call.repo), ["canary"]);
  for (const [index, repo] of ["canary", "early"].entries()) {
    t.mock.timers.tick(1000);
    Object.assign(f.pulls.get(repo)!, { merged: true, state: "closed", merge_commit_sha: merged });
    f.checks.push({ id: index + 1, name: `Workers Builds: ${repo}`, head_sha: merged,
      app: { id: 85455, slug: "cloudflare-workers-and-pages" }, status: "completed", conclusion: "success",
      started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
      output: { summary: "Version ID: 11111111-2222-4333-8444-555555555555" } });
    t.mock.timers.tick(1000);
    const body = JSON.stringify({ action: "completed", installation: { id: 42 }, repository: { name: repo, owner: { login: "octo" } }, check_run: { id: index + 1 } });
    assert.equal((await f.worker.fetch(new Request("https://bot.test/webhooks/github", { method: "POST", body,
      headers: { "x-github-event": "check_run", "x-hub-signature-256": `sha256=${await hmacSha256(env.WEBHOOK_SECRET, body)}` } }), env)).status, 202);
    t.mock.timers.tick(1000);
    await f.worker.scheduled({}, enabled);
  }
  assert.equal((await f.store.getRollout("nodewarden", f.artifact.version))!.phase, "stable");
  assert.deepEqual(f.calls.map(call => call.repo), ["canary", "early", "stable"]);
  assert.equal((await f.store.listVerifiedDeployments("nodewarden", f.artifact.version)).length, 2);
});

test("HTTP scheduler shares dispatch gates, reports failures, and retries without duplicate PRs", async () => {
  const f = await fixture();
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  await f.register("canary", "canary", "manual");
  const tick = (enabled = false) => f.worker.fetch(new Request("https://bot.test/api/scheduler/reconcile", {
    method: "POST", headers: { authorization: "Bearer scheduler-secret", "x-flareport-trigger": "manual" },
    // Caller input cannot change server-owned policy.
    body: JSON.stringify({ AUTO_DISPATCH_ENABLED: "true", autoMerge: true }),
  }), { ...env, SCHEDULER_TOKEN: "scheduler-secret", SCHEDULER_MODE: "manual", AUTO_DISPATCH_ENABLED: String(enabled) });
  assert.equal((await tick()).status, 200);
  assert.equal(f.calls.length, 0);
  assert.equal((await tick(true)).status, 200);
  assert.equal((await tick(true)).status, 200);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.store.getRepository("octo", "canary"))!.mode, "manual");

  const read = f.client.getPull;
  f.client.getPull = async () => { throw new Error("Provider unavailable"); };
  await f.register("later", "canary", "manual");
  const failed = await tick(true);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { ok: false, reconciliationFailures: 1, dispatchFailures: 0, automaticDispatchEnabled: true });
  assert.equal(f.calls.length, 1, "do not dispatch after incomplete reconciliation");
  f.client.getPull = read;
  assert.equal((await tick(true)).status, 200);
  assert.equal(f.calls.length, 2);

  await f.register("broken", "canary");
  f.client.readJsonFile = async () => { throw new Error("Provider unavailable"); };
  const dispatchFailure = await tick(true);
  assert.equal(dispatchFailure.status, 502);
  assert.deepEqual(await dispatchFailure.json(), { ok: false, reconciliationFailures: 0, dispatchFailures: 1, automaticDispatchEnabled: true });
  assert.equal(f.calls.length, 2);
});

test("base movement, disabled installations and late policy changes cannot write update branches", async () => {
  const client = new GitHubClient({ async rest<T>(method: string) { assert.equal(method, "GET"); return { object: { sha: "f".repeat(40) } } as T; },
    async graphql<T>(): Promise<T> { throw new Error("Unexpected call"); } });
  await assert.rejects(client.createUpdatePullRequest({ owner: "octo", repo: "app", base: "main", expectedBaseSha: base,
    branch: "flareport/test", title: "test", body: "", files: [] }), /Base changed/);
  const f = await fixture(); await f.register("canary", "canary");
  await publishTemplateRelease(f.artifact, "https://bot.test", env.ARTIFACT_TOKEN, f.fetcher);
  const read = f.client.readJsonFile.bind(f.client);
  f.client.readJsonFile = async (...args) => {
    await f.store.putInstallation({ installationId: 42, account: "octo", active: false, updatedAt: new Date().toISOString() });
    return read(...args);
  };
  const result = await new UpdateOrchestrator(f.store, f.clients).dispatchReleases();
  assert.equal(result[0]!.reason, "dispatch-policy-changed");
  assert.equal(f.calls.length, 0);
});

test("publication workflow validates first and publishes from a separate pinned checkout without upstream execution", async () => {
  const workflow = await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8");
  const publisher = workflow.slice(workflow.indexOf("  publish-bot-release:"));
  assert.match(publisher, /needs: \[repository, changed-templates, template-fixtures\]/);
  assert.match(publisher, /github.ref == 'refs\/heads\/main'/);
  assert.match(publisher, /FLAREPORT_BOT_PUBLISH_ENABLED == 'true'/);
  assert.match(publisher, /ref: \$\{\{ github.sha \}\}/);
  assert.match(publisher, /environment: flareport-publishing/);
  assert.match(publisher, /FLAREPORT_ARTIFACT_TOKEN: \$\{\{ secrets\.FLAREPORT \|\| secrets\.FLAREPORT_ARTIFACT_TOKEN \}\}/);
  assert.match(publisher, /persist-credentials: false/);
  assert.match(publisher, /src\/template-release.ts publish/);
  assert.doesNotMatch(publisher, /npm (?:ci|install|run)|contents: write|ADMIN_TOKEN|pull_request_target/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf("  publish-bot-release:")), /ARTIFACT_TOKEN|secrets\.FLAREPORT\b/);
});
