import { WorkerEntrypoint } from "cloudflare:workers";
import upstream from "./.flareport/upstream/src/index.ts";
import { StorageService } from "./.flareport/upstream/src/services/storage.ts";
export { NotificationsHub, BackupTransferRunner } from "./.flareport/upstream/src/index.ts";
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
    if (template !== "nodewarden" || typeof binding !== "string" || !/^FP_JOB_[A-Z0-9_]{1,48}$/.test(binding)
      || this.env.FLAREPORT_SCHEDULE !== "shared:" + binding) return false;
    // The upstream helper ignores per-destination failures in a 200 response.
    // Use the same singleton and due-only operation; never force a backup.
    await new StorageService(this.env.DB).initializeDatabase();
    const runner = this.env.BACKUP_TRANSFER_RUNNER;
    const stub = runner.get(runner.idFromName("configured-backup-runner"));
    const response = await stub.fetch("https://backup-transfer/internal/run-scheduled-backups", { method: "POST" });
    if (!response.ok) return false;
    const result = await response.json();
    return result.ok === true && result.failed === 0;
  }
}
