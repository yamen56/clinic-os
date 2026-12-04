import { redirect } from "next/navigation";
import { guardClinic } from "@/lib/guard";
import { inClinic } from "@/lib/clinic-api";
import { seatState } from "@/lib/plan-change";
import { withSystem } from "@/lib/db";
import { StaffClient } from "./staff-client";
import { can, hasFullControl } from "@/lib/auth";
import { maskByFeatures } from "@/lib/features";
import { allCapabilities } from "@/lib/permissions";
import { memberHistorySql } from "@/lib/member-history";

export default async function StaffSettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await guardClinic(slug);
  if (!can(access, "settings.staff")) redirect(`/c/${slug}/settings`);

  const members = await inClinic(access, async (c) => {
    const r = await c.query(
      /*
        The pay columns — `commission_percent`, `costs_rule`, and the salary
        and on-call fee (0086) — are selected only for the owner,
        and the column list is the whole of that protection: `members_access`
        lets any member of a clinic read any member row, so RLS will not keep a
        doctor's pay from a delegated staff manager. Not sending it is what does.
      */
      `select cm.id, cm.user_id, cm.role, cm.is_owner, cm.title, cm.specialty, cm.color, cm.active,
              ${
                access.isOwner
                  ? "cm.commission_percent, cm.costs_rule, cm.salary_amount, cm.salary_day, cm.on_call_fee"
                  : "null::numeric as commission_percent, null::text as costs_rule, null::numeric as salary_amount, null::int as salary_day, null::numeric as on_call_fee"
              },
              cm.reminder_minutes, cm.meeting_url, cm.license_no, cm.syndicate_no,
              cm.permissions, cm.working_hours, u.full_name, u.email,
              (u.avatar_path is not null) as has_photo,
              -- Whether they did anything here: somebody added by mistake has not, and can be deleted (2026-11-20).
              ${memberHistorySql("cm")} as has_history
       from clinic_members cm join users u on u.id = cm.user_id
       where cm.clinic_id = $1 order by cm.created_at`,
      [access.clinicId]
    );
    return r.rows;
  });

  /*
    Which of these people also work somewhere else on this platform.

    It decides one thing: whether this clinic may edit their name, which lives on
    the shared `users` row rather than on the membership. It cannot be asked
    inside `inClinic` — RLS on `clinic_members` hides other clinics' rows, so the
    count would come back zero for everyone and the screen would offer an edit
    the server then refuses.
  */
  const shared = await withSystem(async (sc) => {
    const r = await sc.query(
      `select distinct user_id from clinic_members
        where user_id = any($1::uuid[]) and clinic_id <> $2`,
      [members.map((m) => m.user_id), access.clinicId]
    );
    return new Set(r.rows.map((x) => x.user_id as string));
  });

  // `user_id` was only needed for the question above; the browser gets the answer.
  const rows = members.map(({ user_id, ...m }) => ({
    ...m,
    shared_account: shared.has(user_id as string),
  }));

  // The plan's user limit (lib/plans), for the line above the list and the Add button.
  const seats = await inClinic(access, (c) => seatState(c, access.clinicId));

  return (
    <StaffClient
      slug={slug}
      seats={seats}
      members={JSON.parse(JSON.stringify(rows))}
      selfId={access.memberId}
      viewerIsOwner={access.isOwner}
      /*
        What the viewer may give (lib/permissions fitGrant): a member who is not
        the owner gives only what they hold. And the clinic's modules, so the
        editor offers no switch for something this clinic does not have.
      */
      reach={{
        full: hasFullControl(access),
        caps: access.caps,
        licensed: maskByFeatures(allCapabilities(), access.clinic.features),
      }}
      currency={access.clinic.currency}
    />
  );
}
