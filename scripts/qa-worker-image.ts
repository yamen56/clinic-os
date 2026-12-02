/**
 * Does everything the worker imports actually exist inside the worker's image?
 *
 * On 2026-09-05 it did not, and the worker crash-looped in production for a day
 * with every clinic's WhatsApp socket in it. The chain was three links long and
 * every link was reasonable on its own:
 *
 *   worker/scheduler.ts  →  src/lib/ops-alert.ts   (platform alerts, new)
 *   src/lib/ops-alert.ts →  src/lib/email.ts       (to send them)
 *   src/lib/email.ts     →  src/emails/render.ts   (a re-export, never called here)
 *
 * `Dockerfile.worker` copies `src/lib` and not `src/emails`, so the third link
 * resolved locally — where the whole repository is on disk — and threw
 * MODULE_NOT_FOUND in the container. Nothing in the test suite could see it,
 * because every test runs against the repository rather than the image.
 *
 * This is the same shape as the bug that hid the broken backup for five weeks:
 * a runtime dependency of the worker that is not present where the worker runs.
 * `qa-backup.ts` closed the npm half of it — nothing the worker imports may be a
 * devDependency, because the image installs with `--omit=dev`. This closes the
 * file half: nothing the worker imports may live outside the paths the
 * Dockerfile copies.
 *
 * Static, so it costs a second and needs no Docker daemon. It walks the real
 * import graph from the real entry points in the real CMD.
 *
 *   npx tsx scripts/qa-worker-image.ts
 */
import { changesTheWorker, walkWorkerGraph } from "./lib-worker-graph";

let passed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}${detail ? ` (${detail})` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function main() {
  const graph = walkWorkerGraph();
  const { copied, entries, files, missing } = graph;
  check("the Dockerfile lists what it copies", copied.length >= 4, copied.join(" "));
  check("entry points were read from the CMD", entries.length >= 1, entries.join(", "));
  check("the graph was walked", files.size > 10, `${files.size} files`);
  /*
    The assertion. Every local file the worker can reach at runtime has to be
    inside the image, or the container throws MODULE_NOT_FOUND on boot and
    Railway restarts it forever.
  */
  check(
    "every file the worker imports is in its image",
    missing.length === 0,
    missing.length
      ? missing.map((m) => `${m.file} (via "${m.spec}" from ${m.from})`).join("; ")
      : `${files.size} files, all copied`
  );

  /*
    deploy.ts skips the worker when a release changes nothing it runs, so the
    rule that decides "nothing" is checked here against cases with known
    answers. A wrong "nothing" ships web code that a stale worker then talks to.
  */
  const usedLib = [...files].find((f) => f.startsWith("src/lib/"));
  const unusedLib = ["src/lib/i18n/en.ts", "src/lib/i18n/ar.ts"].find((f) => !files.has(f));
  check("a page-only change leaves the worker alone", changesTheWorker(["src/app/c/[slug]/page.tsx"], graph).length === 0);
  check(
    "so does a shared lib file the worker never loads",
    !!unusedLib && changesTheWorker([unusedLib], graph).length === 0,
    unusedLib ?? "the worker now loads both dictionaries; pick another unused file"
  );
  check("a worker file needs the worker", changesTheWorker(["worker/wa/session.ts"], graph).length === 1);
  check("so does a lib file it imports", !!usedLib && changesTheWorker([usedLib], graph).length === 1, usedLib);
  check("and a migration, which it runs on boot", changesTheWorker(["migrations/0999_x.sql"], graph).length === 1);
  check("and the lockfile", changesTheWorker(["package-lock.json"], graph).length === 1);
  check("and an email template it opens by name", changesTheWorker(["src/emails/templates/x.html"], graph).length === 1);
  check("and its own Dockerfile", changesTheWorker(["Dockerfile.worker"], graph).length === 1);

  console.log(`
${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main();
