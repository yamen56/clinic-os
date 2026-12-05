import type { PoolClient } from "pg";
import { saveFile } from "../storage";
import { notifyUser } from "../notify";
import { NT, asLocale } from "../notification-text";
import { teamRunners } from "./load";
import type { Judgement } from "./evidence";

/*
  Writing a punch (HR step 3a, 2026-12-05) — one path for the phone, the
  reception code and the kiosk, so every way stores the same thing and the
  owner hears about a doubtful one the same way. Server-only.
*/

/** In or out, from the last punch that counts in the last 20 hours. */
export async function lastCountedKind(c: PoolClient, clinicId: string, memberId: string): Promise<"in" | "out" | undefined> {
  const r = await c.query(
    `select p.kind from attendance_punches p
      where p.clinic_id = $1 and p.member_id = $2 and p.at > now() - interval '20 hours'
        and not exists (select 1 from attendance_fixes f where f.punch_id = p.id and f.kind = 'void' and f.status = 'approved')
      order by p.at desc limit 1`,
    [clinicId, memberId]
  );
  return r.rows[0]?.kind;
}

/** Two presses at once must not make two clock-ins: one person's punches, one at a time. */
export async function lockMemberPunches(c: PoolClient, memberId: string) {
  await c.query(`select pg_advisory_xact_lock(hashtext('att:' || $1::text))`, [memberId]);
}

/** A JPEG data URL from the camera, decoded — or null when it is anything else or too big. */
export function decodePhoto(dataUrl: unknown): Buffer | null {
  if (typeof dataUrl !== "string") return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  const buf = Buffer.from(m[1], "base64");
  // A JPEG starts FF D8; a phone's downscaled selfie is well under this.
  if (buf.length < 1000 || buf.length > 600_000 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  return buf;
}

export async function recordPunch(
  c: PoolClient,
  p: {
    clinicId: string;
    memberId: string;
    kind: "in" | "out";
    way: "phone" | "desk" | "kiosk";
    judgement: Judgement;
    evidence: Record<string, unknown>;
    ip: string | null;
    userAgent: string | null;
    createdBy: string | null;
    photo: Buffer | null;
  }
): Promise<{ id: string; at: Date }> {
  const ins = await c.query(
    `insert into attendance_punches (clinic_id, member_id, kind, way, confidence, reasons, evidence, ip, user_agent, created_by)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10) returning id, at`,
    [p.clinicId, p.memberId, p.kind, p.way, p.judgement.confidence, p.judgement.reasons, JSON.stringify(p.evidence), p.ip, p.userAgent, p.createdBy]
  );
  const id = ins.rows[0].id as string;
  if (p.photo) {
    const saved = await saveFile(p.clinicId, "attendance", `${id}.jpg`, p.photo);
    await c.query(`insert into attendance_photos (punch_id, clinic_id, storage_path) values ($1, $2, $3)`, [id, p.clinicId, saved.storagePath]);
  }
  return { id, at: ins.rows[0].at };
}

/** Tell whoever runs the team that a clock-in needs a look — not the person it is about. */
export async function tellTeamAboutPunch(
  c: PoolClient,
  o: { clinicId: string; slug: string; punchId: string; kind: "in" | "out"; name: string; aboutUserId: string }
) {
  for (const m of await teamRunners(c, o.clinicId)) {
    if (m.userId === o.aboutUserId) continue;
    const L = NT[asLocale(m.locale)];
    await notifyUser(c, m.userId, {
      clinicId: o.clinicId,
      kind: "attendance_team",
      title: o.kind === "in" ? L.attCheckIn(o.name) : L.attCheckOut(o.name),
      body: L.attCheckBody,
      url: `/c/${o.slug}/hr/attendance`,
      dedupeKey: `att-check:${o.punchId}`,
    });
  }
}
