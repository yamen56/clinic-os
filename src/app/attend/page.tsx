import type { Metadata } from "next";
import { cookies } from "next/headers";
import { withSystem } from "@/lib/db";
import { SCREEN_COOKIE } from "@/lib/attendance/desk-code";
import { screenFromCookie } from "@/lib/attendance/screen";
import { ReceptionScreen } from "./screen-client";

export const metadata: Metadata = { robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/**
 * The reception screen (HR step 3a, 2026-12-05). Outside the clinic's pages
 * and with nobody signed in: the browser was paired once by the owner, and the
 * cookie it was given is all it carries. It shows the code that changes every
 * 30 seconds and, when the owner turned the kiosk on, the staff's names.
 */
export default async function AttendPage() {
  const screen = await screenFromCookie((await cookies()).get(SCREEN_COOKIE)?.value);
  if (screen === "unpaired" || screen === "off") return <ReceptionScreen state={screen} />;

  const people = screen.settings.ways.includes("kiosk")
    ? await withSystem(async (c) =>
        (
          await c.query(
            `select m.id, u.full_name as name, (u.kiosk_pin_hash is not null) as "hasPin"
               from clinic_members m join users u on u.id = m.user_id
              where m.clinic_id = $1 and m.active
              order by u.full_name`,
            [screen.clinicId]
          )
        ).rows as { id: string; name: string; hasPin: boolean }[]
      )
    : [];

  return (
    <ReceptionScreen
      state="ready"
      clinicName={screen.clinicName}
      tz={screen.tz}
      desk={screen.settings.ways.includes("desk")}
      kiosk={screen.settings.ways.includes("kiosk")}
      photo={screen.settings.photo}
      people={people}
    />
  );
}
