import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { configureSchedule } from "../scripts/schedule.mjs";

const originalDirectory = process.cwd();
process.chdir(resolve(import.meta.dirname, ".."));
const { assertOwnedUpdateBranch, mergeWranglerResourceIdentity } = await import("../.github/scripts/flareport-update.mjs");
process.chdir(originalDirectory);

const repository = "owner/deployment";
const branch = "flareport/update-0123456789ab";
const base = "main";
const marker = "<!-- flareport-update:fixture -->";
const existingRef = {
  ref: `refs/heads/${branch}`,
  object: { type: "commit", sha: "b".repeat(40) },
};
const pull = {
  number: 7,
  body: marker,
  user: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
  head: { ref: branch, sha: "b".repeat(40), repo: { full_name: repository } },
  base: { ref: base, sha: "a".repeat(40) },
};
const existingCommit = {
  message: "flareport: update fixture to v2",
  parents: [{ sha: "a".repeat(40) }],
  author: { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" },
  committer: { name: "github-actions[bot]", email: "41898282+github-actions[bot]@users.noreply.github.com" },
};
const files = [{ filename: "flareport.json" }];
const allowedFiles = new Set(["flareport.json"]);

const verify = (overrides = {}) => assertOwnedUpdateBranch({
  existingRef,
  pulls: [pull],
  existingCommit,
  files,
  repository,
  branch,
  base,
  marker,
  allowedFiles,
  ...overrides,
});

test("accepts only the updater-owned branch lineage", () => {
  assert.equal(verify(), pull);
});

test("fails closed on branch squatting or collaborator commits", () => {
  assert.throws(() => verify({ pulls: [] }), /exactly one open updater PR/);
  assert.throws(() => verify({ pulls: [{ ...pull, body: "user branch" }] }), /ownership marker/);
  assert.throws(() => verify({ pulls: [{ ...pull, user: { id: 1, login: "collaborator", type: "User" } }] }), /not created by github-actions/);
  assert.throws(
    () => verify({ existingCommit: { ...existingCommit, parents: [{ sha: "c".repeat(40) }] } }),
    /directly based on the PR base/,
  );
  assert.throws(() => verify({ files: [{ filename: "user-owned.txt" }] }), /outside the managed template set/);
  assert.throws(() => verify({ existingCommit: { ...existingCommit, author: { name: "collaborator" } } }), /not authored by/);
});

test("preserves user-owned Cloudflare resource identities across template updates", () => {
  const current = {
    name: "flareport-open-connector",
    d1_databases: [{ binding: "DB", database_name: "flareport-open-connector", database_id: "user-d1-id" }],
    r2_buckets: [{ binding: "TRANSIT_FILES", bucket_name: "flareport-open-connector" }],
  };
  const candidate = {
    name: "open-connector",
    d1_databases: [{ binding: "DB", database_name: "open-connector", migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "TRANSIT_FILES", bucket_name: "open-connector" }],
  };
  assert.deepEqual(mergeWranglerResourceIdentity(current, candidate), {
    name: "flareport-open-connector",
    d1_databases: [{ binding: "DB", database_name: "flareport-open-connector", database_id: "user-d1-id", migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "TRANSIT_FILES", bucket_name: "flareport-open-connector" }],
  });
  assert.equal(candidate.d1_databases[0].database_id, undefined, "candidate input must not be mutated");
  assert.equal(candidate.name, "open-connector", "candidate Worker name must not be mutated");
  assert.equal(current.name, "flareport-open-connector");
});

test("uses the template Worker name only when the local configuration has none", () => {
  assert.equal(mergeWranglerResourceIdentity({}, { name: "open-connector" }).name, "open-connector");
});

test("schedule modes survive updates and never combine native and shared scheduling", () => {
  const initial = { name: "custom", vars: { CUSTOM: "local" }, triggers: { crons: ["* * * * *"] } };
  const shared = configureSchedule(initial, "shared", "FP_JOB_DEMO");
  assert.equal(shared.vars.CUSTOM, "local");
  assert.deepEqual(shared.triggers.crons, []);
  assert.equal(shared.vars.FLAREPORT_SCHEDULE, "shared:FP_JOB_DEMO");
  const updated = mergeWranglerResourceIdentity(shared, { triggers: initial.triggers });
  assert.deepEqual(updated.triggers.crons, []);
  assert.equal(updated.vars.FLAREPORT_SCHEDULE, "shared:FP_JOB_DEMO");
  const disabled = configureSchedule(shared, "disabled");
  assert.equal(disabled.vars.FLAREPORT_SCHEDULE, "disabled");
  assert.deepEqual(disabled.triggers.crons, []);
  assert.deepEqual(configureSchedule(disabled, "native").triggers, initial.triggers);
  for (const args of [["shared"], ["shared", "DB"], ["native", "FP_JOB_DEMO"], ["other"]]) {
    assert.throws(() => configureSchedule(initial, ...args), /Usage/);
  }
});
