import { isDeepStrictEqual } from "node:util";
import type { ArtifactPayload } from "./artifact.ts";
import type { UpdateFile } from "./github.ts";
import { inspectUpgrade, versionFilesForRepository } from "./release.ts";
import type { DispatchRecord } from "./types.ts";

type Review = NonNullable<DispatchRecord["reviewRequired"]>;
export type UpdatePlan =
  | { kind: "skip"; reason: string }
  | { kind: "version"; files: UpdateFile[] }
  | { kind: Review; files: UpdateFile[]; instructions: string; additions: string[] };

// Bot-owned, reviewed code. A publisher cannot supply arbitrary new executables.
// Legacy NodeWarden uses the direct entrypoint; shared Cron needs a separate RPC migration.
const scheduleHelper = `import { readFile, writeFile } from "node:fs/promises";

const build = process.argv[2] === "--build";
const mode = build ? process.env.FLAREPORT_BUILD_SCHEDULE : process.argv[2];
if (build && mode === undefined) {
  console.log("Keeping the repository schedule");
} else {
  if (process.argv.length !== 3 || !["native", "disabled"].includes(mode)) {
    throw new Error("Use native or disabled. Shared mode requires the RPC worker migration.");
  }
  const path = new URL("../wrangler.jsonc", import.meta.url);
  const config = JSON.parse(await readFile(path, "utf8"));
  config.vars = { ...config.vars, FLAREPORT_SCHEDULE: mode };
  config.triggers = { ...config.triggers, crons: mode === "native" ? ["*/5 * * * *"] : [] };
  await writeFile(path, JSON.stringify(config, null, 2) + "\\n");
}
`;

const helperPath = "scripts/schedule.mjs";
const oldDeploy = "npx --yes wrangler@4.114.0 deploy";

type Upgrade = NonNullable<ReturnType<typeof inspectUpgrade>>;

function nodewardenSchedule(artifact: ArtifactPayload, upgrade: Upgrade): UpdatePlan | undefined {
  const { current: metadata, pkg, target } = upgrade;
  if (artifact.template !== "nodewarden" || artifact.version !== "0.1.10" || pkg.version !== "0.1.8"
    || !isDeepStrictEqual(metadata.adapter, { id: "nodewarden", version: "0.1.8" })
    || artifact.upstreamCommit !== "a95df3af6a73d6288dbe7c89d51f3bcc55ea0978"
    || (target.metadata.upstream as { repository: string }).repository !== "shuaiplus/nodewarden"
    || !isDeepStrictEqual(metadata.upstream, target.metadata.upstream)
    || !Array.isArray(metadata.managedFiles) || metadata.managedFiles.includes(helperPath)) return;

  const scripts = pkg.scripts as Record<string, unknown> | undefined;
  if (scripts?.deploy !== oldDeploy || Object.hasOwn(scripts, "schedule")) return;
  const nextScripts = { ...scripts, schedule: "node scripts/schedule.mjs", deploy: "node scripts/schedule.mjs --build && " + oldDeploy };
  // Re-run the complete compatibility gate. Only the two reviewed script changes are allowed.
  if (!isDeepStrictEqual(nextScripts, target.pkg.scripts)) return;
  const files = versionFilesForRepository(artifact, {
    ...metadata, managedFiles: [...metadata.managedFiles, helperPath],
  }, { ...pkg, scripts: nextScripts })!;
  return {
    kind: "template", additions: [helperPath],
    // No upstream change: retain any local attribution notes.
    files: [...files.filter(file => file.path !== "UPSTREAM.md"), { path: helperPath, content: scheduleHelper }],
    instructions: "Adds scripts/schedule.mjs and updates the schedule and deploy commands. The pinned upstream is unchanged. "
      + "Review FLAREPORT_BUILD_SCHEDULE before merging: unset preserves Cron; only native and disabled are supported. "
      + "Shared scheduling needs a separate RPC migration. Run tests and a Worker dry run before marking ready.",
  };
}

export function planUpdate(artifact: ArtifactPayload, metadata: unknown, pkg: unknown): UpdatePlan {
  const upgrade = inspectUpgrade(artifact, metadata, pkg);
  if (!upgrade) return { kind: "skip", reason: "already-current-or-ahead" };
  const { changed } = upgrade;
  if (changed.length) {
    if (changed.length === 1 && changed[0] === "scripts") {
      const plan = nodewardenSchedule(artifact, upgrade);
      if (plan) return plan;
    }
    return { kind: "skip", reason: "manual-migration-required:" + changed.join(",") };
  }
  const files = versionFilesForRepository(artifact, metadata, pkg)!;
  // A migration command signals risk, not proof of pending SQL.
  if (artifact.template === "open-connector" || Object.values(upgrade.pkg.scripts ?? {}).some(command =>
    typeof command === "string" && /\bd1\s+migrations\s+apply\b/i.test(command))) {
    return { kind: "high-risk", files, additions: [],
      instructions: "Deployment may apply remote D1 migrations. Check pending SQL, back up D1 and confirm the recovery plan, "
        + "bindings and secrets before marking ready. Merging may trigger a deployment." };
  }
  return { kind: "version", files };
}
