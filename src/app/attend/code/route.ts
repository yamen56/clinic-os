import { NextResponse } from "next/server";
import { cookies, headers } from "next/headers";
import QRCode from "qrcode";
import { withSystem } from "@/lib/db";
import { appUrl } from "@/lib/urls";
import { ipFromHeaders } from "@/lib/request-meta";
import { SCREEN_COOKIE, codeNow } from "@/lib/attendance/desk-code";
import { screenFromCookie } from "@/lib/attendance/screen";

export const dynamic = "force-dynamic";

/**
 * The reception screen's code right now (HR step 3a): the QR to scan — a link
 * into the person's own HR page carrying this window's token — the four digits
 * to type, and when they change. Asking is also the screen's heartbeat: the
 * address it asks from is the clinic's, for the phones that clock in after.
 */
export async function GET() {
  const screen = await screenFromCookie((await cookies()).get(SCREEN_COOKIE)?.value);
  if (screen === "unpaired") return NextResponse.json({ error: "unpaired" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  if (screen === "off") return NextResponse.json({ error: "off" }, { status: 409, headers: { "Cache-Control": "no-store" } });

  const ip = ipFromHeaders(await headers());
  await withSystem((c) => c.query(`update attendance_screens set last_seen_at = now(), last_ip = coalesce($2, last_ip) where id = $1`, [screen.id, ip]));

  const now = codeNow(screen.secret);
  const desk = screen.settings.ways.includes("desk");
  const link = `${appUrl()}/c/${screen.slug}/hr/clock?s=${screen.id}&k=${now.token}`;
  const svg = desk ? await QRCode.toString(link, { type: "svg", margin: 1, errorCorrectionLevel: "M" }) : null;
  return NextResponse.json(
    { svg, digits: desk ? now.digits : null, changesInMs: now.changesInMs },
    { headers: { "Cache-Control": "no-store" } }
  );
}
