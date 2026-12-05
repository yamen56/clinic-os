import { withSystem } from "../db";
import { featureSql } from "../features";
import { parseAttendance, type AttendanceSettings } from "./settings";
import { hashScreenToken, parseScreenCookie } from "./desk-code";

/**
 * A reception screen, from the cookie it was given when it was paired (HR
 * step 3a). The screen needs nobody signed in, so this cookie is the whole of
 * its identity: matched by hash, refused once revoked, and refused while the
 * clinic has no HR module or no reception way turned on.
 */
export type Screen = {
  id: string;
  name: string;
  clinicId: string;
  slug: string;
  clinicName: string;
  tz: string;
  locale: "ar" | "en";
  secret: string;
  settings: AttendanceSettings;
};

export async function screenFromCookie(raw: string | undefined): Promise<Screen | "unpaired" | "off"> {
  const parsed = parseScreenCookie(raw);
  if (!parsed) return "unpaired";
  const row = await withSystem(async (c) => {
    const r = await c.query(
      `select s.id, s.name, s.secret, s.token_hash, s.revoked_at, s.clinic_id,
              cl.slug, coalesce(cl.name_ar, cl.name) as name_ar, cl.name as clinic_name, cl.timezone, cl.default_locale,
              cl.attendance, cl.deleted_at, ${featureSql("hr")} as licensed
         from attendance_screens s join clinics cl on cl.id = s.clinic_id
        where s.id = $1`,
      [parsed.id]
    );
    return r.rows[0];
  });
  if (!row || row.revoked_at || row.token_hash !== hashScreenToken(parsed.token)) return "unpaired";
  const settings = parseAttendance(row.attendance);
  if (row.deleted_at || !row.licensed || !settings.on || !(settings.ways.includes("desk") || settings.ways.includes("kiosk"))) return "off";
  const locale = row.default_locale === "en" ? "en" : "ar";
  return {
    id: row.id,
    name: row.name,
    clinicId: row.clinic_id,
    slug: row.slug,
    clinicName: locale === "ar" ? row.name_ar : row.clinic_name,
    tz: row.timezone,
    locale,
    secret: row.secret,
    settings,
  };
}
