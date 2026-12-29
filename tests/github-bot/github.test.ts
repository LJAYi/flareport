import assert from "node:assert/strict";
import test from "node:test";
import { GitHubApiError, GitHubClient, type GitHubTransport } from "../../apps/github-bot/src/github.ts";

test("creates an update branch, commits deterministic files, and opens a gated PR", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const graphqlCalls: Array<Record<string, unknown>> = [];
  const transport: GitHubTransport = {
    async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body });
      if (path.includes("git/ref/heads")) return { object: { sha: "base-sha" } } as T;
      if (method === "GET" && path.includes("/git/commits/")) return { sha: "base-sha", tree: { sha: "base-tree" } } as T;
      if (method === "POST" && path.endsWith("/git/blobs")) return { sha: `blob-${calls.length}` } as T;
      if (method === "POST" && path.endsWith("/git/trees")) return { sha: "tree-sha" } as T;
      if (method === "POST" && path.endsWith("/git/commits")) return { sha: "commit-sha" } as T;
      if (path.endsWith("/pulls")) return { number: 7, node_id: "PR_node", html_url: "https://example.test/pr/7" } as T;
      return {} as T;
    },
    async graphql<T>(_query: string, variables: Record<string, unknown>): Promise<T> {
      graphqlCalls.push(variables);
      return {} as T;
    },
  };
  const pull = await new GitHubClient(transport).createUpdatePullRequest({
    owner: "octo", repo: "app", base: "main", branch: "flareport/update-1", title: "Update", body: "Notes",
    files: [{ path: "z.txt", content: "z" }, { path: "a.txt", content: "a" }],
  });
  assert.equal(pull.number, 7);
  const blobs = calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/blobs"));
  assert.equal(blobs.length, 2);
  assert.deepEqual((blobs[0]!.body as { content: string }).content, "a");
  assert.deepEqual((blobs[1]!.body as { content: string }).content, "z");
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/commits")).length, 1);
  assert.deepEqual(graphqlCalls, []);

  await new GitHubClient(transport).publishArtifactCheck("octo", "app", "commit-sha", "artifact-sha");
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    path: "/repos/octo/app/check-runs",
    body: {
      name: "FlarePort artifact integrity",
      head_sha: "commit-sha",
      status: "completed",
      conclusion: "success",
      external_id: "artifact-sha",
      output: {
        title: "Trusted FlarePort artifact",
        summary: "Artifact artifact-sha passed FlarePort publication integrity checks.",
      },
    },
  });
});

test("review preflight refuses incomplete trees, symlinks, occupied paths and overlapping pull requests", async () => {
  const sha = "c".repeat(40);
  const tree = [{ path: "scripts", mode: "040000" }, { path: "package.json", mode: "100644" }];
  let truncated = false;
  const pulls: Array<{ number: number }> = [];
  const client = new GitHubClient({
    async rest<T>(method: string, path: string) {
      assert.equal(method, "GET");
      if (path.endsWith("/git/trees/" + sha + "?recursive=1")) return { tree, truncated } as T;
      if (path.endsWith("/pulls?state=open&base=main&per_page=11")) return pulls as T;
      if (path.endsWith("/pulls/6/files?per_page=100")) return [{ filename: "old.json", previous_filename: "Package.json" }] as T;
      throw new Error("Unexpected lookup");
    },
    async graphql<T>(): Promise<T> { throw new Error("Unexpected GraphQL call"); },
  });
  const check = () => client.reviewConflict("octo", "app", "main", sha, ["package.json", "scripts/schedule.mjs"], ["scripts/schedule.mjs"]);
  assert.equal(await check(), undefined);
  truncated = true;
  assert.equal(await check(), "incomplete-repository-tree");
  truncated = false;
  tree[0]!.mode = "120000";
  assert.equal(await check(), "missing-directory:scripts");
  tree[0]!.mode = "040000";
  tree.push({ path: "Scripts", mode: "040000" });
  assert.equal(await check(), "missing-directory:scripts");
  tree.pop();
  tree.push({ path: "scripts/Schedule.mjs", mode: "100644" });
  assert.equal(await check(), "existing-file:scripts/schedule.mjs");
  tree.pop();
  pulls.push({ number: 6 });
  assert.equal(await check(), "pending-review-pr:6");
});

test("human-only updates request a draft and never issue the auto-merge integrity check", async () => {
  const client = new GitHubClient({
    async rest<T>(method: string, path: string, body?: unknown) {
      if (method === "GET" && path.includes("/pulls?")) return [] as T;
      if (method === "GET" && path.includes("/git/ref/")) return { object: { sha: "base" } } as T;
      if (method === "GET" && path.includes("/git/commits/")) return { tree: { sha: "tree" } } as T;
      if (path.endsWith("/pulls")) {
        assert.equal((body as { draft: boolean }).draft, true);
        return { number: 6 } as T;
      }
      if (path.endsWith("/check-runs")) {
        assert.equal((body as { name: string }).name, "FlarePort manual review");
        assert.equal((body as { conclusion: string }).conclusion, "neutral");
      }
      return { sha: "commit" } as T;
    },
    async graphql<T>(): Promise<T> { throw new Error("Unexpected GraphQL call"); },
  });
  const pr = await client.createUpdatePullRequest({ owner: "octo", repo: "app", base: "main", branch: "topic", draft: true,
    expectedBaseSha: "base", title: "Review", body: "Review", files: [{ path: "package.json", content: "{}" }] });
  assert.equal(pr.number, 6);
  await client.publishArtifactCheck("octo", "app", pr.headSha, "artifact", true);
});

test("tolerates an existing update branch", async () => {
  let refReads = 0;
  const transport: GitHubTransport = {
    async rest<T>(method: string, path: string): Promise<T> {
      if (path.includes("git/ref/heads")) {
        refReads += 1;
        return { object: { sha: refReads === 1 ? "base-sha" : "commit-sha" } } as T;
      }
      if (method === "GET" && path.includes("/git/commits/")) return { sha: "base-sha", tree: { sha: "base-tree" } } as T;
      if (method === "POST" && path.endsWith("/git/trees")) return { sha: "tree-sha" } as T;
      if (method === "POST" && path.endsWith("/git/commits")) return { sha: "commit-sha" } as T;
      if (method === "POST" && path.endsWith("git/refs")) throw new GitHubApiError(422, "exists");
      if (path.endsWith("/pulls")) return { number: 1, node_id: "id", html_url: "url" } as T;
      return { sha: "existing" } as T;
    },
    async graphql<T>(): Promise<T> { return {} as T; },
  };
  const result = await new GitHubClient(transport).createUpdatePullRequest({
    owner: "octo", repo: "app", base: "main", branch: "existing", title: "Update", body: "", files: [],
  });
  assert.equal(result.number, 1);
});

test("rejects a pre-existing update branch whose tip differs from the expected base", async () => {
  let refReads = 0;
  const transport: GitHubTransport = {
    async rest<T>(method: string, path: string): Promise<T> {
      if (path.includes("git/ref/heads")) {
        refReads += 1;
        return { object: { sha: refReads === 1 ? "base-sha" : "attacker-sha" } } as T;
      }
      if (method === "GET" && path.includes("/git/commits/")) return { sha: "base-sha", tree: { sha: "base-tree" } } as T;
      if (method === "POST" && path.endsWith("/git/trees")) return { sha: "tree-sha" } as T;
      if (method === "POST" && path.endsWith("/git/commits")) return { sha: "commit-sha" } as T;
      if (method === "POST" && path.endsWith("git/refs")) throw new GitHubApiError(422, "exists");
      return {} as T;
    },
    async graphql<T>(): Promise<T> { return {} as T; },
  };
  await assert.rejects(
    new GitHubClient(transport).createUpdatePullRequest({
      owner: "octo", repo: "app", base: "main", branch: "claimed", title: "Update", body: "", files: [],
    }),
    /unexpected tip/,
  );
});
