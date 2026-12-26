import { readFile, writeFile } from "node:fs/promises";

export function configureSchedule(config, mode, binding) {
  if (!["native", "disabled", "shared"].includes(mode)
    || (mode === "shared" ? !/^FP_JOB_[A-Z0-9_]{1,48}$/.test(binding ?? "") : binding !== undefined)) {
    throw new Error("Usage: npm run schedule -- native | disabled | shared FP_JOB_NAME");
  }
  const result = structuredClone(config);
  result.vars ??= {};
  result.vars.FLAREPORT_SCHEDULE = mode === "shared" ? "shared:" + binding : mode;
  result.triggers = { ...result.triggers, crons: mode === "native" ? ["*/5 * * * *"] : [] };
  return result;
}

if (import.meta.main) {
  const path = new URL("../wrangler.jsonc", import.meta.url);
  const config = JSON.parse(await readFile(path, "utf8"));
  const build = process.argv[2] === "--build";
  if (build && process.env.FLAREPORT_BUILD_SCHEDULE === undefined) {
    console.log("Keeping the repository schedule");
    process.exit(0);
  }
  const args = build ? process.env.FLAREPORT_BUILD_SCHEDULE.split(":") : process.argv.slice(2);
  if (args.length > 2) throw new Error("Unexpected schedule arguments");
  const result = configureSchedule(config, ...args);
  await writeFile(path, JSON.stringify(result, null, 2) + "\n");
  console.log("Local schedule:", result.vars.FLAREPORT_SCHEDULE, "Review and deploy to apply.");
}
