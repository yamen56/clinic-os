import { guardCap } from "@/lib/guard";
import { inClinic } from "@/lib/clinic-api";
import { dictForClinic, getLocale } from "@/lib/i18n";
import { emailConfigured } from "@/lib/email";
import { maskEmail } from "@/lib/mfa";
import { Card, CardHeader } from "@/components/ui/card";
import { HipaaModeControl } from "./hipaa-mode-control";
import { IdleLockPicker } from "./idle-lock-picker";

/**
 * Settings → Security: the clinic's HIPAA mode (migration 0132).
 *
 * The page lists what the mode does *today*, one line per safeguard that is
 * actually in force. It never promises a safeguard that hasn't shipped, and it
 * says plainly that the mode is not, by itself, HIPAA compliance
 * (docs/security/README.md has the wording rule).
 */
export default async function SecurityPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await guardCap(slug, "settings.security");
  const [t, locale] = await Promise.all([dictForClinic(access.clinic.vocabulary), getLocale()]);

  const row = await inClinic(access, async (c) => {
    const r = await c.query<{
      hipaa_mode: boolean;
      hipaa_mode_at: Date | null;
      by_name: string | null;
      has_password: boolean;
    }>(
      `select cl.hipaa_mode, cl.hipaa_mode_at, u.full_name as by_name,
              (select password_hash is not null from users where id = $2) as has_password
         from clinics cl left join users u on u.id = cl.hipaa_mode_by
        where cl.id = $1`,
      [access.clinicId, access.session.user.id]
    );
    return r.rows[0];
  });

  const s = t.security;
  const since = row.hipaa_mode_at
    ? new Intl.DateTimeFormat(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB", {
        dateStyle: "medium",
        timeZone: access.clinic.timezone,
      }).format(row.hipaa_mode_at)
    : "";
  const status = row.hipaa_mode
    ? (row.by_name ? s.onSinceBy : s.onSince).replace("{date}", since).replace("{name}", row.by_name ?? "")
    : s.off;
  const canSendEmail = emailConfigured() || process.env.NODE_ENV !== "production";

  return (
    <Card>
      <CardHeader title={s.title} sub={s.sub} />
      <div className="grid gap-5 px-5 pb-5">
        <section className="grid gap-2" data-hipaa-state={row.hipaa_mode ? "on" : "off"}>
          <h2 className="text-[0.9375rem] font-semibold text-ink-900">{s.hipaaTitle}</h2>
          <p className={row.hipaa_mode ? "text-sm font-medium text-ok" : "text-sm text-ink-500"}>{status}</p>
        </section>
        <section className="grid gap-2">
          <h3 className="text-sm font-semibold text-ink-700">{s.whatItDoes}</h3>
          <ul className="grid list-disc gap-1.5 ps-5 text-sm text-ink-700">
            <li>{s.doesCode}</li>
            <li>{s.doesLock.replace("{n}", String(access.clinic.idleLockMinutes))}</li>
            <li>{s.doesPrivate}</li>
            <li>{s.doesNoCopies}</li>
            <li>{s.doesOff}</li>
            <li>{s.doesPasswords}</li>
            <li>{s.doesAlerts}</li>
          </ul>
          <p className="text-[0.8125rem] text-ink-400">{s.claim}</p>
        </section>
        {row.hipaa_mode && <IdleLockPicker slug={slug} minutes={access.clinic.idleLockMinutes} />}
        <HipaaModeControl
          slug={slug}
          on={row.hipaa_mode}
          hasPassword={row.has_password}
          sentTo={maskEmail(access.session.user.email)}
          canSendEmail={canSendEmail}
        />
      </div>
    </Card>
  );
}
