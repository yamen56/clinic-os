import { NextResponse } from "next/server";
import { apiClinic, inClinic } from "@/lib/clinic-api";
import { openFile } from "@/lib/storage";
import { isUuid } from "@/lib/uuid";

export const dynamic = "force-dynamic";

/**
 * A clock-in's photo (the HR photo safeguard, 0138), for whoever runs the
 * team. Gone after 60 days: the worker deletes the picture and marks it purged.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string; punchId: string }> }) {
  const { slug, punchId } = await params;
  const gate = await apiClinic(slug, "hr.team");
  if (!gate.ok) return gate.res;
  if (!isUuid(punchId)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const path = await inClinic(gate.access, async (c) => {
    const r = await c.query(
      `select storage_path from attendance_photos where punch_id = $1 and clinic_id = $2 and purged_at is null`,
      [punchId, gate.access.clinicId]
    );
    return (r.rows[0]?.storage_path as string | undefined) ?? null;
  });
  const file = path ? await openFile(path) : null;
  if (!file) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return new NextResponse(new Uint8Array(file.data), {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", "Content-Length": String(file.size) },
  });
}
