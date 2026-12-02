/**
 * The worker's real dependency graph, walked from the entry points in
 * Dockerfile.worker's own CMD.
 *
 * Two callers ask it opposite questions:
 *
 * - `qa-worker-image.ts`: is everything the worker reaches inside its image?
 *   (On 2026-09-05 it was not, and the worker crash-looped for a day.)
 * - `deploy.ts`: did this release change anything the worker reaches? If not,
 *   redeploying it would rebuild the same image and restart every clinic's
 *   WhatsApp connection for nothing.
 *
 * Static, so it costs a second and needs no Docker daemon.
 */
import fs from "node:fs";
import path from "node:path";

export const norm = (p: string) => p.split(path.sep).join("/");

/** The source paths `Dockerfile.worker` copies into the image. */
export function copiedPaths(dockerfile: string): string[] {
  const out: string[] = [];
  for (const line of dockerfile.split(/\r?\n/)) {
    const m = /^\s*COPY\s+(.+)$/i.exec(line);
    if (!m) continue;
    // `COPY a b ./dest` — every argument but the last is a source.
    const parts = m[1].trim().split(/\s+/);
    if (parts.length < 2) continue;
    for (const src of parts.slice(0, -1)) {
      if (src.startsWith("--")) continue; // --from=, --chown=
      out.push(norm(src.replace(/^\.\//, "")));
    }
  }
  return out;
}

/** True when `file` sits under one of the copied paths. */
export function isCopied(file: string, copied: string[]): boolean {
  const f = norm(file);
  return copied.some((c) => {
    if (c === f) return true;
    if (f.startsWith(c.endsWith("/") ? c : `${c}/`)) return true;
    // package*.json and tsconfig*.json
    if (c.includes("*")) {
      const rx = new RegExp(`^${c.replace(/[.]/g, "\\.").replace(/\*/g, "[^/]*")}$`);
      return rx.test(f);
    }
    return false;
  });
}

/** Resolves a specifier the way tsx does, to a file in the repo, or null. */
export function resolveLocal(fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join("src", spec.slice(2));
  else if (spec.startsWith(".")) base = path.join(path.dirname(fromFile), spec);
  else return null; // a package; qa-backup.ts covers those

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return norm(c);
  }
  return null;
}

/**
 * Repo-relative paths a file opens at **runtime** rather than importing.
 *
 * The import graph is not the whole dependency graph. `src/emails/render.ts`
 * reads its templates with
 * `readFileSync(join(process.cwd(), "src/emails/templates", …))` — no import,
 * so the walk above cannot see it. Copying `render.ts` without its templates
 * would load perfectly and then throw the first time an email was sent, which
 * is a worse version of the bug this file exists to prevent: later, and only
 * under load.
 *
 * A literal beginning with one of the repo's own top-level directories is
 * treated as a path requirement. Over-matching is safe here — a false positive
 * names a directory that is almost certainly copied already — and under-matching
 * is what costs an outage.
 */
export function runtimePathsIn(src: string): string[] {
  const out: string[] = [];
  /*
    Comments first, and this is not tidiness.

    The rule blocks a deploy, so a false positive is not a harmless extra
    warning — it stops a release. It did: a comment in ops-alert.ts explaining
    why `src/middleware.ts` forces an Edge build was read as a file the worker
    opens at runtime, and the gate refused to ship. Prose about the codebase is
    not a dependency of it.
  */
  const code = stripComments(src);
  const rx = /["'`]((?:src|worker|migrations|scripts|public)\/[A-Za-z0-9._/-]*)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(code))) out.push(m[1]);
  return out;
}

/**
 * Removes `//` and block comments, leaving string literals intact.
 *
 * Character by character rather than by regex, because the two constructs
 * nest both ways round: `"http://x"` is a string containing what looks like a
 * comment, and a comment can contain what looks like a string. Anything less
 * careful trades one false positive for another.
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Every `import`/`export ... from` and `await import()` specifier in a file. */
export function specifiersIn(src: string): string[] {
  const out: string[] = [];
  const patterns = [
    /(?:^|\n)\s*import\s[^;]*?from\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*export\s[^;]*?from\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const rx of patterns) {
    let m: RegExpExecArray | null;
    while ((m = rx.exec(src))) out.push(m[1]);
  }
  return out;
}

export type WorkerGraph = {
  copied: string[];
  entries: string[];
  /** Every local file the worker can import, entry points included. */
  files: Set<string>;
  /** Paths opened by name at runtime, and which file opens each. */
  runtimePaths: { path: string; from: string }[];
  /** Imports that resolve to a file outside the image. */
  missing: { file: string; spec: string; from: string }[];
};

/** Walks the graph from the CMD's entry points. Reads the working tree. */
export function walkWorkerGraph(): WorkerGraph {
  const dockerfile = fs.readFileSync("Dockerfile.worker", "utf8");
  const copied = copiedPaths(dockerfile);
  /*
    The entry points come out of the CMD rather than being hard-coded, so a
    change to how the container starts cannot leave this checking the wrong
    thing.
  */
  const cmd = /CMD\s+\[([\s\S]*?)\]/.exec(dockerfile)?.[1] ?? "";
  const entries = [...cmd.matchAll(/([\w./-]+\.ts)/g)].map((m) => m[1]);

  const files = new Set<string>();
  const runtimePaths: { path: string; from: string }[] = [];
  const missing: { file: string; spec: string; from: string }[] = [];
  const queue = [...entries];

  while (queue.length) {
    const file = norm(queue.shift()!);
    if (files.has(file) || !fs.existsSync(file)) continue;
    files.add(file);

    if (!isCopied(file, copied)) {
      missing.push({ file, spec: "(itself)", from: "entry" });
      continue;
    }
    const src = fs.readFileSync(file, "utf8");
    for (const spec of specifiersIn(src)) {
      const target = resolveLocal(file, spec);
      if (!target) continue;
      if (!isCopied(target, copied)) missing.push({ file: target, spec, from: file });
      queue.push(target);
    }
    // Files opened by path at runtime, which no import graph can reveal.
    for (const p of runtimePathsIn(src)) {
      if (!fs.existsSync(p)) continue; // not a real path — a message, a URL fragment
      runtimePaths.push({ path: norm(p), from: file });
      if (!isCopied(p, copied)) missing.push({ file: p, spec: `runtime path "${p}"`, from: file });
    }
  }
  return { copied, entries, files, runtimePaths, missing };
}

/**
 * Of the files a release changed, the ones that change what the worker runs.
 *
 * Everything the image copies counts, except `src/lib`: the image copies all of
 * it, but it is shared with the web app and most of it (the dictionaries, the
 * page helpers) is never loaded by the worker. A `src/lib` file counts when the
 * worker imports it, or when it sits under a path the worker opens by name.
 */
export function changesTheWorker(changed: string[], graph: WorkerGraph): string[] {
  const runtimeDirs = graph.runtimePaths.map((r) => r.path.replace(/\/$/, ""));
  const always = ["Dockerfile.worker", "railway.worker.json"];
  return changed.map(norm).filter((f) => {
    if (always.includes(f)) return true;
    if (!isCopied(f, graph.copied)) return false;
    if (!f.startsWith("src/lib/")) return true;
    if (graph.files.has(f)) return true;
    return runtimeDirs.some((d) => f === d || f.startsWith(`${d}/`));
  });
}
