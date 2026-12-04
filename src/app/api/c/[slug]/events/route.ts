import { apiClinic } from "@/lib/clinic-api";
import { withSystem } from "@/lib/db";
import { subscribeClinic, subscribeUser, type AppEvent } from "@/lib/realtime-server";

export const dynamic = "force-dynamic";

/**
 * Serverless platforms cap streaming responses, so this cannot be a truly
 * long-lived connection in production. Capping it ourselves means the stream
 * ends cleanly and the client's EventSource reconnects (and resyncs) on a
 * predictable cadence instead of being killed mid-flight by the platform.
 */
export const maxDuration = 60;

/**
 * How often an open stream asks whether its viewer may still be here.
 *
 * Access is checked when the stream opens, and on Railway (`next start`) a
 * stream can stay open all day — `maxDuration` above is a serverless cap that
 * does nothing here. Without this, a member who was disabled, signed out
 * everywhere, or whose support visit ended kept receiving the clinic's live
 * events until they closed the tab. Once a minute is one indexed lookup per
 * open tab; closing the stream sends the browser back through `apiClinic`,
 * which now refuses it, and EventSource does not retry a refused connection.
 */
const RECHECK_MS = 60_000;

async function stillAllowed(sessionId: string, memberId: string | null): Promise<boolean> {
  try {
    return await withSystem(async (c) => {
      const r = await c.query(
        `select 1 from sessions s
          where s.id = $1 and s.expires_at > now()
            and ($2::uuid is null
                 or exists (select 1 from clinic_members cm where cm.id = $2 and cm.active))`,
        [sessionId, memberId]
      );
      return r.rowCount === 1;
    });
  } catch {
    // A database blip is not a revocation; the next check decides.
    return true;
  }
}

/** SSE stream of this clinic's change events (from Postgres NOTIFY triggers). */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const g = await apiClinic(slug);
  if (!g.ok) return g.res;
  const clinicId = g.access.clinicId;
  const userId = g.access.session.user.id;

  /*
    Only the tables the screen listens to. Every write in the clinic used to be
    sent to every open tab — each outbound WhatsApp message bumps the session's
    daily count, so a campaign woke the calendar in every browser at the desk
    to deliver events it then discarded. Absent means everything, as before.
  */
  const only = new URL(req.url).searchParams.get("t");
  const wanted = only ? new Set(only.split(",").filter(Boolean)) : null;

  const encoder = new TextEncoder();
  let cleanupClinic: (() => void) | null = null;
  let cleanupUser: (() => void) | null = null;
  const cleanup = () => {
    cleanupClinic?.();
    cleanupUser?.();
  };
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let recheck: ReturnType<typeof setInterval> | null = null;
  const sessionId = g.access.session.sessionId;
  const memberId = g.access.memberId;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: string) => {
        try {
          controller.enqueue(encoder.encode(data));
        } catch {}
      };
      send(`retry: 3000\n\n`);
      cleanupClinic = await subscribeClinic(clinicId, (e: AppEvent) => {
        if (wanted && !wanted.has(e.t)) return;
        // A notification, or a team thread's unread count, belongs to one person;
        // a colleague's is not this tab's news. A private team thread's messages
        // are news only to the people in it.
        if (e.user_id && e.user_id !== userId) return;
        if (e.user_ids && !e.user_ids.includes(userId)) return;
        send(`data: ${JSON.stringify(e)}\n\n`);
      });
      /*
        This person's notifications from anywhere else — another clinic they
        work at, or none. The header badge counts all of them, so it has to
        hear about all of them; this clinic's arrive above, and are not sent
        twice.
      */
      if (!wanted || wanted.has("notifications")) {
        cleanupUser = await subscribeUser(userId, (e: AppEvent) => {
          if (e.t !== "notifications" || e.clinic_id === clinicId) return;
          send(`data: ${JSON.stringify(e)}\n\n`);
        });
      }
      // The browser can leave while the subscriptions above were being set up,
      // before there was an abort listener to hear it.
      if (req.signal.aborted) {
        cleanup();
        return;
      }
      heartbeat = setInterval(() => send(`: ping\n\n`), 25000);
      const stop = () => {
        cleanup();
        if (heartbeat) clearInterval(heartbeat);
        if (recheck) clearInterval(recheck);
        try {
          controller.close();
        } catch {}
      };
      recheck = setInterval(() => {
        void stillAllowed(sessionId, memberId).then((ok) => {
          if (!ok) stop();
        });
      }, RECHECK_MS);
      req.signal.addEventListener("abort", stop);
    },
    cancel() {
      cleanup();
      if (heartbeat) clearInterval(heartbeat);
      if (recheck) clearInterval(recheck);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
