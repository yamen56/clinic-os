import makeWASocket, { proto, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { withSystem } from "../db";
import { hasFeature } from "../features";
import { useDbAuthState } from "./auth-state";
import { handleUpsert } from "./inbound";
import { handleChatsRead, handleReceipts } from "./receipts";
import { learnLidMapping, pairsFromContacts, resolvePendingLids } from "./lid-mapping";
import { planClose } from "./reconnect";
import { waVersion } from "./version";
import { notifyUser } from "../../src/lib/notify";

const logger = pino({ level: "silent" });

/**
 * How long a dropped connection may take to come back before anyone is told.
 *
 * WhatsApp ends healthy connections by itself, about every fifty minutes for
 * each clinic, and they reconnect in a second or two. Writing "connecting" for
 * those seconds made every one of them visible: the settings badge flickered,
 * and anything the web app gates on a connected session — sending a file, a
 * "running late" notice, the signed copy of a consent form — was refused for
 * a gap the queue would have absorbed. Messages asked for in that window wait
 * in the queue and go out on reconnect, as they always did. Only a drop that
 * outlasts this is recorded as one.
 */
const QUIET_RECONNECT_MS = Number(process.env.WA_QUIET_RECONNECT_MS || 45_000);

/**
 * How long WhatsApp may be down before the clinic's owner gets a notification.
 * Shorter outages are recorded and fixed by the worker; the owner can do
 * nothing about them, and every message they would have worried about is
 * waiting in the queue.
 */
const TELL_OWNER_AFTER_MS = Number(process.env.WA_TELL_OWNER_AFTER_MS || 10 * 60_000);

/** How far back a 440 counts toward the next one's wait. */
const REPLACED_WINDOW_MS = 30 * 60_000;

type MakeSocket = (config: Parameters<typeof makeWASocket>[0]) => WASocket;

/** The parts of a close Baileys reports, as words for a log line. */
function describeClose(err: unknown): string {
  const e = err as { message?: string; data?: unknown } | undefined;
  if (!e) return "";
  let data = "";
  if (e.data !== undefined && e.data !== null) {
    try {
      data = JSON.stringify(e.data, (_k, v) =>
        v && typeof v === "object" && v.type === "Buffer" ? "<bytes>" : v
      );
    } catch {
      data = String(e.data);
    }
  }
  return [e.message, data && data !== "{}" ? data.slice(0, 300) : ""].filter(Boolean).join(" ");
}

/**
 * One Baileys session per clinic. Sessions are fully isolated: any crash is
 * caught, recorded on whatsapp_sessions, and retried with backoff — one
 * clinic's failure never touches the others.
 */
export class WASession {
  sock: WASocket | null = null;
  /*
    Open between the socket's "open" and its "close". `sock.user` alone stays
    set on a socket that has already closed, so the outbox kept handing
    messages to a dead connection during every reconnect — each one an error
    that used up one of the message's attempts.
  */
  private open = false;
  private stopping = false;
  /*
    Which socket is the current one. Raised by every start and by stop, and
    checked after every await and in every event handler, so a socket that is
    no longer current can neither act nor write the session row.

    Without it, `stop()` arriving while `start()` was still loading the auth
    state let `start()` carry on and open a socket on an instance nobody held
    any more. Unreachable and still connected, it fought the clinic's real
    socket over the same link, each knocking the other off with a 440. And a
    stopped socket's late "close" wrote "disconnected" over whatever the new
    instance had written by then, a QR code or a live connection included.
  */
  private gen = 0;
  /** Failed attempts since the socket was last open. */
  private failures = 0;
  /** When the current outage began; null while connected. */
  private downSince: number | null = null;
  private lastWhy = "";
  private lastCode = 0;
  private replacedAt: number[] = [];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private quietTimer: NodeJS.Timeout | null = null;
  private ownerTimer: NodeJS.Timeout | null = null;
  private clearAuth: (() => Promise<void>) | null = null;
  private flushAuth: (() => Promise<void>) | null = null;

  constructor(
    public clinicId: string,
    /** Swapped in by qa-wa-reconnect to drive a session with a fake socket. */
    private makeSocket: MakeSocket = makeWASocket
  ) {}

  /**
   * True when this clinic has not warmed up this particular number yet.
   *
   * `is distinct from` rather than `<>`, so a null on either side counts as a
   * difference — the first connection after the warm-up columns were added has
   * no anchor, and that is precisely the case that should start one.
   */
  private async isNewNumber(e164: string): Promise<boolean> {
    return withSystem(async (c) => {
      const r = await c.query(
        `select 1 from whatsapp_sessions
          where clinic_id = $1 and (warmup_number is distinct from $2 or warmup_started_at is null)`,
        [this.clinicId, e164]
      );
      return r.rowCount === 1;
    });
  }

  private async setSession(patch: Record<string, unknown>) {
    const cols = Object.keys(patch);
    if (!cols.length) return;
    const sets = cols.map((k, i) => `${k} = $${i + 2}`).join(", ");
    await withSystem((c) =>
      c.query(`update whatsapp_sessions set ${sets}, updated_at = now() where clinic_id = $1`, [
        this.clinicId,
        ...cols.map((k) => patch[k]),
      ])
    );
  }

  private clearTimers() {
    for (const t of [this.reconnectTimer, this.quietTimer, this.ownerTimer]) if (t) clearTimeout(t);
    this.reconnectTimer = this.quietTimer = this.ownerTimer = null;
  }

  /** What the settings page shows while reconnecting. */
  private reconnectNote(): string {
    return `Reconnecting (attempt ${this.failures}, ${this.lastWhy}, code ${this.lastCode})`;
  }

  /** True once the outage has lasted long enough to be shown. */
  private get outageVisible(): boolean {
    return this.downSince !== null && Date.now() - this.downSince >= QUIET_RECONNECT_MS;
  }

  private scheduleStart(delayMs: number) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const my = this.gen;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopping && my === this.gen) void this.start();
    }, delayMs);
  }

  async start(): Promise<void> {
    if (this.stopping) return;
    const my = ++this.gen;
    this.open = false;
    try {
      const { state, saveCreds, clear, flush } = await useDbAuthState(this.clinicId);
      this.clearAuth = clear;
      this.flushAuth = flush;
      const version = await waVersion();
      /*
        The name the clinic's phone lists under Linked devices: the clinic's
        own on Clinic Pro (lib/white-label), Clinicti otherwise. Read when the
        link is made; an existing link keeps the name it was made with.
      */
      const deviceName = await withSystem(async (c) =>
        (
          await c.query(
            `select case when ${hasFeature("branding")} then left(coalesce(nullif(cl.name_ar, ''), cl.name), 40) else 'Clinicti' end as n
               from clinics cl where cl.id = $1`,
            [this.clinicId]
          )
        ).rows[0]?.n as string | undefined
      ).catch(() => undefined);

      // Stopped, or started again, while the above was loading.
      if (this.stopping || my !== this.gen) return;

      const sock = this.makeSocket({
        version,
        auth: state,
        logger,
        browser: [deviceName || "Clinicti", "Chrome", "1.0.0"],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        /*
          When a patient's phone cannot decrypt something we sent, it asks for
          it again, and Baileys needs the content to re-encrypt. Its own cache of
          recent sends lives in memory and dies with every deploy, so a message
          sent just before one sat on the patient's screen as "Waiting for this
          message" for good. Text we rebuild from the thread. Pictures, videos
          and documents — invoices, prescriptions, signed forms — are answered
          from the exact message we sent, kept for this (migration 0104); before
          that they were never answered at all.
        */
        getMessage: async (key) => (key.id ? retryContent(this.clinicId, key.id) : undefined),
      });
      this.sock = sock;

      sock.ev.on("creds.update", () => {
        saveCreds().catch((e) => console.error(`[wa ${this.clinicId}] saveCreds`, e.message));
      });

      sock.ev.on("connection.update", (u) => {
        void (async () => {
          // A socket that is no longer this clinic's current one has nothing to say.
          if (my !== this.gen) return;
          try {
            if (u.qr) {
              await this.setSession({ status: "qr", qr: u.qr, error: null });
            }
            if (u.connection === "open") await this.onOpen(sock);
            if (u.connection === "close") await this.onClose(u.lastDisconnect?.error, !!state.creds.me?.id);
          } catch (e) {
            console.error(`[wa ${this.clinicId}] connection.update`, (e as Error).message);
          }
        })();
      });

      sock.ev.on("messages.upsert", (m) => {
        handleUpsert(this.clinicId, sock, m).catch((e) =>
          console.error(`[wa ${this.clinicId}] inbound`, (e as Error).message)
        );
      });

      // Delivered and read arrive here, long after the send returned; so does a patient's message read on the clinic's phone.
      sock.ev.on("messages.update", (u) => {
        handleReceipts(this.clinicId, u).catch((e) =>
          console.error(`[wa ${this.clinicId}] receipts`, (e as Error).message)
        );
      });
      // A chat marked read on the phone's chat list.
      sock.ev.on("chats.update", (u) => {
        handleChatsRead(this.clinicId, u).catch((e) =>
          console.error(`[wa ${this.clinicId}] chat read`, (e as Error).message)
        );
      });

      /*
        The two places WhatsApp tells us which phone number is behind a LID.
        A LID-addressed thread works without this — it is how the message
        reached us — but the number is what ties it to a patient file.
      */
      // The library resolves phone↔LID itself now and announces each pairing it
      // learns, which is both earlier and more reliable than the contact sync.
      sock.ev.on("lid-mapping.update", (m) => {
        learnLidMapping(this.clinicId, [{ lid: m.lid, jid: m.pn }]).catch((e) =>
          console.error(`[wa ${this.clinicId}] lid mapping`, (e as Error).message)
        );
      });
      const onContacts = (cts: Parameters<typeof pairsFromContacts>[0]) => {
        const pairs = pairsFromContacts(cts);
        if (pairs.length)
          learnLidMapping(this.clinicId, pairs).catch((e) =>
            console.error(`[wa ${this.clinicId}] lid contacts`, (e as Error).message)
          );
      };
      sock.ev.on("contacts.upsert", onContacts);
      sock.ev.on("contacts.update", onContacts);
    } catch (e) {
      if (this.stopping || my !== this.gen) return;
      console.error(`[wa ${this.clinicId}] start failed`, (e as Error).message);
      /*
        Usually the database, mid-blip. Treated as one more failed attempt of
        an outage, so it is quiet at first and visible if it lasts.
      */
      this.failures++;
      this.lastWhy = "could not start";
      this.lastCode = 0;
      this.beginOutage();
      if (this.outageVisible) {
        await this.setSession({ status: "connecting", error: this.reconnectNote() }).catch(() => {});
      }
      this.scheduleStart(Math.min(this.failures * 10, 120) * 1000);
    }
  }

  private async onOpen(sock: WASocket) {
    const downFor = this.downSince === null ? null : Date.now() - this.downSince;
    this.open = true;
    this.failures = 0;
    this.downSince = null;
    this.clearTimers();
    const me = sock.user?.id ?? "";
    const phone = me.split(":")[0].split("@")[0];
    /*
      A number we have not seen on this clinic before starts its
      warm-up ramp now. Compared against `warmup_number` rather than
      against `phone_number`, because that column is cleared on logout
      — reconnecting after one would otherwise look like a brand-new
      number and throttle an established clinic back to twenty
      messages a day. See lib/whatsapp-ramp.
    */
    const e164 = phone ? `+${phone}` : null;
    const fresh = e164 ? await this.isNewNumber(e164) : false;
    await this.setSession({
      status: "connected",
      qr: null,
      error: null,
      ...(fresh ? { warmup_number: e164, warmup_started_at: new Date().toISOString() } : {}),
      phone_number: e164,
      display_name: sock.user?.name ?? null,
      connected_at: new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
      consecutive_errors: 0,
    });
    console.log(
      `[wa ${this.clinicId}] connected as +${phone}` +
        (downFor === null ? "" : ` after ${(downFor / 1000).toFixed(1)}s down`)
    );
    /*
      Now that there is a socket, ask what the identity-addressed
      threads are actually numbered. A short delay lets the library
      finish its own sync first, so the batch is answered from a warm
      mapping store rather than a cold one.
    */
    const my = this.gen;
    setTimeout(() => {
      if (my !== this.gen || !this.open) return;
      resolvePendingLids(this.clinicId, sock)
        .then((n) => n && console.log(`[wa ${this.clinicId}] resolved ${n} identity thread(s)`))
        .catch((e) => console.error(`[wa ${this.clinicId}] lid sweep`, (e as Error).message));
    }, 20_000).unref();
  }

  /** The first close of an outage starts its clocks; later ones leave them running. */
  private beginOutage() {
    if (this.downSince !== null) return;
    this.downSince = Date.now();
    const stillDown = () => !this.open && !this.stopping && this.downSince !== null;
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      if (!stillDown()) return;
      this.setSession({ status: "connecting", qr: null, error: this.reconnectNote() }).catch((e) =>
        console.error(`[wa ${this.clinicId}] mark reconnecting`, (e as Error).message)
      );
    }, QUIET_RECONNECT_MS);
    this.quietTimer.unref();
    this.ownerTimer = setTimeout(() => {
      this.ownerTimer = null;
      if (!stillDown()) return;
      console.log(`[wa ${this.clinicId}] still down after ${TELL_OWNER_AFTER_MS / 60_000} min (${this.lastWhy}, code ${this.lastCode}); telling the owner`);
      void notifyOwners(this.clinicId, "outage");
    }, TELL_OWNER_AFTER_MS);
    this.ownerTimer.unref();
  }

  private async onClose(error: unknown, linked: boolean) {
    this.open = false;
    // stop() is closing it, and writes the session row itself.
    if (this.stopping) return;

    const code = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode ?? 0;
    const detail = describeClose(error);
    const now = Date.now();
    if (code === 440) {
      this.replacedAt = this.replacedAt.filter((t) => now - t < REPLACED_WINDOW_MS);
      this.replacedAt.push(now);
    }
    const plan = planClose({ code, failures: this.failures, linked, replacedRecently: this.replacedAt.length });

    if (plan.action === "logged_out") {
      this.clearTimers();
      this.downSince = null;
      console.log(`[wa ${this.clinicId}] logged out by WhatsApp or the phone (${detail || "no detail"})`);
      await this.clearAuth?.();
      await this.setSession({
        status: "logged_out",
        qr: null,
        desired: false,
        error: "Logged out from the phone",
      });
      await notifyOwners(this.clinicId, "logged_out");
      return;
    }

    if (plan.failure) this.failures++;
    this.lastWhy = plan.why;
    this.lastCode = code;

    if (linked) {
      this.beginOutage();
      // Quiet for the first few seconds; after that, each attempt says how it is going.
      if (this.outageVisible) {
        await this.setSession({ status: "connecting", qr: null, error: this.reconnectNote() });
      }
    } else {
      // No link to protect yet: say so straight away, so the QR screen does not show a stale code.
      await this.setSession({ status: "connecting", qr: null, error: null });
    }

    if (plan.refreshVersion) await waVersion({ fresh: true });

    console.log(
      `[wa ${this.clinicId}] closed (code ${code}: ${plan.why}${detail ? `; ${detail}` : ""}), ` +
        `retry in ${(plan.delayMs / 1000).toFixed(1)}s` +
        (plan.failure ? ` (attempt ${this.failures})` : "")
    );
    this.scheduleStart(plan.delayMs);
  }

  async stop(opts: { logout?: boolean } = {}): Promise<void> {
    this.stopping = true;
    this.open = false;
    // Whatever this socket says from here on belongs to a session that has ended.
    this.gen++;
    this.clearTimers();
    const sock = this.sock;
    this.sock = null;
    try {
      if (opts.logout && sock) {
        await sock.logout().catch(() => {});
        console.log(`[wa ${this.clinicId}] unlinked from the clinic's phone on request`);
      }
      sock?.end(undefined);
    } catch {}
    if (opts.logout) await this.clearAuth?.().catch(() => {});
    // Let the last creds reach the database before the process lets go of it.
    await this.flushAuth?.().catch(() => {});
    await this.setSession({
      status: "disconnected",
      qr: null,
      ...(opts.logout ? { desired: false, phone_number: null, connected_at: null } : {}),
    });
  }

  get connected(): boolean {
    return this.open && !!this.sock?.user;
  }
}

/**
 * What to re-encrypt when a patient's phone asks for a message again. The
 * exact message we sent when it was kept (media, since 0104); otherwise text
 * rebuilt from the thread; otherwise nothing, which leaves that copy unread.
 */
export async function retryContent(clinicId: string, waId: string): Promise<proto.IMessage | undefined> {
  const row = await withSystem(async (c) =>
    (
      await c.query(
        `select body, msg_type, wa_payload from messages
          where clinic_id = $1 and wa_message_id = $2 and direction = 'out'
          limit 1`,
        [clinicId, waId]
      )
    ).rows[0] as { body: string; msg_type: string; wa_payload: Buffer | null } | undefined
  ).catch(() => undefined);
  if (!row) return undefined;
  if (row.wa_payload) {
    try {
      return proto.Message.decode(row.wa_payload);
    } catch {
      // Fall through to the text rebuild, which is all there was before.
    }
  }
  if (row.msg_type !== "text" || !row.body) return undefined;
  return { conversation: row.body };
}

/**
 * Tells the clinic's owner, and the platform's admins, that WhatsApp is down.
 *
 * Two different messages, because they ask for opposite things. A logout needs
 * somebody to scan the code again. An outage needs nobody to do anything — and
 * the old text, "stopped until re-linking", for both, invited an owner to unlink
 * and re-link a connection that was only waiting on WhatsApp's servers, which
 * turns a self-healing outage into one that needs a person.
 */
async function notifyOwners(clinicId: string, why: "logged_out" | "outage") {
  await withSystem(async (c) => {
    const clinic = (
      await c.query(`select name, name_ar, slug from clinics where id = $1`, [clinicId])
    ).rows[0];
    if (!clinic) return;
    // clinic owner + agency admins — automations depend on this connection
    const staff = await c.query(
      `select user_id from clinic_members where clinic_id = $1 and is_owner and active
       union select id from users where is_super_admin`,
      [clinicId]
    );
    const name = clinic.name_ar || clinic.name;
    const text =
      why === "logged_out"
        ? {
            title: `انقطع اتصال واتساب — ${name}`,
            body: "فُصل الجهاز من هاتف العيادة. امسح الرمز من الإعدادات ← واتساب لإعادة الربط.",
          }
        : {
            title: `واتساب متوقف مؤقتاً — ${name}`,
            body: "نعيد الاتصال تلقائياً ولا حاجة لفعل شيء. الرسائل في الانتظار وتُرسل فور عودته.",
          };
    /*
      Once an hour, not once per drop. A connection that flaps — a bad night at
      WhatsApp's end — would otherwise raise this every few minutes about a
      thing the owner had already been told and could not act on any faster.
    */
    const hour = new Date().toISOString().slice(0, 13);
    for (const row of staff.rows) {
      await notifyUser(c, (row.user_id ?? row.id) as string, {
        clinicId,
        kind: "whatsapp_disconnected",
        ...text,
        url: `/c/${clinic.slug}/settings/whatsapp`,
        dedupeKey: `wa_disconnected:${clinicId}:${hour}`,
      });
    }
  }).catch((e) => console.error("[wa] notifyOwners", e.message));
}

/** Session registry. */
export const sessions = new Map<string, WASession>();

export async function ensureSession(clinicId: string): Promise<WASession> {
  let s = sessions.get(clinicId);
  if (!s) {
    s = new WASession(clinicId);
    sessions.set(clinicId, s);
    await s.start();
  }
  return s;
}

export async function stopSession(clinicId: string, opts: { logout?: boolean } = {}) {
  const s = sessions.get(clinicId);
  if (s) {
    await s.stop(opts);
    sessions.delete(clinicId);
  } else if (opts.logout) {
    await withSystem(async (c) => {
      await c.query(`delete from whatsapp_auth_state where clinic_id = $1`, [clinicId]);
      await c.query(
        `update whatsapp_sessions set status = 'disconnected', qr = null, desired = false, phone_number = null where clinic_id = $1`,
        [clinicId]
      );
    });
  }
}
