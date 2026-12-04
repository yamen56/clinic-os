import { NextResponse } from "next/server";
import { sealOtp, otpMatches } from "@/lib/otp-code";
import { randomInt } from "node:crypto";
import { withSystem } from "@/lib/db";
import { loadPublicLink, clientIp } from "@/lib/booking-public";
import { rateLimitShared } from "@/lib/rate-limit-shared";
import { queueWhatsAppMessage } from "@/lib/outbound";
import { systemMessage } from "@/lib/system-messages";
import { finalizeBooking, type BookingPayload } from "../finalize";
import { readJsonCapped } from "@/lib/public-guard";

/** Step 2: check the WhatsApp OTP, then finalize the booking. */
export async function POST(req: Request, ctx: { params: Promise<{ bslug: string }> }) {
  const { bslug } = await ctx.params;
  const ip = clientIp(req);
  if (!(await rateLimitShared(`verify:${bslug}:${ip}`, 20, 10 * 60_000))) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }
  const data = await loadPublicLink(bslug);
  if (!data) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const read = await readJsonCapped<{
    verificationId?: string;
    code?: string;
    /** Another time for the same booking, after the first one went — see below. */
    startISO?: string;
    doctorId?: string | null;
  }>(req, 8 * 1024);
  if (!read.ok) return read.res;
  const body = read.body;
  if (!body.verificationId || !body.code) {
    return NextResponse.json({ error: "missing" }, { status: 400 });
  }
  /*
    A replacement time names its doctor, and that doctor has to be one this
    link offers — the same check `/start` makes, before anything is written.
  */
  const retime = typeof body.startISO === "string" && body.startISO ? body.startISO : null;
  if (retime && body.doctorId && !data.doctors.some((d) => d.id === body.doctorId)) {
    return NextResponse.json({ error: "bad_doctor" }, { status: 400 });
  }

  const check = await withSystem(async (c) => {
    const v = (
      await c.query(
        `select * from booking_verifications where id = $1 and clinic_id = $2 for update`,
        [body.verificationId, data.clinic.id]
      )
    ).rows[0];
    if (!v || v.verified_at) return { error: "not_found" as const };
    if (new Date(v.expires_at) < new Date()) {
      // Expired: issue a fresh code so the patient isn't stranded
      const code = String(randomInt(100000, 999999));
      const nv = await c.query(
        `insert into booking_verifications (clinic_id, phone_e164, code, payload, expires_at)
         values ($1, $2, $3, $4, now() + interval '10 minutes') returning id`,
        [data.clinic.id, v.phone_e164, sealOtp(code), JSON.stringify(v.payload)]
      );
      const lang = (v.payload as BookingPayload).locale === "en" ? "en" : "ar";
      const msg = await systemMessage(c, {
        clinicId: data.clinic.id,
        key: "booking_otp",
        lang,
        vars: {
          code,
          "clinic.name": lang === "en" ? data.clinic.name : data.clinic.name_ar || data.clinic.name,
        },
      });
      await queueWhatsAppMessage(c, {
        clinicId: data.clinic.id,
        phoneE164: v.phone_e164,
        senderKind: "system",
        body: msg.body,
      });
      return { error: "expired" as const, newVerificationId: nv.rows[0].id as string };
    }
    if (v.attempts >= 5) return { error: "too_many" as const };
    if (!otpMatches(v.code, body.code)) {
      await c.query(`update booking_verifications set attempts = attempts + 1 where id = $1`, [v.id]);
      return { error: "wrong_code" as const };
    }
    await c.query(`update booking_verifications set verified_at = now() where id = $1`, [v.id]);
    return { phone: v.phone_e164 as string, payload: v.payload as BookingPayload };
  });

  if ("error" in check) {
    const status = check.error === "wrong_code" ? 422 : check.error === "expired" ? 410 : 400;
    return NextResponse.json(check, { status });
  }

  const payload: BookingPayload = retime
    ? { ...check.payload, startISO: retime, doctorId: body.doctorId ?? null }
    : check.payload;
  const result = await finalizeBooking(data, check.phone, payload, "verified");
  if ("error" in result) {
    /*
      The code was right and the time had gone — somebody else took it while
      this patient was finding their WhatsApp. The code proved the number, not
      the time, so it is put back in play: the page sends the patient to pick
      another time and posts the same code again with `startISO`, rather than
      making them wait for a second code that the per-number limit may refuse.
      It still expires when it would have, and still works exactly once.
    */
    if (result.error === "slot_taken") {
      await withSystem((c) =>
        c.query(`update booking_verifications set verified_at = null where id = $1 and clinic_id = $2`, [
          body.verificationId,
          data.clinic.id,
        ])
      );
    }
    return NextResponse.json(result, { status: 409 });
  }
  return NextResponse.json(result);
}
