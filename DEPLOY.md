# Deploying Clinicti

Everything runs on **Railway**, in one project, as three services.

| Service | What it is | Built from |
|---|---|---|
| `clinic-web` | The Next.js app | `Dockerfile.web` |
| `clinic-os` | The worker — WhatsApp, scheduler, AI, PDFs | `Dockerfile.worker` |
| `Postgres-EU` | The database | Railway's Postgres image |

Files live in **Cloudflare R2** (S3-compatible, private bucket).

**The worker cannot be serverless.** Baileys holds a live WebSocket per clinic;
a function that dies after seconds would drop every session and force a QR
rescan. It also owns the scheduler — reminders, recalls, birthdays — which needs
a clock that keeps running, and it renders PDFs with headless Chromium.

The web service is a container too, so the two differ by job rather than by
runtime: the worker is the one that must never be asleep.

---

## Day-to-day: shipping a change

```bash
npm run typecheck
npm run qa              # needs the local stack up: npm run dev:all
npm run migrate:prod    # only when migrations/ has something new
git push origin main
npm run deploy
```

`npm run deploy` is not optional politeness — **GitHub auto-deploy does not fire
on this project**. It also passes the commit SHA explicitly, which matters more
than it sounds: Railway's deploy mutation rebuilds whatever commit the service
is *pinned* to unless told otherwise, so a push plus a naive redeploy reports
SUCCESS while shipping nothing. See `scripts/deploy.ts`.

### SUCCESS does not mean it is running

Railway reports SUCCESS when the image builds and the container starts. It says
nothing about whether the process stayed up. A container that boots, throws and
gets restarted shows SUCCESS forever while doing nothing at all.

That happened on **2026-09-05**: the worker threw `MODULE_NOT_FOUND` on boot and
crash-looped for a day with every clinic's WhatsApp socket inside it, while
`deploy --status` read SUCCESS on both services the whole time. So the deploy
now finishes by asking the service itself — `/health` on the worker,
`/api/health` on the web app — and fails if nothing answers within 90 seconds.
Same principle as `backupReady`: ask the process, never infer from the platform.

```bash
npm run logs                 # worker runtime logs — the only place a crash loop shows
npm run logs -- --web
npm run logs -- --limit 500 --filter error
```

`deploy --status` answers "did the build succeed". `npm run logs` answers "is it
alive". They are different questions and the second one is the one that bites.

```bash
npm run deploy --status   # what is actually live
npm run deploy -- --web   # one service only
```

Migrations run twice, harmlessly: `migrate:prod` applies them from your machine
before the deploy, and the worker container runs them again on boot. Both are
idempotent. Running them first is what stops the new code meeting the old schema
during the rollout.

---

## Setting it up from scratch

### 1. Database

Add a Postgres service to the Railway project. Then, from your machine, with
`DATABASE_SUPER_URL` pointing at it:

```bash
npm run migrate
```

That creates the schema, the `clinicos_app` role and every RLS policy. The app
connects as `clinicos_app` — **never** as `postgres`, which would bypass tenant
isolation entirely.

Seed the shared defaults (automation recipes, AI knowledge structure):

```bash
DATABASE_SUPER_URL="…" npm run seed:recipes
```

Skip `npm run seed` in production — that creates the fictional demo clinic.

### 2. Storage

Create a **private** R2 bucket named `clinic-files` and an S3 API token. Files
are served through the app, which checks clinic membership first; a public
bucket would expose patient documents to anyone holding a URL.

### 3. The two app services

For each: **New service → Deploy from GitHub repo**, then set the Dockerfile
path (`Dockerfile.web` / `Dockerfile.worker`) — or let `railway.web.json` and
`railway.worker.json` do it. Generate a domain for each.

Copy the variables from `.env.production.example`. The split that matters:

- `DATABASE_SUPER_URL` and `ANTHROPIC_API_KEY` are **worker-only**. The web
  service has no business holding superuser credentials.
- `SESSION_SECRET` is **web-only**.
- `APP_URL`, `WORKER_URL` and `INTERNAL_API_SECRET` must be set on **both**, and
  `INTERNAL_API_SECRET` must be byte-identical, or invoice PDFs fail (the web
  app calls the worker to render them) and the WhatsApp QR never appears (same
  reason).

Verify with `npm run doctor`, or just create an invoice and open the WhatsApp
settings page.

### 4. The first real clinic

Sign in at `/admin` and use **New clinic**. Do not use the demo seed for a real
customer — it carries invented patients and appointments.

---

## Email and its DNS

Transactional mail — staff invitations and password resets — goes out through
Resend. Two things matter and both are DNS, not code.

**The sending domain must be verified in Resend.** Resend rejects any send whose
From domain is not verified on the account, with a 403 at send time. By then
`forgot/actions.ts` has already returned `{ sent: true }` (it must not reveal
whether an address exists), so a wrong `EMAIL_FROM` is completely invisible in
the product — nobody finds out until a locked-out owner says the reset never
arrived. `npm run doctor` checks the From domain against Resend's verified list
for exactly this reason; keep it passing.

Current state, verified against the live account:

| | |
|---|---|
| `EMAIL_FROM` | `Clinicti <system@clinicti.app>` |
| Verified in Resend | `clinicti.app` only |
| SPF | `send.clinicti.app` → `v=spf1 include:amazonses.com ~all` |
| DKIM | `resend._domainkey.clinicti.app` |
| DMARC | `v=DMARC1; p=none; rua=mailto:…` |
| MX | none — `system@clinicti.app` cannot receive, hence `EMAIL_REPLY_TO` |

### Tightening DMARC

`p=none` publishes the policy but asks receivers to do nothing, so a spoofed
Clinicti email is still delivered. Moving to enforcement is the single biggest
deliverability improvement available, and it is a prerequisite for any inbox
logo. Do it in that order, and only after reading a week of `rua` reports to
confirm nothing legitimate is failing alignment:

```
_dmarc.clinicti.app   TXT   "v=DMARC1; p=quarantine; pct=100; rua=mailto:…; fo=1"
```

Go to `p=reject` once quarantine has run clean for a few weeks. Do not skip
straight to `reject` — anything sending as clinicti.app that you have forgotten
about will start bouncing silently.

### The logo beside the sender (BIMI)

The logo already in the message body is `src/emails/render.ts` → `logoUrl()`,
which serves `/assets/mark-light.png`. That is just an `<img>` and needs
nothing.

The logo shown *next to the sender in the inbox list*, before the message is
opened, is a different mechanism: **BIMI**. It needs, in order:

1. DMARC at `p=quarantine` or `p=reject` — see above. `p=none` is not enough.
2. The mark as **SVG Tiny P/S** (`baseProfile="tiny-ps"`, square, a `<title>`,
   no script, no external references, and no embedded raster). `mark-light.png`
   is already the right *design* — white mark centred on a solid navy square —
   but BIMI will not take a PNG, and `src/components/brand-mark.tsx` is explicit
   that the mark is never redrawn in SVG. **The vector has to come from the
   original logo source**, not from tracing the PNG.
3. A record: `default._bimi.clinicti.app TXT "v=BIMI1; l=https://app.clinicti.app/assets/mark.svg; a="`
4. For **Gmail and Apple Mail**, a certificate in the `a=` field — a VMC, which
   requires a *registered trademark* for the mark and runs roughly $1,000–1,500
   a year from DigiCert or Entrust. A CMC is the cheaper non-trademark variant
   but is honoured by fewer clients.

Steps 1–3 cost nothing and get the logo into Yahoo, Fastmail and Zoho. Gmail and
Apple will keep showing initials until step 4 is paid for, so treat the
certificate as a branding purchase to make when there is a trademark and the
volume to justify it — not as a prerequisite for shipping.

---

## Known limits

**Realtime.** Live inbox and calendar updates use Server-Sent Events backed by
Postgres `LISTEN`. One connection per web process, not per stream:
`src/lib/realtime-server.ts` holds a single `LISTEN` and hands each event only
to the tabs of the clinic it belongs to. Streams end and re-open every 60s
(`maxDuration`), which costs one auth query per tab per minute.

This used to be one `EventEmitter` with every tab on it, each handler
discarding what was not its clinic's, and a `setMaxListeners(500)` that read
like a ceiling. It never was one — Node's limit is a warning threshold, and tab
501 worked while printing a line about a possible memory leak. The real cost
was the fan-out: one clinic's message woke every tab in the country, so a busy
inbox got more expensive as *other* clinics signed up. Now delivery is a map
lookup, and the ceiling is memory and open sockets per replica — thousands.

**Where it stops scaling.** Measured 2026-08-27, revised 2026-09-19, in the
order the limits bite:

| Limit | Roughly | Why |
|---|---|---|
| WhatsApp sessions | **Measure it** — see below | One Baileys socket per clinic. Leases (0054) divide the clinics between workers, so the platform limit is the per-worker figure times the worker count. That figure used to be an estimate; /admin/monitoring now publishes what each worker is actually holding, so it is arithmetic. |
| Slow-lane jobs | ~14,000/day per worker | One AI reply, filing or PDF at a time. `WORKER_SLOW_LANES` raises it, and so does another worker. |
| Postgres connections | ~4 web replicas | `max_connections` 100 less 3 reserved, `PG_POOL_MAX` 20 plus one `LISTEN` per web process, 8 for each worker. Past that, move the request path to the transaction pooler — every RLS context is already transaction-local `set_config` and the schedule lock is `pg_advisory_xact_lock`, so it is compatible; only the `LISTEN` client must stay on the session pooler. |
| Per-clinic data | ~30 MB | A busy multi-year practice: 5k patients, 25k appointments, 40k messages. Every screen's query is under 2ms at that size (`npm run bench`). |

### Running more than one worker

Everything in the worker except the WhatsApp sockets was already safe to run in
several processes: jobs, outbound and campaigns claim with `for update skip
locked`, and every scheduler enqueue is `on conflict (dedupe_key) do nothing`.
The sockets were the exception, because each worker connected every clinic
marked `desired` and the two then knocked each other off WhatsApp forever.

A clinic's socket now belongs to whichever worker holds its lease
(`wa_session_leases`, migration 0054). To scale out:

1. Set **`WA_MAX_SESSIONS_PER_WORKER`** on the worker service — say 40 — and
   raise the replica count. Without it each worker takes everything it finds,
   which is correct but leaves the first one carrying the lot.
2. Nothing else changes. `POST /sessions/:id/connect` records the request and
   the owning worker acts on it within `WA_RECONCILE_MS` (3s); QR codes reach
   the browser through the database as they always have.
3. `/health` answers for the whole fleet, not the replica that took the call —
   each worker publishes its live sockets onto its own lease rows.

A worker that dies has its clinics picked up by the others about 45 seconds
later (`WA_LEASE_TTL_SECONDS`); a graceful shutdown hands them back at once.
`npm run qa:leases` is the suite that proves two workers never run the same
socket — run it after touching any of this.

### Working out how many one worker can hold

Every worker publishes what it is carrying once a minute (`worker_instances`,
0059) and **/admin/monitoring** shows it: sessions held, resident memory, and
the megabytes per session that falls out of the two.

The arithmetic is then:

    (container memory - baseline) / MB per session = sessions this worker fits

The baseline is what a worker holding nothing uses — around **246 MB** measured
locally, which is the floor before a single clinic is connected. Take the
per-session figure from a worker that is actually holding a realistic number of
them, not from one holding two.

Set **`WORKER_MEMORY_LIMIT_MB`** on the worker service to the container's memory
limit. It is only read by the alerting: at 80% of it, the platform raises an
*urgent* alert, which is the one capacity warning that emails. It is urgent
because of what recovery costs — a worker that is killed drops every socket it
holds, and each of those clinics then needs somebody standing at a phone to
rescan a QR code.

Set **`WA_MAX_SESSIONS_PER_WORKER`** to the number the arithmetic gives, less a
margin. At 90% of it a notice appears on the monitoring page, which is the point
to raise the replica count.

Worth knowing before scaling the **web** service: `rateLimit` in
`lib/booking-public.ts` and the flood gate in `lib/flood-gate.ts` are still
in-process, so N replicas means N times the written allowance for whatever uses
them. That is deliberate and it is now only the read endpoints — slots, days,
logos, doctor photos, PDF fetches — where the number is about shedding load and
a floor per instance still sheds it.

Everything where the number is a promise about the real world moved to
`rateLimitShared` (0056), which counts once for the whole fleet: how many
one-time codes a phone may be sent, how many guesses somebody gets at a code,
the sign-in re-auth. Those were the ones that made a second replica unsafe
rather than merely looser. When adding a limit, the test is "what breaks if this
number is quietly multiplied by the replica count?" — if the answer is worse
than "more load gets through", use the shared one.

`shared_buffers` is 128 MB and the whole database is far smaller, so raising it
is premature. The trigger to watch is the cache hit ratio — currently 100%:

```sql
select round(100.0*sum(blks_hit)/nullif(sum(blks_hit)+sum(blks_read),0),2) from pg_stat_database;
```

Below ~99% means the working set has outgrown the cache; raise `shared_buffers`
and the instance's RAM then, not before.

**WhatsApp account risk.** Baileys is an unofficial client and WhatsApp can ban
numbers for automated sending. The rails — randomised 3–10s delays, daily caps,
duplicate suppression, auto-pause on repeated errors — reduce the risk without
removing it. Use a number the clinic can afford to lose, never the owner's
personal one.

### What actually gets a number banned

Not volume. **Reports and blocks from recipients** — and WhatsApp never tells
Baileys about either, so the signal that decides the outcome is invisible from
in here. Everything below is built around that gap.

**A new number ramps.** Bulk sending from a freshly registered number is the
classic ban pattern, and until `0044` nothing looked at age: a clinic could scan
a QR on a new SIM and reach the full 300/day the same afternoon. The effective
cap now starts at **20 on day one** and grows about a third each day — 20, 27,
36, 49, 66, 89, 121, 163, 220, 297 — reaching a typical clinic's cap inside a
fortnight and lifting entirely after three weeks.

It is anchored to the **number**, not the clinic, because the number is what
gets banned. Switching to a different number starts a fresh ramp; reconnecting
the same one after an outage does not. It can only ever *lower* a clinic's
configured cap, never raise it. Overflow is deferred to the next day's window,
not dropped — a clinic on the ramp still sends everything, just later, and the
log says `warm-up cap 20 reached` rather than a bare "deferred" that reads like
a bug.

**The "Cold" column on `/admin/monitoring`** is the closest thing to an early
warning available: the share of 30-day outbound that went into conversations the
patient has *never* replied in. Those are the people who report. Measured on
real traffic on 2026-09-05 the platform sat at **11%**, almost entirely staff
replying inside existing threads — a healthy shape. Half of everything going
into silence is a different activity: an imported list being messaged, or a
campaign to people who never opted in. That raises an alert, but only above 100
messages in the window, because three unanswered out of four is 75% and means
nothing.

Where the risk actually concentrates, in order: **campaigns** (the blast guard
exempts them by design — their only protection is pacing, not consent),
**imported lists**, and **new numbers**. The first two are a product decision
about consent, not a rail that can be tightened.

## Backups

The database is Railway Postgres, so recovery is ours to arrange. A volume
snapshot survives a dead disk; it does not survive a bad migration, a mistaken
delete, or a bug that quietly corrupts a column, because those replicate into a
snapshot as faithfully as anything else. The nightly **logical** backup is the
only thing that does.

The worker dumps every table at a quiet hour and writes a gzipped archive to
object storage under `_system/backups/`. Retention is **14 nightly archives plus
the first archive of each month for a year**. Nothing in the product downloads
them: each file is every patient record in every clinic, and a button on an
admin page would put the whole database one compromised session away from
walking out. Retrieval is deliberate, and it happens with the commands below.

### Is it working?

Two questions, and they fail differently.

- **/admin/monitoring** shows a *Last backup* tile. Red past 36 hours.
- The same page lists the recent archives with their sizes. An archive that
  suddenly weighs a fraction of the one before it is a dump that stopped
  halfway, and no age check would notice.
- The worker's `/health` reports `backupReady` — whether the backup engine
  actually loads *in that process*. This exists because it was once `false` for
  five weeks: `pg-copy-streams` was a devDependency and the worker image
  installs with `npm ci --omit=dev`, so the job threw on every tick and logged
  one line. `qa-backup.ts` now fails if anything the worker imports at runtime
  is a devDependency. **Do not relax that check.**

### The commands

All of them read `.env.production.local`, so no password reaches a shell
history or a process list.

```bash
npm run backup:list      # every archive, newest first, with size and age
npm run backup:verify    # newest archive → throwaway local database → report → drop
```

`backup:verify` needs a local Postgres running (`npm run db`). It is the drill
worth doing on a schedule: an untested backup is a belief, not a safeguard, and
the day you find out which is always the worst available day. A good run ends
`VERIFIED — this archive restores cleanly.` and prints row counts, an Arabic
name, and zero broken keys.

To check one specific archive rather than the newest:

```bash
npx tsx scripts/restore.ts --verify --archive clinicos-2026-09-04T19-11-31.sql.gz
```

### Putting one back

Destructive: every table in the target is emptied and rewritten, and anything
written since the archive was taken is gone.

```bash
npx tsx scripts/restore.ts --into-production \
  --archive clinicos-2026-09-04T19-11-31.sql.gz \
  --confirm railway
```

`--confirm` must be the target database's own name, typed out, or the command
refuses. There is no defaulting to "the newest" here — which archive goes back
is the whole decision, so it has to be named.

Restore the **schema from the migrations**, never from the archive: the script
migrates the target first, so a restored database is built exactly the way
production was rather than inheriting whatever the dump happened to carry.

### Keeping the archives away from what they protect

By default the archives sit in the same bucket as the patient files, and
uploaded files exist **only** there — the database backup stores paths, not
bytes. Object storage survives hardware failure. It does not survive a deleted
bucket or a leaked key, and either one would take the uploads and every archive
that could have restored them in the same motion.

Set **`BACKUP_S3_BUCKET`** and the archives go elsewhere. Nothing else changes:
storage routes on the key prefix, so `_system/backups/` lands in the vault and
`backup:list`, `backup:verify` and `restore` find it there without being told.

Give it **its own credentials** as well — `BACKUP_S3_ACCESS_KEY_ID` and
`BACKUP_S3_SECRET_ACCESS_KEY`, plus `BACKUP_S3_ENDPOINT` and
`BACKUP_S3_REGION` for another account. The two protect against different
things, and it is worth being clear which you have:

| Setup | Survives | Does not survive |
|---|---|---|
| One bucket | A dead disk | Emptying the bucket; a leaked key |
| Separate bucket, same key | Emptying the wrong bucket | A key lifted from the running app |
| Separate bucket, own key | Both | Losing the whole Cloudflare account |

/admin/monitoring says which of the three is in force, because "we have
backups" and "the backups are somewhere the app cannot reach" are different
claims and only the second one is worth much against an attacker.

**Still outside this repository:** object versioning on both buckets, which
lives in the Cloudflare account. Versioning is what turns an overwrite or a
delete into something recoverable, and no amount of application code can
substitute for it.

### Encrypted archives

Set **`BACKUP_ENCRYPTION_KEY`** on the worker, and in `.env.production.local`.
Every archive from then on is sealed with AES-256-GCM and named
`clinicos-<time>.sql.gz.enc`. A bucket listing, a leaked storage key or a share
set up by mistake then gives away ciphertext rather than the database.

- **Without the key nothing restores.** Keep a copy offline, somewhere that is
  neither Railway nor Cloudflare. Losing it loses every encrypted archive.
- **Tampering is caught.** A restore checks the authentication tag before
  anything in the target is touched, so a damaged or altered archive is refused
  outright and never half-restored.
- **Old archives still work.** Archives from before the key are plain `.sql.gz`
  and restore as they always did.
- **Rotating the key.** Move the old value to `BACKUP_ENCRYPTION_KEY_PREVIOUS`
  and set a new one. Each archive records which key sealed it, and the error
  for a missing key says which variable to set.
- **No key, no skipped backup.** With no key, the worker still writes the backup
  in plain form. /admin/monitoring shows each archive as encrypted or not, and
  an ops notice stays up while the newest one is plain.

### The monthly drill

Run `npm run backup:verify` once a month.

A clean run leaves a small record in storage, under `_system/backup-checks/`,
never in the production database. /admin/monitoring shows the last
test-restore. An ops notice appears when none has happened for 35 days, or when
none ever has.

---

## How long a session is worth something

Two limits, and they answer different questions.

| Limit | Default | What it caps |
|---|---|---|
| Absolute expiry | 30 days from sign-in | How long a stolen cookie can **ever** work |
| Idle window (`SESSION_IDLE_DAYS`) | 7 days since last use | How long an **unattended** one works |

The second is the one that matters in practice. Almost every real credential
theft is unattended by definition — a lost laptop, a shared machine nobody
signed out of, a token copied and kept. Thirty days of that is a long time to
hold a clinic's patient records, and nothing about the account's behaviour used
to shorten it.

`last_seen_at` is refreshed lazily: at most once every 15 minutes, folded into
the session lookup as a data-modifying CTE so it costs no extra round trip on
the hottest path in the application. Two conditions guard that update and both
are load-bearing — the second one especially:

```sql
and last_seen_at > now() - interval '<idle> days'   -- do not revive the dead
and last_seen_at < now() - interval '15 minutes'    -- do not write every request
```

Without the first, a request that is correctly *refused* still stamps the row,
and the session comes back to life one rejected request at a time. That is
covered by `qa-session-hardening.ts`, which asserts the refusal does not touch
`last_seen_at` **and** that a second attempt is still refused.

### Asking for the password again

Being signed in means somebody authenticated on this device within the idle
window. For the whole product except a handful of actions, that is the right
question. It is not the right question for *"hand me every patient record in
this clinic as one file"* — there, a legitimate owner and an unattended laptop
look identical.

So `/api/c/<slug>/patients/export-all` answers `403 {"error":"reauth_required"}`
unless the password has been given in the last `REAUTH_WINDOW_MINUTES`. The
client POSTs it to `/api/me/reauth` and retries the same URL.

**The server drives this, not the button.** A new dangerous endpoint is
protected the moment it returns that code — nobody has to remember to add a
prompt to the screen in front of it, and the prompt can never be the *only*
thing in the way. Failed attempts are written to `audit_log` as
`auth.reauth.failed`: a run of those means somebody holds a live session and
does not know the password, which leaves no other trace because the session
itself stays perfectly valid throughout.

The capability check runs **first**, so a receptionist without `patients.export`
is refused with `forbidden` and never sees a password prompt. Order matters:
otherwise a prompt they could answer would be all that stood in the way.

### Deploying it

Migration `0043` backfills `last_seen_at = now()` rather than from `created_at`.
Backfilling literally would sign out every active user the moment it deployed —
a self-inflicted outage during working hours, to enforce a policy retroactively
against people who have done nothing wrong. The policy applies from the deploy
forward.

---

## When something breaks, who finds out

Every other notification path in this product points at a clinic. This one
points at you.

It exists because of a specific failure: the nightly backup stopped running and
**five weeks passed with every screen green**, because the only report of it was
a line in a log nobody tails. The monitoring page was the first answer and it is
not sufficient — a dashboard that has been green for a month is a dashboard
nobody opens.

The worker checks every five minutes and emails when any of these is true:

| Condition | Threshold |
|---|---|
| Backup engine will not load | immediately |
| Newest backup is stale | 36 hours |
| Background jobs failing | 5 in an hour |
| Queue not draining | 20 jobs waiting over 15 minutes |
| WhatsApp sends failing | 10 in an hour |
| A clinic logged out of WhatsApp (needs a code scanned) | 1 hour, alerted **per clinic** |
| A clinic disconnected but still reconnecting | recorded at 6 hours, emailed at 24 |
| Worker near its memory limit | 80% of `WORKER_MEMORY_LIMIT_MB` |
| Worker silent (checked from the web app) | 5 minutes |
| Web app unreachable or unhealthy | immediately |
| A health check itself throwing | immediately |

Each email names the clinic when it is about one, says **who is affected** and
**what to do** in numbered steps (for a WhatsApp logout: the owner's name and
number to call), links to the exact page that fixes it, and puts the technical
detail last. Trends and anything that heals itself — a new app error, a big
table, a number messaging people who never reply — are recorded on Monitoring
and never emailed. Billing items (trials ending, payments due) are on the admin
Overview's "Needs you" list, not in this inbox. Preview what the emails say
with `npx tsx scripts/preview-alerts.ts out.html`.

**Not being ignorable is the design goal.** An alerter that mails on every tick
is filtered within a day, and a filtered alerter is worse than none — it looks
like protection and delivers silence. So an alert opens **once** per condition
(a six-hour outage is one email, not 360), re-notifies every six hours while it
persists, and says so explicitly when it **clears**.

Alerts go to `OPS_ALERT_EMAIL` if set, and otherwise to **every super-admin
account**. That fallback is deliberate: an alerting system that quietly does
nothing because a variable was never set is the exact failure it exists to
prevent.

### Proving it works

```bash
npm run ops:check    # who would be told, and what is wrong right now. Sends nothing.
npm run ops:test     # sends one real message. Check the inbox, and check spam.
```

Run `ops:test` after any change to the mail setup. An alerter nobody has ever
received a message from is a belief, not a safeguard — the same argument
`backup:verify` makes, for the same reason.

There is also a **weekly all-clear**. It is the check on the checker: everything
above only ever speaks when something is wrong, so a crashed scheduler, an unset
API key and a healthy platform all present as the same empty inbox. A periodic
"nothing is wrong" is what makes silence mean something. If a week goes by with
no all-clear, the monitoring itself is what is broken.

### The worker runs different code from your laptop

`Dockerfile.worker` copies a **subset** of the repository — `worker`, `src/lib`,
`src/emails`, `migrations` and two scripts. Everything else in `src/` is absent
at runtime. Locally the whole repository is on disk, so an import that will
crash the container resolves perfectly on a developer machine and in every test.

This has now caused two production incidents from the same root:

- `pg-copy-streams` was a **devDependency**, and the image installs with
  `npm ci --omit=dev`. Backups threw on every tick for five weeks.
- `src/emails/` was **not copied**, and `src/lib/email.ts` re-exports from it.
  The worker crash-looped for a day when platform alerting began importing
  `sendEmail`.

Two rules close the two halves, and neither may be relaxed:

| Check | Asserts |
|---|---|
| `qa-backup.ts` | Nothing the worker imports is a devDependency |
| `qa-worker-image.ts` | Nothing the worker imports lives outside the copied paths |

`qa-worker-image.ts` walks the real import graph from the entry points named in
the Dockerfile's own `CMD`, so it cannot drift from how the container actually
starts. It also catches files opened by **path at runtime** rather than
imported — `src/emails/render.ts` reads its templates that way, and copying the
module without them would load fine and fail at the first send.

**You do not have to remember to run it.** `npm run deploy` runs it as a
pre-flight whenever the worker is a target and refuses to contact Railway if it
fails. Deploying the bug that caused the outage is now impossible:

```
Refusing to deploy: the worker image would be missing files it imports.
  FAIL every file the worker imports is in its image
       — src/emails/render.ts (via "@/emails/render" from src/lib/email.ts)
```

### Four layers, and what each one catches

| | Catches | When |
|---|---|---|
| `qa-worker-image.ts` (pre-flight) | Missing files the worker imports or opens | Before the deploy starts |
| `qa-backup.ts` | Worker imports that are devDependencies | In `npm run qa` |
| Deploy health probe | Anything else that stops the process booting | Within 90s of deploy |
| `unhandledRejection` handler | A stray promise killing the process later | At runtime, logged not fatal |

The last one matters for a process like this. Node terminates on an unhandled
rejection by default, which would drop **every clinic's WhatsApp socket** over
one un-awaited promise — a reconnect storm and a QR rescan caused by a log line.
The worker now logs and keeps serving. An uncaught *exception* still exits,
because that means state nobody reasoned about, but it says so first.

**What none of this covers:** the container is never actually built and booted
locally — there is no Docker on the development machine — so a failure that
needs the real image to reproduce would still reach production. The 90-second
health probe is the net under that, and the external uptime check below is the
net under *that*.

### The watcher outside the building

**Nothing inside the platform can tell you the worker is down**, because the
worker is what sends the alerts. That loop is closed by
`.github/workflows/uptime.yml`: a scheduled job on GitHub's infrastructure,
which survives the whole of Railway being down, polling
`https://app.clinicti.app/api/health` every five minutes. When it fails, the
workflow fails and GitHub emails the repository owner.

It needs **no credential and no secret**. `/api/health` is unauthenticated by
design and carries nothing worth reading — no counts, no names, no hostnames.

The logic is `scripts/uptime-probe.mjs` rather than inline YAML, so it can be
run on a laptop:

```bash
node scripts/uptime-probe.mjs                                  # production
node scripts/uptime-probe.mjs http://localhost:3000/api/health # locally
```

That mattered immediately. The first version exited **127 on success** — a
libuv assertion from calling `process.exit()` with `AbortSignal.timeout`'s timer
still live — which would have failed the workflow every five minutes on a
perfectly healthy platform until somebody muted it. A monitor whose logic has
never been executed is the same mistake as a backup nobody has restored.

**`worker.ok` had to be fixed to mean anything.** It used to be derived from the
most recent *finished job*, which is only a liveness signal on a platform busy
enough to always have one. This one is not — real traffic is a few dozen jobs a
month — so it returned `null`, and `null` reads as "a fresh deployment". Through
the entire day-long crash loop the endpoint reported `worker: {ok: null}`, which
is exactly what a healthy quiet worker looks like. It now reads
`worker_status.updated_at`, which the process rewrites every 60 seconds whether
or not it has anything to do, and goes false after five missed beats.

Three retries twenty seconds apart before failing, because one failed request is
somebody else's network as often as it is an outage, and an alarm that cries
wolf gets muted.

`qa-ops-alert.ts` asserts that **every function in the scheduler is actually in
the tick list**. That rule exists because the predecessor of this feature — an
hourly `backupHealth()` that logged an alarm — was written, committed with a
message saying it was registered, and never added to the array. It never ran
once. A safeguard that exists in the source and does nothing at runtime is the
same bug as no safeguard, and it has now happened twice in that one file.

---

## Staying up under load

The public surface — the booking link, the signing link, the invoice link, the
logo endpoint — serves anyone who knows a URL and does real database work per
request. Four layers keep one caller from taking the platform down with it, and
they are deliberately at different depths, because each catches what the one
above it cannot.

| Layer | Where | Stops |
|---|---|---|
| Flood gate | `src/middleware.ts` → `lib/flood-gate.ts` | One machine hammering *any* public page, before routing |
| Per-endpoint counters | `lib/booking-public.ts` → `rateLimit()` | One caller abusing one endpoint, with limits sized per endpoint |
| Pool allowance | `lib/public-guard.ts` → `takePublicSlot()` | Anonymous work taking every database connection |
| Statement timeout | `lib/db.ts` → `beginWithCtx` | Any single query pinning a connection indefinitely |

**The pool allowance is the one that matters most**, and it is the least
obvious. `PG_POOL_MAX` is 12 per web process. Twelve concurrent slot scans is
not a large number of visitors, and while they run every logged-in doctor waits
on a connection that is not coming — the clinic goes down because a booking page
got popular. So anonymous work may hold at most a third of the pool and the rest
is refused with a 503 in microseconds. **Shedding, not queueing**: a queue under
sustained load is a slower way to fall over.

`/admin/monitoring` carries a **Public load** tile: in-flight work against the
allowance, plus how many requests have been shed since boot. Zero is the normal
reading. Anything else means the public links are being hit harder than the pool
can serve, which is what an attack looks like from inside. It counts one replica.

```bash
npx tsx scripts/qa-dos.ts     # 31 checks; needs the local stack
```

That suite proves the counting, the windowing, the body ceilings and — the part
worth having — that a slow statement is genuinely cancelled by Postgres rather
than merely configured. It also **fails if any route under `api/public/` stops
counting its callers**, which is the check that would have caught the slot scan
sitting unmetered next to its guarded sibling. Do not relax it.

### What this does not do

**It does not stop a distributed denial of service, and nothing in this
repository can.** Every layer above runs *inside* the container, which means the
traffic has already arrived, already cost bandwidth, and already occupied an
event loop. Against a botnet the honest answer is that packets have to be
dropped before they reach us, and that is a network decision:

- `app.clinicti.app` is a **CNAME straight to Railway**, so the origin takes
  every packet addressed to it. Putting the domain behind Cloudflare's proxy
  (orange cloud) — not just using Cloudflare for R2 — moves the first line of
  defence off the origin entirely and costs nothing on the free plan.
- The counters are **in-process**. They reset on deploy and each replica keeps
  its own, so with N replicas the effective limit is N times what is written
  here. That is acceptable while the web service runs one replica; it stops
  being acceptable the day it does not, and the fix then is a shared store, not
  bigger numbers.
- `FLOOD_MAX`, `FLOOD_WINDOW_MS`, `PUBLIC_DB_CONCURRENCY` and
  `PG_STATEMENT_TIMEOUT_MS` are all environment variables, so tightening any of
  them during an incident is a variable change rather than a deploy.

One deliberate asymmetry: an **unidentifiable caller is never counted** by the
flood gate. Our proxy always appends a forwarded address, so in production there
is always a key — but if that ever stopped being true, folding everyone into one
bucket would rate-limit the entire internet as a single visitor and take every
public page dark, silently, at 300 requests a minute. That failure is worse than
the flood, so it is not risked.

## Signing in with Apple

Both third-party sign-ins are optional and independent. A provider whose
variables are missing has its button removed from the login page rather than
rendered into a redirect loop, so the app runs perfectly well with neither — and
`qa-apple-signin` asserts the password form is still there whatever the providers
are doing.

Apple's becomes non-optional the day Clinicti goes to the App Store. **Review
guideline 4.8** obliges any app offering a third-party sign-in to offer Apple's
as well, and Clinicti offers Google's. Set this up before the first submission,
not after the first rejection.

### What to create, at developer.apple.com

Four values, all four required, or the button does not appear. Everything below
needs a **paid** Apple Developer Program membership; Sign in with Apple is not
available on a free account.

1. **Identifiers ▸ + ▸ App IDs** — create one (e.g. `app.clinicti.ios`) and tick
   the **Sign in with Apple** capability. Nothing in the web flow uses it, and it
   still has to exist: both of the next two steps must be attached to a *primary
   App ID*, and this is it. It is also the identifier the iOS app will ship under.

2. **Identifiers ▸ + ▸ Services IDs** — create one (e.g. `app.clinicti.signin`).
   This is `APPLE_CLIENT_ID`. It is *not* the bundle identifier: a native app and
   this web flow are two separate clients, and only a Services ID can carry a web
   Return URL. Register it, then open it again, tick **Sign in with Apple**, press
   Configure, and set:
   - Primary App ID: the one from step 1
   - Domains and Subdomains: `app.clinicti.app` — hostname only, no `https://`,
     no trailing slash
   - Return URLs: `https://app.clinicti.app/api/auth/apple/callback`

   The Return URL must match `${APP_URL}` exactly, scheme and all. Apple compares
   it as a string, so a trailing slash or a `www.` is a rejected sign-in and not
   a warning.

3. **Verify the domain, which that sheet will insist on.** It offers a
   `apple-developer-domain-association.txt` to download. Commit it to
   `public/.well-known/apple-developer-domain-association.txt`, deploy, confirm
   `https://app.clinicti.app/.well-known/apple-developer-domain-association.txt`
   returns it, then press Verify. Next serves `public/.well-known/` as-is and the
   web image copies it, despite the leading dot — but deploy *before* pressing
   Verify, because Apple fetches it there and then.

4. **Keys ▸ + ▸ Sign in with Apple** — create a key, Configure it against the same
   primary App ID, then download the `.p8`. Its id is `APPLE_KEY_ID`; the file's
   contents are `APPLE_PRIVATE_KEY`. **Apple lets you download it once** — lose it
   and the only way back is a new key. Railway cannot hold a literal newline, so
   paste it with `\n` escapes; both forms parse.

5. **`APPLE_TEAM_ID`** — ten characters, top right of the developer portal, or on
   the Membership page.

Set all four on the **web** service only. The worker never touches auth.

### It cannot be tested against localhost

Apple rejects an `http://` Return URL, and the handshake cookie is
`SameSite=None`, which browsers require to be `Secure`. Both are deliberate: the
callback is a cross-site POST, and a `Lax` cookie is withheld on exactly that
request, so a cookie written the way the Google one is would make every genuine
sign-in fail as a state mismatch. Test on the deployed app, or through a tunnel
with a real certificate.

`npm run qa` covers everything that does not need a real Apple ID — every refusal
the callback owes, the 303 the POST must be answered with, and the ES256 client
secret, which is signed against a throwaway key so the encoding is proved without
an account.

### Tell people to share their address

Apple offers "Hide My Email", which hands us a `@privaterelay.appleid.com`
forwarder. Clinicti matches a first-time sign-in against the address an
invitation was sent to, so a relay address matches nothing and the login page
says to choose "Share My Email" instead. Somebody who has already signed in once
is unaffected — after that the match is on Apple's own identifier, and they can
hide the address freely.

### Still to do before submitting

Guideline 4.8 is the part that needed code. Two neighbours do not:

- **Account deletion.** Guideline 5.1.1(v) requires an in-app route to delete the
  account for any app that creates one. Clinicti does not let anyone create one —
  staff arrive by invitation and are removed by their clinic — which is the
  argument to make in the review notes rather than something to assume will pass
  unremarked.
- **A privacy nutrition label** covering what the clinic's staff app collects.
  `https://privacy.clinicti.app` is the policy; the label is filled in separately,
  in App Store Connect.
