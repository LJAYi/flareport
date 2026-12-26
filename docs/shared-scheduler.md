# Shared maintenance with one Cloudflare Cron

A single per-minute trigger on the account's FlarePort Worker can serve these jobs:

| Job | Interval | Where the work runs |
| --- | --- | --- |
| OpenConnector cleanup, grants and trigger maintenance | 1 minute | OpenConnector Worker |
| NodeWarden scheduled backup check | 5 minutes | NodeWarden Worker and its existing backup Durable Object |
| Bot reconciliation in Cloudflare mode | 5 minutes | FlarePort Worker |

The Bot uses named [Service Bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) in the **same Cloudflare account**. No public maintenance route, shared vault credentials or access to the application's D1/R2 is required. Each deployment, including a Canary, needs its own binding. Keep Canary storage and secrets separate.

## Switch one application at a time

1. Review the full template change (OpenConnector adapter 0.1.10 or NodeWarden 0.1.9). A version-only PR cannot install the entrypoint, mode command and updater. Keep your deployment name, resource bindings, secrets and workflows. Check for pending application migrations before any deployment. In particular, do not use an OpenConnector upgrade as a scheduler test against a production database.
2. Apply `apps/github-bot/migrations/0005_shared_scheduler.sql` to the **Bot D1** after reviewing pending migrations. The new table stores scheduling metadata only. Save your live Bot configuration and previous release for rollback.
3. In the deployment repository, run **one** command from the table. Review the resulting Wrangler configuration and deploy the application first. For a new installation at the Cron limit, set the Workers Builds variable in the table before running `npm run deploy`. It overrides repository settings in the build checkout, so keep it for future builds or persist the equivalent in Git. A runtime variable alone cannot remove a Cron.
4. Confirm the application has no native schedule and old invocations have finished. Schedule changes can take up to [15 minutes](https://developers.cloudflare.com/workers/configuration/cron-triggers/) to propagate. During the cutover there may be a gap in maintenance. Avoid backup windows.
5. Add only the deployed targets to the Bot configuration below. Replace the existing Cron rather than adding another one. A Bot that previously had no native Cron needs a free slot. Deploy the Bot and verify the job counters before moving the next application.

| Mode | Command in the deployment repository | Optional build override `FLAREPORT_BUILD_SCHEDULE` |
| --- | --- | --- |
| Native (default) | `npm run schedule -- native` | `native` |
| Shared example | `npm run schedule -- shared FP_JOB_CONNECT` | `shared:FP_JOB_CONNECT` |
| Disabled, including shared calls | `npm run schedule -- disabled` | `disabled` |

The command replaces that application's Cron list. Review custom triggers first. The updated repository updater preserves the local schedule, Worker name and storage identities. When migrating an older updater, inspect its first proposed Wrangler change manually.

## Bot configuration

Merge these fields into your private Wrangler config, keeping existing settings, credentials, D1 and update policy. Use actual Worker names. Remove both corresponding entries for any target you do not run. `SHARED_JOBS` is a JSON array, not a string. The matching app must explicitly accept the same binding name (for example `shared:FP_JOB_VAULT`).

```json
{
  "triggers": { "crons": ["* * * * *"] },
  "vars": {
    "SHARED_JOBS": [
      { "binding": "FP_JOB_CONNECT", "template": "open-connector" },
      { "binding": "FP_JOB_VAULT", "template": "nodewarden" }
    ]
  },
  "services": [
    { "binding": "FP_JOB_CONNECT", "service": "flareport-open-connector", "entrypoint": "FlarePortMaintenance" },
    { "binding": "FP_JOB_VAULT", "service": "flareport-nodewarden", "entrypoint": "FlarePortMaintenance" }
  ]
}
```

`SCHEDULER_MODE` controls GitHub reconciliation only. GitHub/manual mode still needs the minute Cron when sharing application maintenance. GitHub webhooks and PR policy are unchanged. Keep the scheduler private to your account and bind one scheduler per application. An account without GitHub automation can run the Worker with `SCHEDULER_MODE=manual`, its own D1 and admin secret, and no GitHub App credentials.

## Operate and roll back

Use the Bot's existing admin bearer token over HTTPS. The reconciliation-only token cannot manage jobs.

| Request | Result |
| --- | --- |
| `GET /api/scheduler/jobs` | Configured jobs, pause flag, last start/finish in Unix milliseconds, last status, successes, failures and a safe error code |
| `POST /api/scheduler/jobs/FP_JOB_CONNECT/pause` | Blocks future attempts, including manual runs. In-flight work continues. |
| `POST /api/scheduler/jobs/FP_JOB_CONNECT/resume` | Allows the next eligible slot |
| `POST /api/scheduler/jobs/FP_JOB_CONNECT/run` | Attempts the current slot once. HTTP 409 for paused, busy or already claimed. HTTP 502 for a failed check. |

Look for `shared-job` in Worker logs. A successful vault check can mean no backup was due. Verify actual backups in NodeWarden. A D1 conditional write claims each time slot once per binding. An interrupted job is reclaimed after 16 minutes on the next eligible tick. There is no backlog replay or exactly-once guarantee for downstream side effects. Reusing a binding also reuses its state. Failed jobs mark the tick failed after siblings settle.

The implementation caps the list at 20 jobs. Check actual CPU time, subrequests, D1 usage and [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) on your plan. A shared timer is a common dependency. Monitor missed ticks, especially before enabling production backups.

To revert, pause the job, drain active work, remove its Bot job and service binding, then remove any build override and restore native mode with a free slot. After the last removal, omit `SHARED_JOBS` and restore the original Bot trigger for its mode. Leave the state table in place.

## Local smoke test

Run `npm run build` and `npm run validate:cloudflare` in both template directories. From the repository root run:

```sh
npx --yes wrangler@4.149.0 deploy --dry-run --config apps/github-bot/wrangler.jsonc --outdir .wrangler/scheduler-test
npm exec --yes --package=wrangler@4.149.0 -- node scripts/check-shared-scheduler.mjs
```

The smoke test uses disposable local databases, no configured backup destinations and the two real application bundles. It intercepts Worker outbound requests and mocks NodeWarden push registration. It checks duplicate ticks and cadence, then simulates an OpenConnector schema failure to verify the backup check still runs. The final injected failure is expected.
