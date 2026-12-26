// Run after both template dry-runs and the Bot dry-run. No production bindings.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const cli = require.resolve("wrangler", { paths: process.env.PATH.split(delimiter) });
const fromWrangler = createRequire(cli);
const { Miniflare, convertV4MiniflareOptions } = fromWrangler("miniflare");
const { unstable_splitSqlQuery } = require(cli);
const jobs = [
  { binding: "FP_JOB_CONNECT", template: "open-connector" },
  { binding: "FP_JOB_VAULT", template: "nodewarden" },
];
const secret = randomUUID();
const workers = [];
let mockedPush = 0;
let unexpectedRequests = 0;
function offline(request) {
  if (request.url === "https://api.bitwarden.com/installations" && request.method === "POST") {
    mockedPush++;
    return Response.json({ id: randomUUID(), key: randomUUID() });
  }
  unexpectedRequests++;
  return new Response(null, { status: 403 });
}
for (const { binding, template } of jobs) {
  const root = resolve("templates", template);
  const config = JSON.parse(await readFile(resolve(root, "wrangler.jsonc"), "utf8"));
  const { configureSchedule } = await import(new URL("../templates/" + template + "/scripts/schedule.mjs", import.meta.url));
  const shared = configureSchedule(config, "shared", binding);
  assert.deepEqual(shared.triggers.crons, []);
  workers.push({
    outboundService: offline,
    name: template, modules: true, scriptPath: resolve(root, ".wrangler-dry-run/worker.js"),
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    d1Databases: { DB: template }, r2Buckets: { [config.r2_buckets[0].binding]: template },
    durableObjects: Object.fromEntries((config.durable_objects?.bindings ?? []).map(b =>
      [b.name, { className: b.class_name, useSQLite: true }])),
    bindings: { ...shared.vars, JWT_SECRET: randomUUID(),
      OOMOL_CONNECT_ENCRYPTION_KEY: randomUUID(), OOMOL_CONNECT_ADMIN_TOKEN: randomUUID() },
  });
}
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
  outboundService: offline,
  name: "bot", modules: true, scriptPath: resolve("apps/github-bot/.wrangler/scheduler-test/worker.js"),
  compatibilityDate: "2026-08-01", compatibilityFlags: ["nodejs_compat"],
  bindings: { SHARED_JOBS: jobs, SCHEDULER_MODE: "manual", ADMIN_TOKEN: secret },
  d1Databases: { DB: "bot" },
  serviceBindings: Object.fromEntries(jobs.map(j => [j.binding, { name: j.template, entrypoint: "FlarePortMaintenance" }])),
}, ...workers] }));
try {
  const db = await mf.getD1Database("DB", "bot");
  await db.prepare(await readFile("apps/github-bot/migrations/0005_shared_scheduler.sql", "utf8")).run();
  const app = await mf.getD1Database("DB", "open-connector");
  const dir = "templates/open-connector/.flareport/upstream/migrations";
  for (const file of (await readdir(dir)).filter(f => f.endsWith(".sql")).sort()) {
    const sql = await readFile(resolve(dir, file), "utf8");
    for (const stmt of unstable_splitSqlQuery(sql)) await app.prepare(stmt).run();
  }
  const bot = await mf.getWorker("bot");
  const tick = { cron: "* * * * *", scheduledTime: Math.floor(Date.now() / 300000) * 300000 };
  const status = async () => {
    const response = await mf.dispatchFetch("https://local.test/api/scheduler/jobs", {
      headers: { authorization: "Bearer " + secret },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  for (let i = 0; i < 2; i++) {
    const result = await bot.scheduled(tick);
    const rows = await status();
    assert.equal(result.outcome, "ok");
    assert.deepEqual(rows.map(j => [j.binding, j.successes, j.failures]), jobs.map(j => [j.binding, 1, 0]));
  }
  const next = await bot.scheduled({ ...tick, scheduledTime: tick.scheduledTime + 60000 });
  assert.equal(next.outcome, "ok");
  assert.deepEqual((await status()).map(j => j.successes), [2, 1]);
  // Break the local OpenConnector schema. Its waitUntil rejection must propagate,
  // and NodeWarden must still finish its five-minute check.
  await app.prepare("DROP TABLE trigger_subscriptions").run();
  const failure = await bot.scheduled({ ...tick, scheduledTime: tick.scheduledTime + 300000 });
  assert.notEqual(failure.outcome, "ok");
  assert.deepEqual((await status()).map(j => [j.successes, j.failures]), [[2, 1], [2, 0]]);
  assert.equal(mockedPush, 1);
  assert.equal(unexpectedRequests, 0);
  console.log("Verified shared RPC, replay protection, cadence and isolated failure on empty local databases.");
} finally {
  await mf.dispose();
}
