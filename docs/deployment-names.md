# Separate GitHub and Cloudflare names

| Template ID | GitHub repository | Worker, D1 and R2 (when used) | Default address |
| --- | --- | --- | --- |
| `open-connector` | `flareport-open-connector` | `open-connector` | `open-connector.<subdomain>.workers.dev` |
| `nodewarden` | `flareport-nodewarden` | `nodewarden` | `nodewarden.<subdomain>.workers.dev` |

These are defaults for **new** deployments, not a migration. Check for existing Workers, databases and buckets first. Never select production storage for a new instance. Keep the actual Worker name in scheduler service bindings and `Workers Builds: <worker>` checks.

## Deploy Button

If the [Cloudflare setup form](https://developers.cloudflare.com/workers/platform/deploy-buttons/) exposes both names, use the table. If there is only one project name, the template cannot guarantee independent names. Use the repository-first route below instead of deploying twice.

## Repository first

From a reviewed FlarePort checkout with Node.js 24 and Git, run:

```sh
npm run init:repo -- open-connector
```

This initializes `../flareport-open-connector` locally, without a remote or a commit. Replace `open-connector` with any catalog ID. An optional second argument selects an existing parent directory. Existing destinations are never overwritten.

Review the template, license, workflows and staged files before publishing. The final command below **creates a private GitHub repository and pushes the first commit** using [GitHub CLI](https://cli.github.com/manual/gh_repo_create).

```sh
cd ../flareport-open-connector
git add .
git diff --cached --stat
git commit -m "Initialize OpenConnector deployment"
gh repo create flareport-open-connector --private --source=. --remote=origin --push
```

In [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), import the repository. Set the Worker name to the `name` in `wrangler.jsonc`, **not** the GitHub repository name. Use the repository root, `npm run build` and `npm run deploy`. Unlike the Deploy Button, repository import may require manual provisioning. Configure the template's runtime secrets, storage and build settings before deploying. For OpenConnector, see [existing resource configuration](../templates/open-connector/README.md#user-owned-configuration) for binding a newly provisioned database and bucket before migrations. Do not commit credentials or resource IDs.
