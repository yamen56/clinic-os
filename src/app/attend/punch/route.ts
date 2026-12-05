import { NextResponse } from "next/server";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { withSystem } from "@/lib/db";
import { verifyPassword } from "@/lib/auth";
import { rateLimitShared } from "@/lib/rate-limit-shared";
import { ipFromHeaders, trimUserAgent } from "@/lib/request-meta";
import { SCREEN_COOKIE } from "@/lib/attendance/desk-code";
import { screenFromCookie } from "@/lib/attendance/screen";
import { judgeKiosk } from "@/lib/attendance/evidence";
import { decodePhoto, lastCountedKind, lockMemberPunches, recordPunch, tellTeamAboutPunch } from "@/lib/attendance/punch";

export const dynamic = "force-dynamic";

const body = z.object({
  memberId: z.string().uuid(),
  pin: z.string().regex(/^\d{4,8}$/),
  photo: z.string().max(900_000).optional(),
});

const json = (b: unknown, status = 200) => NextResponse.json(b, { status, headers: { "Cache-Control": "no-store" } });

/**
 * The kiosk (HR step 3a): a name tapped on the reception screen and that
 * person's PIN — the one they set for signing on the clinic's tablet. In or
 * out follows their last punch. The place is the clinic's own screen; the
 * person is only as sure as a PIN, so it is "likely" — "verified" with the
 * photo safeguard on and a photo taken.
 */
export async function POST(req: Request) {
  const screen = await screenFromCookie((await cookies()).get(SCREEN_COOKIE)?.value);
  if (screen === "unpaired") return json({ error: "unpaired" }, 401);
  if (screen === "off" || !screen.settings.ways.includes("kiosk")) return json({ error: "off" }, 409);
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "invalid" }, 400);
  const { memberId, pin } = parsed.data;
  const photo = parsed.data.photo ? decodePhoto(parsed.data.photo) : null;
  if (parsed.data.photo && !photo) return json({ error: "invalid" }, 400);
  // A PIN is four digits: a handful of tries per person per screen, then a wait.
  if (!(await rateLimitShared(`kiosk:${screen.id}:${memberId}`, 5, 10 * 60_000))) return json({ error: "too_many" }, 429);

  const h = await headers();
  const ip = ipFromHeaders(h);
  const ua = trimUserAgent(h.get("user-agent"));

  const r = await withSystem(async (c) => {
    const m = (
      await c.query(
        `select m.id, u.id as user_id, u.full_name, u.kiosk_pin_hash
           from clinic_members m join users u on u.id = m.user_id
          where m.id = $1 and m.clinic_id = $2 and m.active`,
        [memberId, screen.clinicId]
      )
    ).rows[0] as { id: string; user_id: string; full_name: string; kiosk_pin_hash: string | null } | undefined;
    if (!m) return { error: "not_found" as const };
    if (!m.kiosk_pin_hash) return { error: "no_pin" as const };
    if (!verifyPassword(pin, m.kiosk_pin_hash)) return { error: "wrong_pin" as const };

    await lockMemberPunches(c, m.id);
    const kind = (await lastCountedKind(c, screen.clinicId, m.id)) === "in" ? "out" : "in";
    const j = judgeKiosk({ photo: { required: screen.settings.photo, taken: !!photo } });
    const punch = await recordPunch(c, {
      clinicId: screen.clinicId,
      memberId: m.id,
      kind,
      way: "kiosk",
      judgement: j,
      evidence: { screen: screen.id },
      ip,
      userAgent: ua,
      createdBy: m.user_id,
      photo,
    });
    if (j.confidence === "check") {
      await tellTeamAboutPunch(c, { clinicId: screen.clinicId, slug: screen.slug, punchId: punch.id, kind, name: m.full_name, aboutUserId: m.user_id });
    }
    return { kind, at: new Date(punch.at).toISOString(), name: m.full_name, confidence: j.confidence };
  });
  if ("error" in r) return json(r, r.error === "not_found" ? 404 : 403);
  return json(r);
}
