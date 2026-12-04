import { redirect } from "next/navigation";

/**
 * The old Support visits tab (migration 0067), gone from Settings on
 * 2026-12-05: the Activity log lists the same visits under its Support filter,
 * with what was done during each (Yamen: "no need for the support visit tab").
 *
 * Kept as a redirect for a bookmark or an old link. The Activity log guards
 * itself on `settings.audit`.
 */
export default async function SupportVisitsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  redirect(`/c/${slug}/settings/activity?group=support`);
}
