/**
 * Ships the current commit to Railway.
 *
 * Auto-deploy does not fire on this project, so every release is triggered by
 * hand — and by hand is exactly where the trap is: `serviceInstanceRedeploy`
 * and a bare `serviceInstanceDeploy` both rebuild whatever commit the service
 * is *pinned* to, report SUCCESS, and ship nothing new. So the commit is always
 * named explicitly, and it is read from git rather than typed.
 *
 * The web app is always deployed. The worker is deployed when the release
 * changes something it runs, and left running when it does not.
 *
 * The worker holds every clinic's WhatsApp connection, so each worker deploy
 * disconnects every clinic for the handover. Of the sixty commits before
 * 2026-12-02, twenty-three changed nothing the worker runs (a page, a component,
 * a dictionary it never loads), and every one of those deploys still
 * disconnected every clinic, to rebuild an image identical to the one already
 * live. When the worker's code has not changed it is not on "different code" from
 * the web app; it is on the same code, still running. Anything that cannot be
 * worked out (the live commit unknown, a failed last deploy, uncommitted work
 * in the worker's files) deploys it, as before.
 *
 *   npx tsx scripts/deploy.ts            # web, plus the worker if it changed
 *   npx tsx scripts/deploy.ts --all      # both, regardless
 *   npx tsx scripts/deploy.ts --web      # one service only
 *   npx tsx scripts/deploy.ts --worker
 *   npx tsx scripts/deploy.ts --status   # what is live right now
 */
import { execSync, spawnSync } from "node:child_process";
import { changesTheWorker, walkWorkerGraph } from "./lib-worker-graph";

process.loadEnvFile(".env.production.local");

const API = "https://backboard.railway.com/graphql/v2";
/*
  A project token (project Settings → Tokens) is scoped to this project's
  production environment and travels in its own header; an account token is a
  Bearer and can reach every project on the account. Prefer the project token —
  the account token was retired after Railway's 2026-10-21 breach.
*/
const PROJECT_TOKEN = process.env.RAILWAY_PROJECT_TOKEN;
const TOKEN = PROJECT_TOKEN ?? process.env.RAILWAY_TOKEN;
const AUTH: Record<string, string> = PROJECT_TOKEN
  ? { "Project-Access-Token": PROJECT_TOKEN }
  : { Authorization: `Bearer ${TOKEN}` };
const ENV_ID = process.env.RAILWAY_ENV_ID;
const SERVICES = [
  { key: "web", label: "clinic-web", id: process.env.RAILWAY_WEB_SERVICE_ID },
  { key: "worker", label: "clinic-os (worker)", id: process.env.RAILWAY_WORKER_SERVICE_ID },
];

if (!TOKEN || !ENV_ID) {
  console.error("RAILWAY_PROJECT_TOKEN (or RAILWAY_TOKEN) / RAILWAY_ENV_ID missing from .env.production.local");
  process.exit(1);
}

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await r.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
  if (!body.data) throw new Error(`no data (http ${r.status})`);
  return body.data;
}

const sh = (cmd: string) => execSync(cmd, { encoding: "utf8" }).trim();

type Deployment = {
  id: string;
  status: string;
  meta?: { commitHash?: string; commitMessage?: string } | null;
  createdAt: string;
};

async function latest(serviceId: string): Promise<Deployment | null> {
  const d = await gql<{ deployments: { edges: { node: Deployment }[] } }>(
    `query($serviceId: String!, $environmentId: String!) {
       deployments(first: 1, input: { serviceId: $serviceId, environmentId: $environmentId }) {
         edges { node { id status meta createdAt } }
       }
     }`,
    { serviceId, environmentId: ENV_ID }
  );
  return d.deployments.edges[0]?.node ?? null;
}

function describe(d: Deployment | null): string {
  if (!d) return "none";
  const sha = d.meta?.commitHash?.slice(0, 7) ?? "?";
  const msg = (d.meta?.commitMessage ?? "").split("\n")[0].slice(0, 48);
  return `${d.status.padEnd(10)} ${sha}  ${msg}`;
}

/**
 * Whether this release changes anything the worker runs, compared with the
 * commit the worker is running now. Every doubt answers yes.
 */
async function workerNeedsDeploy(sha: string, dirty: string): Promise<{ deploy: boolean; reason: string }> {
  const id = SERVICES.find((s) => s.key === "worker")?.id;
  if (!id) return { deploy: true, reason: "no worker service id" };
  const live = await latest(id);
  const liveSha = live?.meta?.commitHash;
  if (!live || live.status !== "SUCCESS" || !liveSha) {
    return { deploy: true, reason: `its latest deployment is ${live?.status ?? "missing"}` };
  }
  if (liveSha === sha) return { deploy: false, reason: `it is already on ${sha.slice(0, 7)}` };
  if (spawnSync("git", ["cat-file", "-e", `${liveSha}^{commit}`]).status !== 0) {
    return { deploy: true, reason: `its live commit ${liveSha.slice(0, 7)} is not in this clone` };
  }
  const graph = walkWorkerGraph();
  /*
    The graph is read from the working tree. Uncommitted edits to the worker's
    own files could make it differ from HEAD's, so in that case it is not
    trusted.
  */
  const dirtyPaths = dirty
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3).split(" -> ").pop()!.replace(/^"|"$/g, ""));
  const dirtyWorker = changesTheWorker(dirtyPaths, graph);
  if (dirtyWorker.length) {
    return { deploy: true, reason: `uncommitted changes in files it runs (${dirtyWorker.slice(0, 3).join(", ")})` };
  }
  const changed = sh(`git diff --name-only ${liveSha} ${sha}`).split(/\r?\n/).filter(Boolean);
  const hits = changesTheWorker(changed, graph);
  if (!hits.length) {
    return { deploy: false, reason: `nothing it runs changed since ${liveSha.slice(0, 7)}` };
  }
  const list = hits.slice(0, 4).join(", ") + (hits.length > 4 ? `, +${hits.length - 4} more` : "");
  return { deploy: true, reason: `${hits.length} file(s) it runs changed since ${liveSha.slice(0, 7)}: ${list}` };
}

async function status() {
  for (const s of SERVICES) {
    if (!s.id) continue;
    console.log(`  ${s.label.padEnd(20)} ${describe(await latest(s.id))}`);
  }
}

/** Terminal states, so a failed build ends the wait instead of running the clock out. */
const DONE = new Set(["SUCCESS", "FAILED", "CRASHED", "REMOVED", "SKIPPED"]);

async function waitFor(label: string, id: string, timeoutMs = 15 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const d = await gql<{ deployment: Deployment }>(
      `query($id: String!) { deployment(id: $id) { id status meta createdAt } }`,
      { id }
    );
    const s = d.deployment.status;
    if (s !== last) {
      console.log(`  ${label}: ${s}`);
      last = s;
    }
    if (DONE.has(s)) return s;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  return `TIMEOUT(${last})`;
}

async function main() {
  if (process.argv.includes("--status")) {
    console.log("\nlive now:\n");
    await status();
    console.log();
    return;
  }

  const sha = sh("git rev-parse HEAD");
  const subject = sh("git log -1 --format=%s");
  const branch = sh("git rev-parse --abbrev-ref HEAD");
  const dirty = sh("git status --porcelain");
  const ahead = sh(`git rev-list --count origin/${branch}..HEAD`);

  console.log(`\ncommit:  ${sha.slice(0, 7)}  ${subject}`);
  console.log(`branch:  ${branch}`);
  if (dirty) console.log("WARNING: working tree is dirty — those changes are NOT in this commit.");
  if (ahead !== "0") {
    console.error(`\n${ahead} commit(s) not pushed. Railway builds from the remote; push first.`);
    process.exit(1);
  }

  let only = process.argv.includes("--web")
    ? ["web"]
    : process.argv.includes("--worker")
      ? ["worker"]
      : ["web", "worker"];
  if (only.length === 2 && !process.argv.includes("--all")) {
    const w = await workerNeedsDeploy(sha, dirty);
    console.log(
      `worker:  ${w.deploy ? "deploying" : "left running, so WhatsApp stays connected"} — ${w.reason}` +
        (w.deploy ? "" : " (--all to deploy it anyway)")
    );
    if (!w.deploy) only = ["web"];
  }
  const targets = SERVICES.filter((s) => s.id && only.includes(s.key));

  /*
    Does it compile?

    Railway builds the image before it finds out, which means a type error costs
    a five-minute build, a failed deploy and a second round trip to discover
    something `tsc` answers in twenty seconds. CI answers it on every push now,
    but this path is reachable without one — a deploy of an uncommitted tree, or
    of a commit CI has not finished with — and this is the last point where
    being wrong is still cheap.

    `--skip-checks` exists for the one case that justifies it: shipping a known
    good commit while something unrelated is red.
  */
  if (!process.argv.includes("--skip-checks")) {
    const types = spawnSync("npm", ["run", "typecheck"], { encoding: "utf8", shell: true });
    if (types.status !== 0) {
      console.error("\nRefusing to deploy: this does not typecheck.\n");
      console.error(types.stdout ?? "");
      console.error(types.stderr ?? "");
      console.error("Fix it, or pass --skip-checks if you know why it is red.\n");
      process.exit(1);
    }
    console.log("\n✓ typecheck passed");
  }

  /*
    Pre-flight, and it is not optional.

    The worker runs a subset of this repository — see Dockerfile.worker — so an
    import that will crash the container resolves perfectly on this machine and
    in every test. That is not a hypothetical: it crash-looped production for a
    day on 2026-09-05, and the run before it stopped backups for five weeks.

    A check somebody has to remember to run is not a guarantee, so it runs here,
    where it cannot be skipped and where the cost of being wrong is highest. It
    takes about a second and needs no database.
  */
  if (targets.some((t) => t.key === "worker")) {
    const probe = spawnSync("npx", ["tsx", "scripts/qa-worker-image.ts"], {
      encoding: "utf8",
      shell: true,
    });
    if (probe.status !== 0) {
      console.error("\nRefusing to deploy: the worker image would be missing files it imports.\n");
      console.error(probe.stdout ?? "");
      console.error(probe.stderr ?? "");
      process.exit(1);
    }
    console.log("\n✓ worker image check passed");
  }

  console.log("\nbefore:\n");
  await status();

  const started: { label: string; id: string }[] = [];
  for (const s of targets) {
    const d = await gql<{ serviceInstanceDeployV2: string }>(
      `mutation($serviceId: String!, $environmentId: String!, $commitSha: String!) {
         serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha)
       }`,
      { serviceId: s.id, environmentId: ENV_ID, commitSha: sha }
    );
    console.log(`\n→ ${s.label}: deployment ${d.serviceInstanceDeployV2}`);
    started.push({ label: s.label, id: d.serviceInstanceDeployV2 });
  }

  console.log();
  const results = await Promise.all(started.map((s) => waitFor(s.label, s.id)));

  console.log("\nafter:\n");
  await status();

  const bad = results.filter((r) => r !== "SUCCESS");
  console.log();
  if (bad.length) {
    console.error(`FAILED: ${bad.join(", ")}`);
    process.exit(1);
  }

  /*
    SUCCESS means the image built and the container started. It does not mean
    the process is still running.

    On 2026-09-05 the worker threw MODULE_NOT_FOUND on boot, Railway restarted
    it, and it threw again — a crash loop that reported SUCCESS here for a day
    while every clinic's WhatsApp socket was down. The deploy said it had
    shipped, and it had; the thing it shipped was dead.

    So the last word belongs to the service itself. This is the same argument as
    `backupReady` on the health endpoint: ask the process, do not infer from the
    platform.
  */
  const alive = await Promise.all(targets.map((s) => confirmAlive(s.key, s.label)));
  if (alive.some((a) => !a)) {
    console.error(
      "\nThe deploy succeeded and the service is not answering. Check `npx tsx scripts/logs.ts`.\n"
    );
    process.exit(1);
  }
  console.log(`✓ ${sha.slice(0, 7)} is live on ${started.length} service(s)\n`);
}

/**
 * Polls a service's health endpoint until it answers, or gives up.
 *
 * Ninety seconds because a container has to boot, run migrations and open its
 * port; a minute is normally plenty and the extra thirty seconds costs nothing
 * on a good deploy. A crash loop never answers at all, which is the case worth
 * catching.
 */
async function confirmAlive(key: string, label: string): Promise<boolean> {
  const url =
    key === "worker"
      ? `${process.env.WORKER_URL ?? ""}/health`
      : `${process.env.APP_URL ?? ""}/api/health`;
  if (!url.startsWith("http")) {
    console.log(`  ${label}: no URL configured — cannot confirm it is running`);
    return true;
  }
  const headers =
    key === "worker" && process.env.INTERNAL_API_SECRET
      ? { "x-internal-secret": process.env.INTERNAL_API_SECRET }
      : undefined;

  const deadline = Date.now() + 90_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        console.log(`  ${label}: answering (${r.status})`);
        return true;
      }
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message.slice(0, 60);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  console.error(`  ${label}: NOT answering after 90s — ${last}`);
  return false;
}

main().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
