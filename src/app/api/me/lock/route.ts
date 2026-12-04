import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { withSystem } from "@/lib/db";

/**
 * Locks this session now (migration 0133): the browser's idle timer ran out,
 * or the person pressed Lock.
 *
 * `active_at` moves 65 minutes back: past every clinic's lock (at most 60
 * minutes plus two of grace), so each HIPAA-mode clinic refuses the session
 * until /api/me/unlock. Not to the epoch, which the 12-hour rule would read
 * as a session to end rather than lock. `least` never moves it forward.
 *
 * The lock screen is already up by the time this is sent. This makes it hold
 * for every other tab, and for anyone who copies the cookie.
 */
export async function POST() {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  await withSystem((c) =>
    c.query(
      `update sessions set active_at = least(active_at, now() - interval '65 minutes') where id = $1`,
      [s.sessionId]
    )
  );
  return NextResponse.json({ ok: true });
}
