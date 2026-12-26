import { WorkerEntrypoint } from "cloudflare:workers";
import upstream from "./.flareport/upstream/src/server/cloudflare.ts";

export default {
  ...upstream,
  async scheduled(controller, env, ctx) {
    // A pending native trigger may still fire while a schedule change propagates.
    if ((env.FLAREPORT_SCHEDULE ?? "native") === "native") {
      await upstream.scheduled(controller, env, ctx);
    }
  },
};

// Only accessible via a Service Binding targeting this named entrypoint.
export class FlarePortMaintenance extends WorkerEntrypoint {
  async runMaintenance(template, binding) {
    if (template !== "open-connector" || typeof binding !== "string" || !/^FP_JOB_[A-Z0-9_]{1,48}$/.test(binding)
      || this.env.FLAREPORT_SCHEDULE !== "shared:" + binding) return false;
    // Upstream registers the cleanup promise via waitUntil. Keep the RPC alive
    // until it settles so a rejected task cannot be recorded as successful.
    const tasks = [];
    await upstream.scheduled({}, this.env, { waitUntil(task) { tasks.push(task); } });
    await Promise.all(tasks);
    return true;
  }
}
