import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { D1Database } from "../../apps/github-bot/src/d1-store.ts";
import { createWorker } from "../../apps/github-bot/src/worker.ts";
import { jobsFor } from "../../apps/github-bot/src/shared-scheduler.ts";
import { MemoryStateStore } from "../../apps/github-bot/src/store.ts";

function fixture(t: TestContext) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(readFileSync(new URL("../../apps/github-bot/migrations/0005_shared_scheduler.sql", import.meta.url), "utf8"));
  const DB: D1Database = {
    prepare(query) {
      const statement = sql.prepare(query);
      let values: SQLInputValue[] = [];
      return {
        bind(...args) { values = args as SQLInputValue[]; return this; },
        async run() { return { success: true, meta: { changes: Number(statement.run(...values).changes) } }; },
        async first<T>() { return (statement.get(...values) as T | undefined) ?? null; },
        async all<T>() { return { success: true, results: statement.all(...values) as T[] }; },
      };
    },
  };
  const calls: string[] = [];
  const env = {
    ADMIN_TOKEN: "admin", WEBHOOK_SECRET: "webhook", SCHEDULER_TOKEN: "reconcile-only", DB,
    SCHEDULER_MODE: "manual",
    SHARED_JOBS: [{ binding: "FP_JOB_APP", template: "open-connector" }, { binding: "FP_JOB_NW", template: "nodewarden" }],
    FP_JOB_APP: { async runMaintenance(template: string, binding: string) { calls.push(template + binding); return true; } },
    FP_JOB_NW: { async runMaintenance() { calls.push("vault"); return true; } },
  };
  const worker = createWorker(new MemoryStateStore());
  const tick = (minute: number) => worker.scheduled({ scheduledTime: minute * 60000, cron: "* * * * *" }, env);
  const api = (path = "", token = "admin", method = path ? "POST" : "GET") =>
    worker.fetch(new Request("https://local.test/api/scheduler/jobs" + path,
      { method, headers: { authorization: "Bearer " + token } }), env);
  return { env, sql, tick, api, calls, worker };
}

test("Cron minutes are UTC-aligned, concurrent ticks and delayed replays do not repeat a job", async t => {
  const { tick, calls, api } = fixture(t);
  await Promise.all([tick(4), tick(4)]);
  await Promise.all([tick(5), tick(5)]);
  await tick(3);
  await tick(6);
  assert.deepEqual(calls, ["open-connectorFP_JOB_APP", "open-connectorFP_JOB_APP", "vault", "open-connectorFP_JOB_APP"]);
  const rows = await (await api()).json();
  assert.deepEqual(rows.map((j: {successes:number}) => j.successes), [3, 1]);
});

test("a failed binding never blocks its peers and cannot leak its exception to status", async t => {
  const { env, tick, api } = fixture(t);
  env.FP_JOB_APP.runMaintenance = async () => { throw new Error("test-sensitive-error"); };
  await assert.rejects(tick(5), /Shared maintenance failed/);
  const response = await (await api()).text();
  assert.doesNotMatch(response, /test-sensitive-error/);
  assert.equal(JSON.parse(response)[0].error_code, "rpc-failed");
  assert.deepEqual(JSON.parse(response).map((j: {status:string}) => j.status), ["failure", "success"]);
  assert.equal((await api("/FP_JOB_APP/run")).status, 502);
  assert.equal((await api("/FP_JOB_APP/run")).status, 409);
});

test("pause, resume and manual runs require admin access and a configured binding", async t => {
  const { api, calls, tick } = fixture(t);
  for (const token of ["", "reconcile-only", "webhook"]) {
    assert.equal((await api("", token)).status, 401);
    assert.equal((await api("/FP_JOB_APP/run", token)).status, 401);
  }
  assert.equal((await api("/FP_JOB_APP/run", "admin", "GET")).status, 405);
  assert.equal((await api("/DB/run")).status, 404);
  assert.equal((await api("/FP_JOB_APP/pause")).status, 200);
  await tick(1);
  assert.equal((await api("/FP_JOB_APP/run")).status, 409);
  assert.deepEqual(calls, []);
  await api("/FP_JOB_APP/resume");
  assert.equal((await api("/FP_JOB_APP/run")).status, 200);
  assert.equal((await api("/FP_JOB_APP/run")).status, 409);
  assert.equal(calls.length, 1);
});

test("unfinished work blocks overlapping slots until its lease expires", async t => {
  const { sql, tick, calls, api } = fixture(t);
  sql.prepare("INSERT INTO scheduler_jobs(binding,started_at,status,last_slot) VALUES ('FP_JOB_APP',?,'running',0)").run(Date.now());
  await tick(1);
  assert.equal(calls.length, 0);
  sql.exec("UPDATE scheduler_jobs SET started_at=0");
  await tick(2);
  assert.equal(calls.length, 1);
  const [job] = await (await api()).json();
  assert.equal(job.failures, 1);
  assert.equal(job.successes, 1);
});

test("invalid job definitions cannot address arbitrary bindings and Bot reconciliation stays at five minutes", async t => {
  const { env, calls, tick, worker } = fixture(t);
  const [job] = env.SHARED_JOBS;
  for (const bad of [{}, [job,job], [{ ...job, binding: "DB" }], [{ ...job, minutes: 0 }],
    [{ ...job, template: "unknown" }], Array(21).fill(job)]) {
    assert.throws(() => jobsFor(bad), /Invalid/);
  }
  await assert.rejects(worker.scheduled({ cron: "*/5 * * * *", scheduledTime: 0 }, env), /minute Cron/);
  env.SCHEDULER_MODE = "cloudflare";
  await tick(1);
  await assert.rejects(tick(5), /GitHub App not configured/);
  assert.equal(calls.length, 3, "Bot failure does not cancel maintenance");
});
