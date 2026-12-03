/**
 * The words every report counts appointments by, as SQL — one definition, so
 * "attended" on the Team report is the same number as on Appointments and in
 * a doctor's own work.
 *
 * `a` is a table alias interpolated into SQL, so it may only ever be a literal
 * written in this codebase, never anything from a request.
 *
 *   ATTENDED  finished, or booked and confirmed and already past: many clinics
 *             never press Finish, and the visit still happened (the rule
 *             lib/courses uses for "came")
 *   DECIDED   attended or missed — what a no-show rate is out of; a visit
 *             still to come has decided nothing yet
 *   BOOKED    on the diary: not cancelled, not still waiting for approval
 *   AHEAD     still to come and expected
 */
export const ATTENDED = (a: string) =>
  `(${a}.status = 'completed' or (${a}.status in ('scheduled', 'confirmed') and ${a}.starts_at < now()))`;

export const DECIDED = (a: string) => `(${ATTENDED(a)} or ${a}.status = 'no_show')`;

export const BOOKED = (a: string) => `(${a}.status not in ('cancelled', 'pending_approval'))`;

export const AHEAD = (a: string) =>
  `(${a}.starts_at > now() and ${a}.status in ('pending_approval', 'scheduled', 'confirmed'))`;

/** Fewer than this many and a rate or a middle value says more about chance than about the clinic. */
export const MIN_SAMPLE = 10;
