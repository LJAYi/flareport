import type { D1Database } from "./d1-store.ts";

export interface Job {
  binding: string;
  template: "nodewarden" | "open-connector";
  minutes: number;
}

export function jobsFor(config: unknown): Job[] {
  if (config === undefined) return [];
  if (!Array.isArray(config) || config.length > 20) throw new Error("Invalid SHARED_JOBS");
  const seen = new Set<string>();
  return config.map(item => {
    const { binding, template } = item ?? {};
    if (typeof binding !== "string" || !/^FP_JOB_[A-Z0-9_]{1,48}$/.test(binding) || seen.has(binding)
      || !["nodewarden", "open-connector"].includes(template) || Object.keys(item).length !== 2) {
      throw new Error("Invalid shared job or duplicate binding");
    }
    seen.add(binding);
    return { binding, template, minutes: template === "nodewarden" ? 5 : 1 };
  });
}

export interface SchedulerEnv {
  DB?: D1Database;
  SHARED_JOBS?: unknown;
}

interface Maintenance {
  runMaintenance(template: string, binding: string): Promise<boolean>;
}

export async function runJob(env: SchedulerEnv, job: Job, time: number) {
  const db = env.DB;
  if (!db) throw new Error("Missing scheduler DB");
  const now = Date.now();
  const slot = Math.floor(time / (job.minutes * 60_000));
  // A single conditional write serializes manual and scheduled calls across isolates.
  // An interrupted attempt is reported as failed when its lease is reclaimed.
  const claim = await db.prepare(`INSERT INTO scheduler_jobs(binding, last_slot, started_at, status)
    VALUES (?, ?, ?, 'running')
    ON CONFLICT(binding) DO UPDATE SET last_slot=excluded.last_slot, started_at=excluded.started_at,
      finished_at=NULL, status='running', error_code=NULL, failures=failures + CASE WHEN status='running' THEN 1 ELSE 0 END
    WHERE paused=0 AND last_slot < excluded.last_slot
      AND (status IS NULL OR status!='running' OR started_at <= ?)`)
    .bind(job.binding, slot, now, now - 16 * 60_000).run();
  if (!claim.success || claim.meta?.changes === undefined) throw new Error("Scheduler claim failed");
  if (!claim.meta.changes) return "skipped";
  let errorCode: string | null = null;
  try {
    const target = (env as Record<string, unknown>)[job.binding] as Maintenance;
    if (!target) errorCode = "binding-missing";
    else if (await target.runMaintenance(job.template, job.binding) !== true) errorCode = "maintenance-rejected";
  } catch {
    // Do not expose application exceptions, responses or credentials to the caller.
    errorCode = "rpc-failed";
  }
  const ok = errorCode === null;
  const status = ok ? "success" : "failure";
  const saved = await db.prepare(`UPDATE scheduler_jobs SET finished_at=?, status=?, error_code=?,
    successes=successes+?, failures=failures+? WHERE binding=? AND last_slot=? AND status='running'`)
    .bind(Date.now(), status, errorCode, Number(ok), Number(!ok), job.binding, slot).run();
  if (!saved.success || saved.meta?.changes !== 1) throw new Error("Scheduler result not recorded");
  console.log(JSON.stringify({ event: "shared-job", binding: job.binding, status, slot, errorCode }));
  return status;
}

export async function dispatchJobs(env: SchedulerEnv, time: number) {
  const due = jobsFor(env.SHARED_JOBS).filter(job => Math.floor(time / 60_000) % job.minutes === 0);
  const results = await Promise.allSettled(due.map(job => runJob(env, job, time)));
  if (results.some(result => result.status === "rejected" || result.value === "failure")) {
    throw new Error("Shared maintenance failed");
  }
}

// Called only after the Bot's ADMIN_TOKEN check. No arbitrary URLs or RPC method names.
export async function jobApi(request: Request, env: SchedulerEnv) {
  const path = new URL(request.url).pathname;
  const jobs = jobsFor(env.SHARED_JOBS);
  if (!jobs.length || !env.DB) return Response.json({ error: "shared-scheduler-disabled" }, { status: 503 });
  const db = env.DB;
  if (path === "/api/scheduler/jobs" && request.method === "GET") {
    const rows = await db.prepare("SELECT * FROM scheduler_jobs").all();
    if (!rows.success) throw new Error("Unable to read jobs");
    return Response.json(jobs.map(job => ({
      paused: 0, successes: 0, failures: 0, ...rows.results?.find(row => row.binding === job.binding), ...job,
    })), { headers: { "cache-control": "no-store" } });
  }
  const match = path.match(/^\/api\/scheduler\/jobs\/([A-Z0-9_]+)\/(pause|resume|run)$/);
  const job = jobs.find(item => item.binding === match?.[1]);
  if (!job || !match) return Response.json({ error: "unknown-job" }, { status: 404 });
  if (request.method !== "POST") return Response.json({ error: "method" }, { status: 405 });
  if (match[2] === "run") {
    const status = await runJob(env, job, Date.now());
    return Response.json({ status }, { status: status === "failure" ? 502 : status === "skipped" ? 409 : 200 });
  }
  const paused = match[2] === "pause";
  const saved = await db.prepare(`INSERT INTO scheduler_jobs(binding,paused) VALUES (?,?)
    ON CONFLICT(binding) DO UPDATE SET paused=excluded.paused`).bind(job.binding, Number(paused)).run();
  if (!saved.success) throw new Error("Unable to change job");
  return Response.json({ binding: job.binding, paused });
}
