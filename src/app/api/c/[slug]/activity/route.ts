import { NextResponse } from "next/server";
import { apiClinic } from "@/lib/clinic-api";
import { LOCK_GRACE_MINUTES } from "@/lib/auth";
import { withSystem } from "@/lib/db";

/**
 * "Someone is using this screen": the lock screen's heartbeat (migration 0133).
 *
 * The browser sends this at most once a minute, and only after a person
 * touched, clicked, typed or scrolled. It is the only thing that moves
 * `sessions.active_at`. Event streams, polling and page loads never do.
 *
 * The update is conditional, so a heartbeat can't revive a session that has
 * already locked: a tab that slept through its lock sends one late, gets 423,
 * and shows the lock screen. apiClinic has already refused a session idle past
 * the limit; the condition also covers a lock that landed between the two.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const g = await apiClinic(slug);
  if (!g.ok) return g.res;
  const { access } = g;
  if (!access.clinic.hipaaMode) return NextResponse.json({ ok: true });

  const limitSeconds = ((access.clinic.idleLockMinutes || 15) + LOCK_GRACE_MINUTES) * 60;
  const moved = await withSystem((c) =>
    c.query(
      `update sessions set active_at = now()
        where id = $1 and active_at > now() - make_interval(secs => $2)`,
      [access.session.sessionId, limitSeconds]
    )
  );
  if (!moved.rowCount) return NextResponse.json({ error: "locked" }, { status: 423 });
  return NextResponse.json({ ok: true });
}
