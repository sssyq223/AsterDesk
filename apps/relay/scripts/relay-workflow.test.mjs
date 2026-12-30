import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(await readFile(new URL("../../../.github/workflows/relay-deploy.yml", import.meta.url), "utf8"));
const validation = workflow.jobs.validate;
const deployment = workflow.jobs.deploy;
const commands = job => job.steps.map(step => step.run ?? "").join("\n");

test("shared mobile inputs trigger PR validation and main publication", () => {
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.ok(Object.hasOwn(workflow.on, "workflow_dispatch"));
  for (const input of ["apps/relay/**", "packages/remote-web/**", "packages/chat-ui/**", "packages/shared/**", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".github/workflows/relay-deploy.yml"]) {
    assert.ok(workflow.on.push.paths.includes(input), `Missing main trigger: ${input}`);
    assert.ok(workflow.on.pull_request.paths.includes(input), `Missing PR trigger: ${input}`);
  }
});

test("PRs have read-only permissions and never receive production secrets", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.ok(!JSON.stringify(validation).includes("secrets."));
  assert.equal(validation.environment, undefined);
  assert.equal(deployment.needs, "validate");
  assert.equal(deployment.if, "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  assert.equal(deployment.environment, "relay-production");
});

test("validation builds real dependencies and exercises mobile and Worker behavior", () => {
  const run = commands(validation);
  assert.match(run, /install --frozen-lockfile --ignore-scripts/);
  assert.match(run, /--filter '@asterdesk\/remote-web\.\.\.' run build/);
  for (const name of ["remote-web", "relay"]) {
    assert.ok(run.includes(`pnpm --filter @asterdesk/${name} test`));
    assert.ok(run.includes(`pnpm --filter @asterdesk/${name} typecheck`));
  }
  assert.ok(run.includes("pnpm --filter @asterdesk/relay run build"));
  for (const job of [validation, deployment]) {
    const setup = job.steps.find(step => step.uses?.startsWith("pnpm/action-setup@"));
    assert.ok(setup);
    assert.equal(setup.with?.version, undefined, "Use the root packageManager version");
  }
});

test("mobile recovery tests have the RACP harness dependencies on a clean runner", () => {
  const steps = validation.steps;
  const build = steps.findIndex(step => step.run?.includes("--filter '@asterdesk/agent-host...'") && step.run.includes("run build"));
  const tests = steps.findIndex(step => step.run?.includes("pnpm --filter @asterdesk/remote-web test"));
  assert.ok(build >= 0 && build < tests, "Build agent-host before running mobile recovery tests");
});

test("publication consumes the same commit-scoped artifact without rebuilding", () => {
  const upload = validation.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  const download = deployment.steps.find(step => step.uses?.startsWith("actions/download-artifact@"));
  assert.equal(upload.with.name, "relay-worker-${{ github.sha }}");
  assert.equal(upload.with.name, download.with.name);
  assert.equal(upload.with.path, download.with.path);
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.ok(commands(validation).includes("node apps/relay/scripts/check-public-client.mjs --prepare"));
  const publish = deployment.steps.find(step => step.run?.includes("wrangler deploy"));
  assert.equal(publish["working-directory"], "apps/relay");
  assert.equal(publish.run, "pnpm exec wrangler deploy dist/index.js --no-bundle");
  assert.ok(!commands(deployment).includes("run build"));
  assert.ok(commands(deployment).includes("node apps/relay/scripts/check-public-client.mjs"));
});

test("production publication is serialized, requires credentials and rejects stale reruns", () => {
  assert.equal(workflow.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
  assert.ok(workflow.concurrency.group.includes("'production'"));
  const run = commands(deployment);
  for (const name of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "RELAY_PUBLIC_URL"]) {
    assert.ok(run.includes(`test -n "$${name}"`));
  }
  const staleGuard = deployment.steps.findIndex(step => step.run?.includes("git rev-parse FETCH_HEAD"));
  const publish = deployment.steps.findIndex(step => step.run?.includes("wrangler deploy"));
  assert.ok(staleGuard >= 0 && staleGuard < publish);
  assert.ok(run.includes('test "$(git rev-parse FETCH_HEAD)" = "$GITHUB_SHA"'));
});
