# Clinicti (CLINIC OS) — Complete Feature Reference

> Knowledge file. Describes **what the product does**, feature by feature, with the exact
> enum values, defaults, limits and file locations behind each one. Written to be handed to
> an assistant as context. Everything here is drawn from the codebase, not from a spec.
>
> Verified against the tree on 2026-08-12.

---

## Contents

1. What the product is · 2. Actors and access model · 3. Authentication & identity · 4. Patients · 5. Bringing an existing clinic's records in · 6. Calendar & appointments · 7. Waitlist · 8. Services · 9. Public online booking · 10. WhatsApp inbox & messaging · 11. Campaigns (bulk WhatsApp, drip-paced) · 12. Document signing (ESIGN module) · 13. Automations · 14. AI receptionist · 15. Invoices & payments · 16. Insurance & claims · 17. Dashboard · 18. Notifications & PWA · 19. Realtime · 20. Agency admin panel (/admin) · 21. Settings inventory (per clinic) · 22. Files, storage & backups · 23. Jobs, scheduler and the worker · 24. Internationalisation · 25. Phone handling (src/lib/phone.ts) · 26. Data model reference · 27. Route map · 28. Commands · 29. Environment variables · 30. Brand & attribution · 31. Design decisions worth knowing

---

## 1. What the product is

A **multi-tenant clinic management platform** operated by an agency (Makan Scaling) that
onboards clinics as tenants. Each clinic gets an isolated workspace containing patients,
a WhatsApp inbox, a calendar, invoices, e-signature documents, marketing campaigns,
automations and an AI receptionist. The agency gets a separate admin panel spanning all
tenants.

- **Arabic-first (RTL)** with an English toggle. Built for **Jordan and the Gulf**.
- Arabic UI renders **Latin digits** (`ar-JO-u-nu-latn`) — standard in Jordanian/Gulf
  medical software, keeps phone numbers, prices and times unambiguous.
- Default timezone `Asia/Amman`, default currency `JOD`, default locale `ar`.
- Package name `clinic-os`, described as "Clinicti — multi-tenant clinic management platform".

### Deployment shape

| Piece | Runtime | Notes |
|---|---|---|
| Web app | Next.js 15 App Router (React 19), Railway | `src/app` |
| Worker | Long-running Node process, Railway | `worker/` — **never serverless** |
| Database | PostgreSQL (Railway-hosted or self-hosted); whatever fronts it must support `LISTEN/NOTIFY` | plain SQL migrations |
| Storage | Local disk in dev, S3-compatible in production | `src/lib/storage.ts` |

The worker holds **one live WhatsApp socket per clinic**, owns the scheduler, runs the AI
agent, and renders PDFs with headless Chromium — none of which fit a serverless function.

Stack notes: raw `pg` (no ORM, no query-cache library), `luxon` for time,
`zod` for validation, `bcryptjs` + SHA-256 session tokens for auth, `@whiskeysockets/baileys`
6.7.21 for WhatsApp, `playwright` Chromium for PDF, `pdf-lib` as a PDF compositor,
`@anthropic-ai/sdk` for the AI agent, `web-push` for notifications, Tailwind 4.

---

## 2. Actors and access model

### Account types

| Actor | How they get in | Scope |
|---|---|---|
| **Agency super admin** | `users.is_super_admin = true` | Every clinic, via `/admin` |
| **Clinic member** | `clinic_members` row | One clinic workspace `/c/{slug}` |
| **Patient** | No account | Public booking, invoice view, signing links |

### Job title vs. access — two separate columns

`clinic_members.role` is the **job**, `clinic_members.permissions` is the **access set**,
and `clinic_members.is_owner` is a flag. (Migration `0014_access.sql` split these; before it,
one column carried both, which made "let this doctor see the inbox" unrepresentable.)

- `role`: `doctor` | `receptionist` | `other`
  - **Only a doctor is bookable** and can have per-member working hours. `other` is the
    escape hatch for a nurse, accountant or manager.
- `is_owner`: grants full access permanently; owners are who the worker notifies for
  anything needing "the person in charge". Shown as **Clinic admin** / **مدير العيادة**.
- **The clinic admin can be a doctor**, and usually is — one dentist who owns the practice
  is the commonest shape in this market. A clinic is provisioned with its admin filed as
  `other` (the creation form never asks), and the admin changes it themselves on the staff
  screen. Nobody else may change their own job: making yourself a doctor puts you on the
  public booking page. Access and deactivation stay self-locked for everybody, admin
  included.

### Capabilities (`src/lib/permissions.ts`)

```
dashboard · conversations · calendar · patients · patients.import · patients.export
patients.categories · patients.prescriptions
documents · documents.manage · documents.void · invoices · invoices.analytics
earnings · expenses · campaigns · automations · ai · settings · settings.clinic · settings.staff
reports · reports.appointments · reports.treatments · reports.team
reports.messages
```

Two access levels:

- **`full`** — everything, *including capabilities that do not exist yet*. Deliberate: an
  owner who granted full access shouldn't revisit every member each release.
- **`custom`** — only what is ticked, stored as `{level:'custom', caps:{…}}`.

Rules enforced in the resolver, not just the UI:

- The clinic owner is **always** full, whatever is stored — a clinic cannot lock itself out.
- **Dependent capabilities** are cleared when their section is off (`documents.void`
  requires `documents`; `settings.clinic`/`settings.staff` require `settings`). A
  hand-edited row therefore *denies* rather than grants.
- A delegated staff manager (`settings.staff`) **cannot edit an owner or themselves**.
- Unknown keys ignored, missing keys false — a malformed row denies.

Role defaults when switching a member to custom:

| Job | Default capabilities |
|---|---|
| doctor | dashboard, calendar, patients, patients.prescriptions, documents, earnings |
| receptionist | conversations, calendar, patients, patients.prescriptions, documents, documents.manage, invoices, settings |

A doctor on a custom map written before `patients.prescriptions` existed **inherits it from
`patients`**; no other job does (see §4, Prescriptions).
| other | calendar, patients |

The sidebar nav **is** the capability set rendered — nothing reads a job title. The
dashboard tiles follow the same gates (a member without `invoices` doesn't read the week's
revenue off the front page).

### Tenant isolation

Enforced in **PostgreSQL Row Level Security** on every clinic-scoped table:

- The app connects as `clinicos_app` — `nosuperuser`, `nobypassrls`.
- Per transaction the app sets `app.user_id`, `app.clinic_id`, `app.role`, `app.is_admin`.
- Policy on every clinic table: `app_is_admin() or clinic_id = app_clinic_id()`, both
  `USING` and `WITH CHECK`.
- Special policies: `users` (self, admin, or colleagues in the active clinic), `sessions`
  and `notifications` and `push_subscriptions` (own rows only), `announcements` /
  `recipe_templates` / `knowledge_templates` / `document_template_library` (read by all,
  write by admin), `auth_tokens` (system context only), `worker_status` (read by all,
  write by admin).
- `npm run test:rls` asserts isolation across all clinic-scoped tables plus cross-tenant
  insert and update attempts.

### Impersonation (agency support mode)

- The admin presses **Open workspace** on a clinic and **must give a reason** (3–300
  characters). That opens a **support visit** (`support_visits`, migration `0067`) and a
  **separate session** carrying `sessions.impersonated_by` and `sessions.support_visit_id`.
- **The visit is the only way in.** `requireClinic` admits an agency admin with no
  membership only when their session's open visit names *this* clinic and they still hold
  `clinics.impersonate`. Typing `/c/<slug>` sends them to `/admin/clinics/<slug>`; the
  clinic API answers 403 `support_required`. A visit to one clinic does not open the next
  by editing the URL, and support sessions issued before visits existed no longer work.
- **A visit ends by itself** after `SUPPORT_VISIT_HOURS` (default 4); the session copies
  the visit's expiry instead of getting 30 days.
- **Every way out is recorded** with an end reason: `exit` (the banner button), `switched`
  (opened another clinic), `signed_out` (sign-out, password reset, account removed), or
  `expired`. A trigger on `sessions` closes the visit, so no path can leave one open.
- **What a visit did** is read from the audit log for that admin, clinic and time window:
  patient files opened, exports (counted on their own), and changes.
- **Who sees the record:** the clinic's page in /admin and the Team page list visits with
  the admin's email and IP, but never patient names. The clinic sees its visits in
  **Settings → Activity log** under the Support filter (`settings.audit`): who, why, which
  patient files were opened (named and linked) and each change. The separate Settings →
  Support visits tab and its `settings.support_visits` switch were removed on 2026-12-05;
  /settings/support-visits now redirects to that filter. Clinic contexts can read the table
  and cannot write it (RLS), so the record cannot be edited by either side.
- The workspace shows a persistent banner: *"Support mode — you're viewing this clinic as
  the agency. Actions are logged."*
- Every action is attributable; exiting **destroys that session** rather than just navigating away.

### Subscription gating

`clinics.subscription_status`: `trial` | `active` | `past_due` | `suspended`.
A suspended clinic sends members to `/suspended` ("Your clinic's subscription is paused…
Your data is safe."), and the AI agent refuses to answer for suspended clinics.

---

## 3. Authentication & identity

- **Passwords**: bcrypt hashes. `password_hash` is nullable — an invited user exists before
  they have a password, and `verifyPassword` refuses a null hash, so an unaccepted invite
  is not a login bypass.
- **Sessions**: SHA-256-hashed tokens in `sessions`, delivered as httpOnly cookies, with
  `user_agent` and `ip` recorded.
- **Staff invitations**: owner adds a member → email with a link to set their own password.
  Staff never handle each other's credentials. Tokens live in `auth_tokens`
  (`purpose = 'invite'`), **expire after 7 days**, single use, hash-only storage.
  If email isn't configured the UI shows the raw invite link to send manually.
- **An email every time somebody is given access**, per clinic: added, added back after
  being deactivated (through the form or the Reactivate button), or made owner of a new
  clinic by the agency. No password yet → that clinic's invitation. A password already
  (they work at another clinic, or were removed and added back) → "You have been added to
  {clinic}", with that clinic's link and nothing to set up. Re-saving somebody already
  active sends nothing. Invitations are keyed by **user + clinic**: a second clinic's
  invitation no longer cancels the first's, and a link opened after the account already
  has a password shows "you already have an account — open {clinic}" instead of a password
  form, so it can never overwrite the password they chose.
- **Welcome email**: sent once when an invitation is accepted (password set) — the
  sign-in address and email for their next device, a home-screen tip, and a "not you?
  reset your password" line. Same language and workspace name as the invitation;
  sent after the redirect, so accepting never waits on the mail provider.
- **"Joined" email**: whoever issued the invitation is told it was accepted, with the new
  member's name and email and a link to the team page. Only while the inviter still belongs
  to that clinic — or is a super admin, which is how the agency learns a clinic's owner is in.
- **Subscription emails**: moving a clinic to **Past due** emails its owners a payment
  reminder (everything still works; if unpaid, sign-in and the booking page stop, nothing
  is deleted); moving it to **Suspended** tells them access is paused and their data is
  safe. Both are answered by replying, which reaches the agency via `EMAIL_REPLY_TO`. Sent
  only on the change itself, never on a re-save; the subscription modal says so before saving.
- **Password reset**: `/forgot` → emailed link, `auth_tokens` `purpose = 'reset'`,
  **expires in one hour**, single use. Expired-link page offers "Request a new link".
  Password minimum **8 characters**.
- **Email templates**: Arabic and English HTML for invitation, welcome, joined, payment
  overdue, account suspended and password reset (`src/emails/templates/`), rendered by `src/emails/render.ts`.
- **Kiosk PIN**: `users.kiosk_pin_hash`, 4–8 digits, optional. Unlocks the in-clinic signing
  view after a tablet has been handed to a patient; falls back to the password if unset.
- **Saved staff signature**: `users.signature_svg_path` / `signature_png_path` — drawn once,
  reused for every countersignature. Stored on `users`, not `clinic_members`, so someone
  working at two clinics uploads it once.
- **Staff photo**: `users.avatar_path`. JPG/PNG/WebP, **5 MB max**. Same reasoning — belongs
  to the person, not the job. (The per-membership `color` stays per-clinic; it tints their
  appointments on that clinic's calendar.)

### Security, and HIPAA mode (2026-12-04)

Built to HIPAA security standards; never "HIPAA compliant" (no BAAs). The policies are in
`docs/security/`, and `docs/security/README.md` holds the approved wording.

**Every clinic:**

- **The audit log** is append-only in the database (0131).
  - Every row carries the IP, the browser and the patient.
  - It records failed sign-ins, sign-outs, resets, and opening invoices, voice notes and chats.
- **Sessions** end at once when a member's last access is taken away.
- **Live streams** re-check access every 5 minutes.
- **Backups** are sealed with `BACKUP_ENCRYPTION_KEY` (`*.sql.gz.enc`). WhatsApp login keys are sealed with `APP_ENCRYPTION_KEY`.
- **Record history** for notes and visit records is append-only. A visit record's author can still fold edits into their open version within the 10-minute sitting (0134).
- **Deleted patient files** wait 30 days in `patient_files_bin` with their bytes. Restore from the Activity log; the worker's `purgeFileBin` deletes them after that (0134).
- **Settings → Activity log** (`settings.audit`, every owner):
  - the audit log in words, filtered by person, kind, patient and dates;
  - a patient's Recent activity links to it;
  - export needs the password again.

**HIPAA mode** (Settings → Security, `settings.security`, 0132–0133):

- **Sign-in:** an emailed code at sign-in, with trusted devices for 30 days.
- **Lock screen:** after 5–60 minutes unused, opened with a PIN, the password or a code. Signed out after 12 hours.
- **Notifications:** generic push and staff WhatsApp alerts.
- **WhatsApp to patients:** no service, treatment, tooth, medicines or diagnosis.
- **Browser copies:** files, PDFs and audio are sent no-store.
- **Patient links:** visit links last 30 days; settled invoice and receipt links last 90 days.
- **Passwords:** at least 12 characters.
- **Off:** browser dictation and the AI receptionist.
- **Owner alerts:** a full export, a support visit, a lockout, and more than 100 patients opened in an hour.

Details: `docs/security/hipaa-mode.md`.

---

## 4. Patients

### Record

`patients` holds: `full_name`, `phone_e164`, `secondary_phone_e164`, `extra_phones[]`,
`whatsapp_name`, `birth_date`, `gender` (`male`|`female`), `tags[]`, `notes_summary`,
`custom_fields` (jsonb), `merged_into`, `last_visit_at`.

- **Source**: `staff` | `booking_link` | `whatsapp` | `ai_agent` | `import`
- **Status**: `lead` | `active` | `archived`
- **Phone is identity**: a partial unique index on `(clinic_id, phone_e164)` for
  non-merged rows. Creating a patient with an existing number opens their file instead.
- **National number** (الرقم الوطني, migration `0063`): still stored where the clinic's
  `patient.national_id` field definition has always put it, `custom_fields.national_id`, so
  the profile, e-sign merge fields, booking intake and export are untouched. `national_id` is
  a **stored generated column** derived from it — ten digits, either numeral set, spaces and
  dashes dropped, null for anything else — indexed (not unique) and matched exactly by patient
  search. The patient route refuses an all-digit value that is not ten digits
  (`invalid_national_id`) and one already on another file (`national_id_taken`, naming it);
  a value with letters in it (a passport, a residence card) is kept as typed and unchecked.
  `nationalIdOf` / `checkNationalId` in `src/lib/patients.ts` mirror the column expression.
  This is the identifier insurers and Hakeem Claim match a patient on.

### Screens (tabs on the patient file)

Overview · Notes · Prescriptions · Appointments · Files · Documents · Invoices · Conversation

`?tab=<key>` opens the file on a tab (a notification's link); a tab the member cannot see
falls back to Overview.

- **Overview**: medical history first, then details, additional (custom) fields, insurance,
  summary notes; beside them automatic messages, balance due, upcoming appointment, recent
  activity. On a phone the two columns become one in reading order — medical, summary, balance,
  next visit, then the details form — so a doctor at the chair never scrolls past the edit
  form to reach the allergies. **Recent activity** speaks words, not audit codes
  ([src/lib/patient-activity.ts](src/lib/patient-activity.ts)): "Opened the file", "Charted a
  treatment", "Lab work came back", a family fallback for codes without their own phrase, and a
  run of the same thing by the same person folded into one line with ×n.
- **Notes** (`patient_notes`): author recorded, optionally tied to an appointment,
  **autosaved as you type**. A note is a clinical record, which shapes all of it:
  - **There is no delete.** No action, no button. A note is corrected, never removed.
  - **Every version is kept** (`patient_note_versions`). The autosave route and every
    action write through `saveNoteVersion`, so editing a note down to nothing loses
    no more than editing one word — the original stays readable from the note. An
    unchanged save files nothing, or focus-and-blur would fill the history with
    duplicates. The note records `edited_at` / `edited_by` and says "edited" on screen.
  - **Categories are the clinic's** (`note_categories`), seeded with Clinical and
    Administrative — renameable, recolourable, never deletable, since existing notes
    point at them. New ones are made from the patient file itself. They filter the
    list, and moving a note between them is recorded like any other change.
  - **A note can belong to a visit.** `appointment_id` has been on the table since
    0001 and nothing wrote to it. Both ends do now: the composer on the patient file
    offers the patient's own appointments, and the calendar's appointment panel reads
    and writes the notes for that visit through
    `/api/c/{slug}/appointments/{id}/notes`. The patient the note belongs to is taken
    from the appointment, never from the caller, and filing against another patient's
    visit is refused. Deleting an appointment unfiles its notes rather than destroying
    them (`on delete set null`). Filing is recorded in the audit log rather than as a
    new version — it changes where a note sits, not what it says. A visit is named
    everywhere as **date · time · service**: the date alone stopped being enough the
    moment a patient came twice in a day. The **Appointments tab** on the patient file
    expands each visit to show what was written about it, and takes a new note inline —
    grouped from the notes already loaded, so it opens with no round trip.
  - **A note can be spoken.** `POST /api/c/{slug}/notes/voice` takes a browser
    recording (10 MB cap, audio types only), files it as a note with an optional typed
    body, and playback is served by `/notes/{id}/audio` — path read from the note,
    never from the caller, behind the `patients` capability like every other file.
- **Files** (`patient_files`): upload with kind `xray` | `lab` | `consent` | `photo` |
  `other`. **25 MB limit**. Served through authenticated API routes, never public URLs.
- **Who looked** (migration `0064`): reads are audited, not just writes — `patient.view` when
  the file opens, `patient.file.view` when a file is served (thumbnails included),
  `prescription.view` for a prescription PDF. Through `auditView` (`src/lib/audit.ts`): one
  statement, at most one row per person, record and action an hour, read off a partial index.
  It is the first question a health-data review, or a patient after a leak, asks.
- **Merge records**: moves all notes, prescriptions, appointments, invoices and
  conversations from a duplicate into the surviving record and keeps both phone numbers.
  Refuses self-merge.
- **Archive / restore**.
- Quick actions: Prescription, WhatsApp, Call, Book appointment, Create invoice.

### Prescriptions (migration `0060`)

*"Send the patient their prescription on WhatsApp — the medicines in the message, the
PDF for the pharmacy."*

- **Who**: writing, sending, repeating, templates and the medicine list need
  `patients.prescriptions`. Reading and reprinting the ones already in a file need only
  `patients` (they are part of the record, like Files). Anyone with the permission may
  write for any prescriber, so an assistant can type what the doctor dictates.
- **Prescriber**: a member whose job is doctor, or the clinic owner (usually the dentist
  who owns the practice, filed as `other`). The composer preselects the writer when they
  are a doctor, otherwise whoever saw the patient last, otherwise the clinic's doctor.
- **Licence numbers** (migration `0063`): a doctor's `clinic_members.license_no` (رقم مزاولة
  المهنة) and `syndicate_no`, set on the staff screen, are **copied onto the prescription**
  (`doctor_license_no`, `doctor_syndicate_no`) like `doctor_name`, and printed under the
  signature; the clinic's `moh_license_no` (clinic settings) prints under its address.
- **Signature**: the prescriber's saved signature (`users.signature_png_path`, the one
  used to countersign documents) is put on the PDF automatically. When somebody else
  writes it, **the doctor is notified** (`prescription_in_your_name`, in their own
  language, linking to `?tab=prescriptions`) and both people are in the audit log.
- **The record** (`prescriptions`): clinic-sequential number (`RX-0001`,
  `clinics.prescription_counter`), language (`ar`/`en`, chosen per prescription), optional
  diagnosis, the medicines as jsonb (`name`, `dose`, `frequency`, `duration`,
  `instructions`), the prescriber's name copied as it stood, the author. **No edit, no
  delete** — a wrong one is corrected by Repeat → change → send.
- **The composer** is built for taps, not typing:
  - templates (`prescription_templates`) fill the whole prescription in one tap;
  - the medicine field autocompletes from the clinic's own list (`medications`), which
    **learns** every medicine prescribed together with how it was written, so picking it
    again fills dose, frequency and duration; focused and empty it offers the most-used;
  - one-tap answers under each field (dose, how often, how long, instructions), in the
    prescription's language — switching language carries tapped answers across and
    leaves typed text alone;
  - Enter walks the fields and starts the next medicine; a live preview shows exactly
    what WhatsApp will show; closing with unsent changes asks first;
  - *Manage list* (inside the composer — doctors do not hold `settings`) hides a
    misspelled medicine or deletes a template.
  - **Phones and iPads**: a full-screen sheet on a phone (fixed header and one-row
    footer, only the middle scrolls, notch and home bar kept clear), a dialog from a
    tablet up with the live preview beside the form from 1024px. Templates are an
    even grid of the six most used with "show all". Touch screens get finger-sized
    answers (`pointer-coarse`), and the medicine suggestions open up or down to
    stay clear of the keyboard. The prescriptions tab lays out by its own width
    (container queries), so an iPad with the sidebar open gets the stacked layout.
    `qa-prescriptions` measures all of it at 320, 390, 820×1180 and 1180×820.
- **Send on WhatsApp**: saved first, then the PDF is rendered from `/rx-print/{id}` (HMAC
  key, kind `prescription`, five minutes) by the worker's Chromium and stored under
  `prescriptions/`, then **one document message** is queued with the caption from the
  `prescription_sent` system message (editable, always on). The caption lists the
  medicines; the **diagnosis is left out of it by default** (a family phone is shared) and
  is on the PDF. The message carries `patient_id`, so it lands on the patient's thread.
  No phone, WhatsApp disconnected or a failed render leaves the prescription saved and
  says so; it can be printed or resent.
- **Print** saves and renders without sending, and opens the PDF (inline) in a new tab.
- **The tab** lists them newest first with the WhatsApp status (sending → delivered →
  read, refreshed live while one is in flight), who wrote it when that was not the
  doctor, and Repeat / PDF / Resend.
- Out of scope, deliberately: dose reminders (volume on a personal WhatsApp number), a
  national drug database, linking to a visit.

### Search — Arabic normalisation (migration `0009`)

Literal comparison broke on the primary screen of an Arabic-first product. A
`ar_normalize(text)` SQL function collapses the interchangeable forms and strips diacritics:

- hamza forms `أ إ آ ٱ` → `ا` (أحمد / احمد)
- `ة` → `ه` (سارة / ساره)
- `ى` → `ي` (يحيى / يحيي)
- `ؤ` → `و`, `ئ` → `ي`
- strips tatweel `ـ` and all combining marks (fatha…sukun, dagger alif)
- lowercases

Backed by a **pg_trgm GIN index** on `ar_normalize(full_name)` so infix search stays indexed.
**Always compare names through `ar_normalize`, never raw `ilike`.**

### Filters

All tags · all sources · last-visit windows (no visit in 30 / 90 / 180 days).

### Custom patient fields

Superseded by `patient_field_definitions` (see §12) — one list drives the patient form,
the merge-variable picker and the document preview.

---

## 5. Bringing an existing clinic's records in

*"The blocker on switching systems is never the software, it is the five years of patients
already written down somewhere else."*

A clinic arrives with a spreadsheet exported from whatever they used before. `/c/{slug}/patients/import`
turns that into patients, and — critically — can turn it back.

### The flow

1. **Upload** a delimited file (CSV/TSV, any of `,` `;` `	` — the delimiter is detected
   from the header line, not assumed).
2. **Map columns.** Headers are guessed and pre-selected; every guess is overridable.
   Target fields: `full_name` · `phone` · `secondary_phone` · `birth_date` · `gender` ·
   `notes` · `tags` · `insurance_no` · `ignore`.
3. **Preview.** Every row is shown with the action it will take — `create`, `match`
   (an existing patient with that number) or `skip` — plus the reason. Nothing is written yet.
4. **Commit.** Counts are recorded on an `import_batches` row: `row_count`,
   `created_count`, `matched_count`, `skipped_count`, plus the mapping itself so a repeat
   import of the same export does not start from guesses again.
5. **Undo**, if it was wrong.

### Encoding

Excel on an Arabic Windows machine saves "CSV" in **windows-1256**, not UTF-8 — the single
most likely file to arrive and the one that turns every name into mojibake if read as UTF-8.
Detection is BOM first, then a strict UTF-8 attempt, then the fallback.

### Date and gender parsing

Dates accept `YYYY-MM-DD` and `D/M/YYYY` / `D.M.YY` forms; gender is read from Arabic and
English spellings. A value that cannot be read is left empty rather than guessed.

### Undo is bounded on purpose

Undo removes **only** patients that batch created **and** that nothing has happened to since —
no appointment, no invoice, no conversation, no document. Anyone who has since become part of
the clinic's real records is kept and reported back as `kept`. Removing them to tidy up a bad
import would destroy work. Patients carry `import_batch_id` and `source = 'import'`.

---

## 6. Calendar & appointments

### Appointment record

`appointments`: patient, `doctor_member_id`, `service_id`, `starts_at`/`ends_at`
(`ends_at > starts_at` enforced), notes, `created_by`, `booking_link_id`.

- **Status**: `pending_approval` | `scheduled` | `confirmed` | `completed` | `no_show` | `cancelled`
- **Source**: `staff` | `booking_link` | `ai_agent` | `automation`
- **Several services on one visit** (migration `0106`, 2026-11-12). `service_id` stays the
  visit's first service — its colour, its room, the reports and every automation read it
  unchanged — and the rest are `appointment_extra_services` rows in the order chosen. The
  booking panel shows each as a chip with an "Add a service" list; the length becomes the
  total; "Suggest times" looks for a time long enough for all of them (`/free-slots?also=`).
  Every card, list, notice and message names them joined — "Cleaning + Whitening" — through
  `visitServiceLabel` (client) or `appointment_service_names(id, ar)` (SQL). The consent
  forms of every service are offered (each once), "Appointment service is" matches any of
  them, and an invoice raised from the visit starts with one line per service.
- **Who booked it**: the panel says "Booked by {name} · {when}", "Booked online · {link
  name}", "Booked by the AI receptionist", "Booked automatically" or "Walk-in · added by
  {name}"; a staff booking's board card carries "Booked by {first name}". `booking_link_id`
  is set from `0106` on; older online bookings say "Booked online".

### The Appointments page: three tabs

`/c/{slug}/calendar` (nav: **Appointments**). Tabs, not routes — switching keeps each
view's state, and `?tab=today|schedule|waitlist` follows along so a reload or a link
lands in the right place. `?open`, `?new=1`, `?patient`, `?items` open the Schedule.
`/c/{slug}/waitlist` redirects to the Waitlist tab.

- **Patients today** (opens first) — the desk's and the doctors' board. See *The
  patient's day* below.
- **Schedule** — the calendar. Day / Week / Month and **List** (the phone default: a
  week strip and the day as rows, with an inline *Arrived* on today's). Day view
  groups columns **by doctor or by room**; dragging into another room's column moves
  the visit there. Overlapping visits sit **side by side** in lanes. The grid shows
  the clinic's hours ±1h (widened to whatever is booked outside them) and opens on
  now. Touch: a 350 ms long-press lifts a visit to drag it, so a finger can scroll.
- **Waitlist** — see §7.

Booking panel (shared by all three): patient search-or-create, service, doctor, **room**
(Automatic, or a named room, with a "busy" hint), start, duration, **Suggest times**
(`GET /api/c/{slug}/free-slots`, the booking engine with no notice and a 15-minute
step), and for today's visits the flow step (Arrived / Call in / Finish / Undo).

- Filter by doctor, section and service; **colour by service or by doctor**.
- **Conflict detection**: the doctor ("This time overlaps another appointment for this
  doctor"), and the room ("That room is taken at this time (name)" / "No room is free at
  this time").

### Rooms (migration `0078`)

`clinic_rooms` (name, `name_ar`, colour, sort, active) and `clinic_room_services`
(no rows = any service, the `service_doctors` rule). `clinic_members.default_room_id`
is the doctor's usual room. `appointments.room_id`. Managed at **Settings → Rooms**
(`settings.services`): rooms, the services each hosts, each doctor's usual room, and
**Place upcoming appointments** for visits booked before rooms existed.

- **Rooms block double-booking**, by the same rule as doctors (an active appointment
  in the room over the window), under the same `lockClinicSchedule`.
- **Picked automatically** (`pickRoom`, `src/lib/rooms.ts`): the room asked for → the
  doctor's usual room → the room the doctor is working in nearest that time → the
  clinic's order. Staff can name a room; a named room that is taken is refused with
  who has it.
- Every booking path is room-aware: the staff panel and drag (`scheduleCheck`,
  `src/lib/schedule-check.ts`), the public booking finaliser, and the AI receptionist
  (whose `computeSlots` re-check now returns the room). `computeSlots` only offers a
  time when a suitable room is free.
- **No rooms = no change.** A clinic with no active room is checked against the
  doctor's diary exactly as before. A service no room hosts, and every online service,
  takes no room and is not limited by rooms.
- A clinic with no doctors and N rooms has a capacity of N. Without rooms it is one —
  and the public finaliser now enforces that too (it used to check nothing).
- Rooms never appear in what the patient is told (messages, `.ics`).

### The patient's day (Patients today)

The stage is **derived, not stored in `status`** (`src/lib/patient-flow.ts`):
`arrived_at` → in the waiting room, `seated_at` → with the doctor, `completed` →
finished, `no_show` → didn't come, and *late* once `LATE_GRACE_MIN` (10) minutes past
the start with no arrival. Arriving never changes `status`, so it never sends a
confirmation or consent form to somebody already in the waiting room.

- Columns: Coming · Waiting room · With the doctor · Finished, plus Didn't come
  (collapsed). Phone: one column at a time behind a switcher with counts. Tablet: two
  by two, the waiting room and the doctor on top. Desk: four side by side.
- Summary: expected, waiting (average wait), in rooms x/y, finished, didn't come, late.
- Rooms strip: free, or who is in each room, with whom, for how long, and who is next.
  A visit running past its booked end is **not** marked (2026-11-22: the red border and
  "N min over" went, on the tile and the card): the card says "N min in", in ink.
- **A tap anywhere on a card opens the visit** (2026-11-22) — the appointment panel, for
  doctors too (they used to be sent to the patient file, which is now in the card's menu
  and on the panel). The card's own buttons, links and menus keep their jobs; a click
  from a sheet the card opened (portalled) is ignored, and a drag's drop is swallowed.
- **Pick a day** on the board opens the device's date picker, then the Schedule on that
  day (its list on a phone, the day's columns elsewhere). On the Schedule the date in the
  toolbar is the same picker (`components/ui/date-pick-button.tsx`: an invisible native
  `<input type="date">` over the label, `showPicker()` on a click).
- **Booking link** in the Appointments header, on every tab and on phones
  (`calendar/booking-link-menu.tsx`): each active link's Copy, Share (the phone's share
  sheet, into WhatsApp) and Open, and Manage booking links for whoever may.
- One action per card: **Arrived → Call in ▾** (the room menu names who is in an
  occupied room) **→ Finish**. More: Didn't come, Undo, open, patient file, WhatsApp,
  call, create invoice, book next visit.
- `setFlowAction` (`calendar/flow-actions.ts`) — today's visits only, row-locked,
  audited as `appointment.flow`. Finish and Didn't come raise
  `appointment_status_changed` like the panel; **Undo raises nothing** (re-raising would
  re-send consent forms) and keeps `last_visit_at` — `flow_prev_status` is what it
  restores.
- **Finish asks first** (0088, `components/appointments/finish-visit-sheet.tsx`, from the
  board, the visit panel, the dashboard's Today list and the patient file): when the next
  visit should be (1 week … 6 months, or Not needed — kept as `next_visit_none`, 0103), how
  long, with whom, a note for reception; Skip finishes as Finish always did. **Booking it
  there** (2026-11-09): once a when is picked the sheet offers the free times from that day
  (`/api/c/{slug}/free-slots?in=N`, the first in each hour). Tapping one makes the button
  **Finish and book …**, which finishes the visit and books the next one in the same request,
  through `createAppointmentAction` (schedule check, room, alerts); a time taken meanwhile
  leaves the visit finished and opens the booking on that day. **Another time…** finishes and
  opens the booking on the day asked for (the board and the panel open their own; the
  dashboard and the patient file go to `/calendar?patient=&doctor=&service=&date=&at=`).
  **Not now** leaves it to the desk, which is told and sees the patient on Due back. When it
  was booked the desk hears "Next visit booked: …", and only if there is a note.
- **The Finished card records what happened** (and the visit panel says the same): booked,
  with the day and time (the patient's next active appointment after this visit,
  `next_booked_at`), not booked yet with the when asked for, or no further visit needed.
- **Walk-in** (`walkInAction`): starts now, already arrived, `walk_in = true`, no slot
  check (they wait for whoever is free). It does **not** raise `appointment_created`, so
  no "your appointment is booked" WhatsApp, no booking alert, and their waitlist entry
  stays open.
- **The doctor is told** on any screen: `ArrivalAlerts` (mounted by the shell for
  doctors) re-reads `GET /api/c/{slug}/appointments/arrivals` on every appointment
  change and plays the notification chime with a pop-up. The first read is silent
  (except arrivals in the last minute); each arrival is claimed in localStorage so one
  tab of several chimes; Undo + Arrived again chimes again.
- Reminders before an appointment are not sent to a patient who has arrived.
- The dashboard's today list shows *Waiting* / *With the doctor* / *Late*.

### Working hours

- `clinics.working_hours` — weekly jsonb, per-day arrays of `[from, to]` ranges
  (multiple ranges per day supported). Default Sun–Thu + Sat 09:00–17:00, Friday closed.
- `clinics.blocked_dates` — holidays / full closures.
- `clinic_members.working_hours` — a doctor's own hours, bounded by the clinic's (`effectiveHours`): a doctor can be open for less than the clinic, never more; empty means the clinic's hours. Doctors edit their own at Profile → My working hours; Settings → Staff edits a colleague's. Booked visits never move: the doctor sees any left outside before saving, and the owner and desk are told.

### Booking race safety

`lockClinicSchedule(clinicId)` takes a per-clinic advisory lock **before** any availability
check that leads to an insert. Used by the public booking finalizer and the AI agent's
`book_appointment` tool. Without it, two simultaneous bookings can both pass the free/busy
scan.

---

## 7. Waitlist

### Due back (above the waitlist)

The patients whose doctor set "Come back in…" on Finish (`next_visit_days`, 0088) and
who have nothing booked since (`src/lib/due-back.ts`). A call list since 2026-11-22:

- **Overdue and due now first** (most overdue first), then **Coming up in the next 30
  days** under its own heading (it was a week, so calls could not be planned).
- Each row: the number, **Call** (`tel:`), **WhatsApp** (the thread), **Book** — the
  doctor and service, on the day asked for or, once that has gone, the next time the
  same hour comes round (`notInThePast`, `lib/next-visit.ts`; it used to open on the
  overdue day itself) — and **✕** to take them off (`next_visit_dismissed_at` / `_by`,
  0116; Undo clears it; the doctor's hand-off is left as written).
- Always drawn: empty, it says how patients get onto it. The Waitlist tab's badge counts
  the waitlist plus who is due now. Booking anything later takes a patient off, live.

*"A cancellation is a slot the clinic already sold. The waitlist is how it gets sold twice."*

`waitlist_entries`: patient, optional doctor, optional service, an optional date window
(`earliest_date` / `latest_date`, null on either side meaning no bound), a note, and a status.

A tab of Appointments since `0078` (the nav entry is gone). Each entry offers **Find a
free time** (the next free times for its service and doctor, within its window) and
**Book**, which opens the booking panel with the patient, doctor and service — and the
time, when one was picked — filled in. Booking closes the entry as before.

- **Status**: `waiting` | `offered` | `booked` | `cancelled` | `expired`.
- **One live entry per patient per doctor** (unique index over `waiting`/`offered`). Adding
  somebody twice is a mistake, not a preference — it would double every offer they receive.

### When a slot frees

`offerFreedSlot()` in `worker/waitlist.ts` runs when an appointment is cancelled and matches
waiting entries against the freed slot's doctor, service and date window, oldest first.

| Rail | Default | Env |
|---|---|---|
| How many people are offered one slot | 5 | `WAITLIST_FANOUT` |
| Cooldown before the same person is offered again | 180 min | `WAITLIST_COOLDOWN_MIN` |

Fan-out is deliberate: the first person to reply takes it. The cooldown is what stops one
patient being pestered about every slot that opens in the same hour — `last_offered_at` and
`offers_sent` are tracked per entry.

### The rest of the lifecycle

- `requeueStaleOffers()` returns an `offered` entry to `waiting` once its cooldown lapses
  with no booking, so the slot keeps circulating.
- `expirePastWaitlist()` retires entries whose `latest_date` has passed.
- `closeWaitlistOnBooking()` sets `booked`, records `booked_appointment_id`, notifies staff
  (`kind: waitlist_booked`) and raises the `waitlist_booked` automation trigger — so reception
  can see the waitlist actually working rather than trusting that it is.

---

## 8. Services

`services`: name + `name_ar`, description, `duration_min` (>0), `price`, `color`,
`bookable_online`, `buffer_after_min`, `active`, `sort`.

- `service_doctors` maps which doctors perform which service. If a service has no mapping,
  every active doctor is a candidate.
- `section_id` files a service under a `service_sections` row (migration `0047`). Null means
  unfiled, and a clinic with no sections renders exactly as it did before they existed. On
  Settings → Services the sections card heads the page once there are sections; without any it
  is one short card under the services, so the list a clinic came to edit is not below the fold.
  A row badges only the exception (*Not on the booking page*), not every bookable service.
  Every picker in the app goes through `loadServicesWithSections`
  ([src/lib/services.ts](src/lib/services.ts)) and the three shared components in
  [src/components/ui/service-picker.tsx](src/components/ui/service-picker.tsx) — the invoice
  builder, the calendar, the appointment panel, the waitlist, the booking link and question
  pickers, document templates, and the public booking page.
- Services can require consent forms (`service_documents`, see §12).
- `fee_code` (migration `0063`): the code an insurer knows the service by — CPT, or the
  doctors' syndicate fee schedule. Free text until Hakeem Claim says which set it wants.
  Copied onto `invoice_items.fee_code` when a line is raised (and mirrored onto a credit
  note), so recoding a service never rewrites a past claim.

---

## 9. Public online booking

Public page at `/book/{slug}` (production: `book.domain.com/{slug}` via rewrite).
Configured per **booking link** (`booking_links`), and a clinic can have several.

### Booking link settings

| Setting | Default |
|---|---|
| `min_notice_min` | 120 |
| `max_days_ahead` | 30 |
| `slot_granularity_min` | 30 |
| `approval_mode` | `instant` (or `approval`) |
| `doctor_member_id` | null = any doctor |
| `service_ids[]` | empty = all bookable services |
| `headline` / `headline_ar` | null — the clinic's own line above step 1 |
| `intro` / `intro_ar` | null — paragraph under the headline |
| `success_note` / `success_note_ar` | null — parking, what to bring, when to arrive |
| `show_prices` | `true` — off for clinics that quote per case |
| `allow_any_doctor` | `true` — off forces the patient to choose a doctor |
| `require_consent` + `consent_text` / `consent_text_ar` | `false` — a tick-box in the clinic's words. Since `0064` the consent is **kept**: `appointments.booking_consent` = `{ at, text }`, the moment it was given and the wording shown in the patient's language, copied — rewording the link later changes nothing already agreed. Null when the link asked nothing |
| `brand_header` | `true` — the page opens on a band in the clinic's colour with the booking on a white sheet over it. Off (`0107`): a plain white page under a quiet header, the clinic's colour only on buttons and on what is chosen; from a tablet up the sheet is a bordered card |
| `allow_multiple_services` | `false` — on, the patient ticks several services and books them as one visit (`0106`). The service step then lists every service under its section heading (no section step), and the times are long enough for all of them: the total length, the longest buffer, a doctor who does every one, a room that suits every in-person one. `/days`, `/slots` and `/start` refuse a second service on a link without it |

### Wizard

1. Choose a service — or several, on a link with `allow_multiple_services`
2. Choose a doctor (or "First available doctor", unless `allow_any_doctor` is off)
3. Pick a time
4. **Your details, on one step** — name, WhatsApp number, the clinic's own
   questions (those that apply to the chosen service) and the consent tick-box.
   Questions used to be a step of their own; that added a tap and a progress
   segment to say nothing new, since "your name" and "what brings you in" are
   the same errand. The step gates on the details *and* the required answers.
5. **WhatsApp OTP**: a 6-digit code is sent to the number, verified against
   `booking_verifications` (attempt counting, expiry, auto-resend on expiry, and a
   patient-driven **resend** with a 45-second cooldown at `/resend`)
6. Confirmed — or "Request received" when the link is in approval mode. The
   confirmation screen offers an **`.ics` download** built in the browser and a
   call button for the clinic.

Availability is shown, not discovered: `GET /api/public/book/{slug}/days` returns a
slot count per day for the whole window in one request, so closed and full days are
greyed out, the wizard opens on the first day that has something (scrolled into view),
and an empty day offers "next available". Times are grouped morning / afternoon / evening.

**Look (2026-11-12).** A band in the clinic's colour carries the logo, name, address and
the language button; the steps sit on one white sheet over it, with "Step n of N", the
step's title and a progress line; Back and the step's action are held at the bottom of
the phone's screen. The details step and the confirmation show the visit as an
appointment card (day on a tear-off stub; time, services, length, doctor). Ink is chosen
by contrast (`brandTokens`): a pale brand gets dark writing on the band, and buttons and
chosen items in the same hue made dark enough to read on white. The band is optional per
link (`brand_header`).

**On phones** (`scripts/qa-booking-mobile.ts`): a whole booking by touch on iPhones in
WebKit and Android in Chromium, 320px wide upwards, in both looks — nothing wider than the
screen, the step's button on screen without scrolling, every button at least 40px, fields
at 16px so iOS does not zoom on focus, the chosen day in view in the strip. Fields carry
`scroll-mb-28`, so one the phone scrolls to with the keyboard up stops clear of the bar.

**What the server holds the booking to.** `finalizeBooking` asks the slot engine, under
the schedule lock, whether the requested time is one the page would offer — the clinic's
and the doctor's hours, closed dates, the link's days-ahead window, the slot grid, the
buffer, a doctor who does the service, a room. Until 0106 any future instant was booked
if the doctor happened to be free (three in the morning, a closed day). The notice period
is not re-applied, so finding the WhatsApp code does not cost the patient their time.

**When the time goes while the patient is booking.** Taken before the code is sent: the
page goes back to the times, read again. Taken after the right code was entered: the
verification is put back in play and the patient picks another time, which the **same
code** books (`/verify` with `startISO`) — no second WhatsApp message, and no running into
the three-codes-per-number limit. Five wrong codes say "ask for a new one" and open
Resend at once; the code submits itself at six digits. A link with nothing bookable says
online booking is unavailable and offers the clinic's phone.

### Booking questions (`booking_questions`)

What a clinic asks beyond name and phone. Per clinic, optionally scoped to one
booking link and/or to specific services.

| Column | Meaning |
|---|---|
| `booking_link_id` | null = asked on every link |
| `field_type` | `text` · `longtext` · `number` · `date` · `select` · `multiselect` · `checkbox` · `phone` · `email` |
| `options` / `options_ar` | choice lists; the Arabic column is display-only, the stored value is always the `options` entry |
| `required` | blocks the booking until answered (a required `checkbox` must be ticked) |
| `service_ids[]` | empty = asked on every service |
| `patient_field_key` | a `patient_field_definitions` key — the answer also lands on the patient file |
| `active` | switch off to stop asking without losing past answers |

**Answers are frozen onto the appointment** (`appointments.intake_answers`, an array
of `{id, label, labelAr, type, value}`). A snapshot rather than a foreign key, so
rewording or deleting a question never changes what an old appointment shows. The
answers appear read-only in the appointment panel and inside the staff notification.

**A mapped answer only fills a blank.** `applyAnswersToPatient` writes through the
field definition — `source_column` for `birth_date` / `gender` /
`secondary_phone_e164`, otherwise `patients.custom_fields[storage_key]` — and every
write is a `coalesce`. Booking is not the authority on the patient record: a returning
patient's birth date, already checked against an ID card, is never overwritten by
whatever was typed on a phone in a waiting room. Name and phone are not writable
at all (phone is the identity rule).

**Validation is server-side, against the clinic's own rows.** The form is public, so a
required question the browser chose not to render is still required at `/start`, and a
`select` still only accepts an option the clinic wrote.

### Availability engine (`src/lib/slots.ts`)

`clinic hours ∩ doctor hours − blocked dates − existing appointments − service buffers`,
respecting min notice, max days ahead and slot granularity. Candidate doctor resolution is:
explicit request → link restriction → doctors assigned to the service → any active doctor →
a single unassigned column of clinic hours if the clinic has no doctors. Busy checks count
`pending_approval`, `scheduled` and `confirmed`.

### WhatsApp-offline fallback (deliberate)

If the clinic's WhatsApp is down, the booking page **skips phone verification, books anyway**,
and flags the appointment note as *"Booked while WhatsApp was offline — number not verified."*
Losing the patient is worse than an unverified number.

### On booking

- Patient created or matched by the phone identity rule (source `booking_link`).
- Confirmation message queued to WhatsApp in the patient's language, with service, doctor,
  date/time and clinic address.
- Staff notified (`booking` notification kind).
- Triggers emitted: `booking_submitted`, `appointment_created`, and `patient_created` for
  a new patient.

Branding: the booking page carries the **clinic's** logo and brand colour; the staff
workspace keeps the platform accent so agency support isn't relearning a skin per clinic.

### Changing or cancelling a booked visit (patient self-service, `0115`, 2026-11-22)

Every appointment — booked online, by reception, by the AI or by an automation — has the
patient's own link, `/v/<token>`, so a change no longer needs reception.

- **The token** is the appointment id plus an HMAC (`INTERNAL_API_SECRET`) of the appointment
  and its patient (`src/lib/visit-link.ts`). Nothing is stored: any message can print it at
  any time, and giving the visit to another patient kills the old link. Rotating the secret
  kills every link; the page then says to ask the booking page for a new one.
- **The page** shows the visit in the clinic's colours with **Change the time** (the
  booking engine's days and times: the same services, the same doctor, the visit itself left
  out of the busy scan) and **Cancel** (an optional reason chip). A GET changes nothing —
  WhatsApp fetches links for previews.
- **The clinic's rules** (Settings → Online booking → *Changes by the patient*):
  `clinics.patient_changes` = `cancel_move` · `cancel` · `off`, and
  `patient_changes_cutoff_hours` (default 12, so every reply in the day-before reminder's
  12-hour window still reaches the link). New clinics start on `cancel_move`; every clinic that
  existed on 2026-11-22 started `off`. Built-in, not settings: only upcoming
  scheduled/confirmed/pending visits; **two moves** per visit (`appointments.patient_moves`),
  then "contact the clinic"; a visit with a service not bookable online can be cancelled but
  not moved; times follow the visit's own booking link (else the clinic's first) for notice,
  days ahead and grid. Inside the cutoff the page offers Call and WhatsApp.
- **Move** (`moveVisit`, `src/lib/patient-visit.ts`): schedule lock → the slot engine →
  the doctor checked over the visit's real length → a room (kept if free) → update, `audit`,
  the desk's own `appointment_rescheduled` with `byPatient: true` (reminders re-arm, the
  doctor's alert reads "Moved online by the patient"), and the `visit_moved` WhatsApp. The
  time it left is offered to the waitlist (`worker/jobs.ts`; patient moves only — desk drags
  are not).
- **Cancel** (`cancelVisit`): `applyAppointmentStatus` with `byPatient` — waitlist offer,
  doctor alert ("Cancelled online by the patient · reason"), automations — then the
  `visit_cancelled` WhatsApp with the booking page to book again.
  `appointments.cancelled_by` (`patient` · `staff` · `automation`) and `cancel_reason` ride
  with the status and are cleared when a visit is restored; the panel says "Cancelled by the
  patient online · reason" or "Moved by the patient online".
- **Where the link goes out**: the `booking_confirmed` / `booking_pending` system messages
  (`{{appointment.manage_link}}`, a line dropped when empty); the booking page's "Booked"
  screen; reception's **Send change/cancel link** and **Copy link** on the appointment panel
  (`visit_link` system message, always on); **"Already booked? Change or cancel"** on the
  booking page, which sends the links of the number's next three visits to its WhatsApp and
  answers the same whether it has any (`/api/public/book/{slug}/find`); and the reminders.
  `{{appointment.manage_link}}` is an automation variable, and **"They can change it online"**
  (`patient_can_change`) a condition. The day-before reminders (`reminder_24h`,
  `psych_discreet_reminder`) branch on it after "2"; 0115 rewired each clinic's copy whose
  "2" branch was still the template's, and appended the link line to the stock wording of the
  older one-message reminder and of `confirm_on_booking`. With the feature off all of these
  behave exactly as before.
- Rate limits: move 10/10 min per caller and 6 per link, cancel 10 per caller, find 5 per
  caller per link and 2 per number (`rateLimitShared`). QA: `scripts/qa-visit-link.ts`.

---

## 10. WhatsApp inbox & messaging

### Connection

- Settings → WhatsApp → **Connect WhatsApp** → scan QR with the clinic's phone
  (WhatsApp → Linked devices).
- `whatsapp_sessions` per clinic: status `disconnected` | `connecting` | `qr` | `connected` |
  `logged_out`, plus phone number, display name, connect/last-seen times, error, `desired` flag.
- `whatsapp_auth_state` persists credentials per clinic, so restarts reconnect **without a
  new QR**. A crash in one clinic's session never affects another.

### Inbox

- Thread list with filters: **All · Unassigned · Mine · AI handled · Needs attention (flagged)**.
- Unread counts per conversation, roll up to the sidebar and dashboard.
- Per-thread: assign to me, close/reopen, open patient file, link a patient, **AI replies
  on/off** and AI-paused state.
- Message composer with **attachments** (photo, document) and **quick replies**
  (`quick_replies`, savable from any message).
- Every message is labelled by sender: `patient` | `staff` | `automation` | `ai` | `system` |
  `campaign` — so an AI reply is always auditable in the thread.
- Message types: `text` | `image` | `audio` | `document` | `video` | `sticker` | `location` |
  `unknown`. Inbound media is downloaded and served through an authenticated route.
- Message status: `queued` | `sending` | `sent` | `delivered` | `read` | `failed` | `cancelled`.

### Team chat (`/c/{slug}/conversations/team`, 0093)

The staff talking to each other, beside the patient inbox (a WhatsApp · Team switch in the
list pane). One room for the whole clinic, private threads between two people, named groups;
text, photos, files and voice notes. Separate tables (`team_threads`, `team_thread_members`,
`team_messages`): WhatsApp's `messages` need a phone and the worker sends anything queued there.

- **Everybody on the staff** has it, with no capability: it shows only what colleagues wrote to
  them. Doctors without the inbox land on Team; phones have a chat icon in the header. A support
  visit has no membership, so `apiTeam` answers 404.
- **Privacy is in the policies**: a thread is read by its people only. No `app_is_admin()` escape,
  so neither the owner nor a super admin reads a private thread. `app_team_member` also checks
  `clinic_members.active`, so leaving the staff ends access at once. Joining goes through
  security definer functions that admit only this clinic's active staff.
- **Notifications**: `app_team_notify` gives each other member one more unread and one bell line
  per thread (`team:<thread>:<user>`), replaced by the latest, so the lock screen shows the thread
  once too. Muted threads count but do not ring. The pref is `team`.
- **Files** live under `team-media`, served by `/api/c/{slug}/team/messages/{id}` under row
  security, not cached, with byte ranges (iPhone voice notes need them). Photos are re-encoded
  to drop where they were taken. 16 MB.
- **Realtime**: a private thread's events carry `user_ids` and reach only those tabs; unread
  counts carry `user_id`. The events route filters both.
- A sender may delete their own message ("Message deleted").
- **Like the chat apps on everybody's phone (0095)**: reply with a quote, one reaction per person
  per message (the sender is told, `team_reaction`), correct your own words for 15 minutes
  ("edited", nobody re-notified), forward what you can read, pin a message for the thread and a
  thread for yourself, mark one unread, @mention, search every thread (`?q=`), paste or drop a
  photo. Hover tools on a desk; long press for a sheet on a phone.
- **Reaching a muted thread**: an @mention or a reply to your own message rings anyway, titled
  "… mentioned you" / "… replied to you".
- **Typing and seen**: typing is a `team_typing` event to the thread's people, never stored; seen
  is each member's `last_read_at`, and a read in a private thread or group reaches the others so
  the ticks turn blue live.
- **The premium notification**: `notifications.actor_id` says who it is from. In the app, a
  colleague's pop-up shows their face, answers from where it is and has Mark as read, with its own
  sound, and never covers the thread already open (`teamView`). On the phone the push carries their
  photo, a small copy of a photo they sent (`?thumb=1`), and Reply / Mark as read; the service
  worker fetches the pictures itself, since they sit behind the session. The worker listens for new
  notifications and pushes in well under a second; the 5-second sweep is the fallback.

### Number-protection rails (`worker/outbound.ts`) — always on

1. **Randomized 3–10 second gap** between sends, per clinic.
2. **Daily cap** (`clinics.daily_outbound_cap`, default 300). Overflow is *deferred to
   tomorrow's window*, not dropped.
3. **Sending window** (`message_window_start`/`_end`, default 09:00–21:00 clinic-local).
   Campaigns only. Automations send at any hour since 2026-11-10, and the window's
   setting was removed from the Automations page.
4. **Blast guard**: if identical `automation` text has gone to more than 8 distinct
   conversations in 10 minutes, the clinic's sending is **paused 30 minutes** and the
   message re-queued. Campaigns are exempt on purpose — one message to many numbers is the
   whole feature, and their pacing is upstream.
5. **Retries**: a failed send retries up to 3 attempts with a 90s × attempt backoff, then
   goes `failed`.
6. **Failure pause + owner alert**: at 5 consecutive errors the clinic's queue pauses 15
   minutes and every owner gets a `whatsapp_errors` notification.

Claiming uses `FOR UPDATE SKIP LOCKED`, so multiple worker instances never double-send.

---

## 11. Campaigns (bulk WhatsApp, drip-paced)

*"Send one WhatsApp message to a group of patients, paced so the number stays safe."*

- Audience built from patient filters (tags, source, last-visit windows); the **recipient
  list is frozen at creation** — a drip runs for hours and the audience must not shift underneath it.
- One message body, supporting the same merge tokens as automations
  (`{{patient.first_name}}`, `{{patient.name}}`, `{{clinic.name}}`, `{{clinic.phone}}`).
- **Optional photo or video** (migration 0066). With one attached, the message becomes its
  caption and may be empty. Photos (JPG/PNG/WebP) are re-encoded on upload to a JPEG of at most
  2048px with no metadata, so a phone photo's GPS position never goes out to the audience.
  Video is MP4 only, up to 16 MB, sent as uploaded. The file is stored once and every
  recipient's message points at it. The upload route (`/api/c/{slug}/campaigns/media`) needs
  the campaigns capability before it reads the body, and the create action accepts only a path
  in this clinic's `campaign-media/` folder. WhatsApp's video preview (frame, size, length) is
  measured in the browser at upload, because Baileys would need ffmpeg, which the worker lacks.
  Deleting a campaign removes its file only if nobody was ever queued.
- **Pacing**: `interval_seconds`, constrained **30 – 86 400**, default **120**. The UI shows
  "Will message N patients", how many lack a phone and will be skipped, and an estimated
  total duration.
- **Status**: `draft` | `running` | `done` | `cancelled`.
- **Recipient status**: `pending` | `queued` | `sent` | `failed` | `cancelled`.
- One message per number per campaign, even if two patient files share it.
- Live progress (sent / failed / remaining / time left) over realtime.
- **Stop** withdraws anything queued but unsent; cannot be resumed.
- Delete is blocked while running; already-sent messages stay in the conversations.

### The pacing contract (`worker/campaigns.ts`)

A campaign **sends nothing itself** — once per interval it moves exactly one recipient into
the ordinary outbox, and the standard rails take over. Crucially, the pump *also* stops on
every condition that stops the sender: WhatsApp paused, outside the messaging window, daily
cap reached. Queueing a hundred recipients while paused would look like pacing and behave
like a blast the moment the pause lifted. If WhatsApp disconnects, the campaign **resumes
on its own** when it reconnects.

---

## 12. Document signing (ESIGN module)

The largest module. Consent forms and agreements, sent for signature, signed remotely or on
a clinic device, with a defensible audit trail.

### The freezing principle

Once a document is **sent** (or in-person signing begins), its rendered content, its hash,
and every merged value **stop tracking their sources**. Editing a template, renaming a
field or correcting a patient record afterwards must never change what somebody put their
name to. This is why `documents.content_snapshot` and `document_field_values` exist
alongside the live template and live patient row.

**The frozen snapshot, not the PDF, is the authoritative record.** Chromium shapes Arabic
correctly, and that is exactly why the glyphs it embeds are presentation forms in visual
order — the text layer of any browser-printed Arabic PDF is lossy and can't be reliably
extracted or searched. The SHA-256 covers `content_snapshot`; the PDF is the human-readable
artifact and carries title, id and fingerprint as PDF metadata so a large archive stays
searchable.

### Templates

`document_templates` — per clinic, fully owned and rewritable.

- Name + `name_ar`; **category**: `consent` | `treatment_plan` | `financial` | `privacy` | `other`.
- **Language**: `ar` | `en` | `both` — one template serves an Arabic and an English patient.
- **Source**: `template` (rich text with `{{merge.tokens}}`) or `upload` (an untouched PDF).
- **Signer config**: `{ mode: 'sequential'|'parallel', signers: [{ role_key, required, order }] }`.
- **`fields_schema`**: extra questions asked of the signer at signing time and printed on
  the certificate.
- **Versioning**: saving **publishes a new version** into `document_template_versions`
  rather than mutating one. Documents already sent read their own frozen snapshot, so the
  version exists for the record — a completed document can always be traced to the exact
  wording it came from.
- Rich text editor uses `execCommand`; everything it emits passes a **server-side allowlist
  sanitiser** before storage, so the browser's output is never trusted.

### Starter library

`document_template_library` — platform-level, Arabic + English ready-made forms (general
treatment consent and others), **copied into each new clinic at creation** and never
referenced again, so a clinic owns and can rewrite every word. The library is edited at
`/admin/defaults`, alongside the other content every new clinic is seeded with.

### Uploaded PDFs and Word/PDF import — withdrawn

Withdrawn on 2026-08-26 (`dc6b391`): extraction from a PDF was too often unusable, Arabic
worst of all. The few templates made from an uploaded PDF still open, send and sign — at
finalisation their boxes are overlaid on the untouched original with `pdf-lib` and the
worker's `POST /render-overlays` — and the editor shows them read-only. Nothing new can be
uploaded or imported; the last of the import code went on 2026-10-18.

### Merge fields (`patient_field_definitions`)

One table is the single source of truth for what a patient record holds **and** what merge
variables a template can use. `key` is the merge token exactly as it appears between braces.

- **Scope `patient`** — mapped to a real column on `patients` (`source_column`) or stored in
  `patients.custom_fields` (`storage_key`).
- **Scope `context`** — resolved at merge time from the clinic, doctor, service, appointment
  or today's date (`source_path`).
- **Types**: `text` | `number` | `date` | `phone` | `email` | `select` | `checkbox` | `longtext`.
- Per field: required, hidden, show-in-profile, display order, options list.
- **System fields can be renamed, reordered and hidden, but never deleted** — the platform
  reads them by key (phone is the identity rule; birth date decides whether a guardian must sign).

Seeded set: `patient.full_name`, `patient.phone`, `patient.national_id`,
`patient.birth_date`, `patient.gender`, `patient.address`, `clinic.name`, `clinic.address`,
`clinic.phone`, `doctor.name`, `service.name`, `service.price`, `appointment.date`, `today`.

**Sending is blocked when a merge field is empty.** A blank on a signed form isn't something
to fix afterwards, so the UI names each empty field and links straight to where it's filled
in (patient file / clinic settings / service settings / the appointment) — or lets you set it
**for this document only** as an override or a one-off field.

A document raised from a patient's file **adopts their next appointment**, because otherwise
doctor, service and price merge empty and sending is blocked, which reads as a bug rather
than missing data. The resolved appointment is recorded on the document so merged values
keep a traceable source.

### Signers

`document_signers` — role key, signing order, required flag, display name, phone, or a
`user_id` for staff.

- **Built-in roles** (`signer_roles`, per clinic, extendable): `patient`, `guardian`,
  `doctor`, `clinic_owner`, `clinic_representative`, `witness`. Custom roles can be added;
  built-ins can't be deleted.
- `is_staff` roles sign **inside the workspace** with their saved signature in two taps;
  everyone else gets a link or the clinic device.
- **Signing order**: `sequential` (each signer asked only once the one before is done —
  nobody is told about their turn before it is their turn) or `parallel` (everyone asked
  immediately).
- **Guardian auto-rule**: a patient under 18 requires a guardian signer, with a
  "relationship to patient" field (mother, father, legal guardian…).
- Signer status: `pending` | `viewed` | `signed` | `declined`.
- Captured per signer: signature SVG + PNG, typed name, consent confirmation, IP address,
  user agent, OTP verification time, in-person flag, witness, and answers to the extra questions.

### Delivery and signing journeys

**Remote link** — `/sign/{token}`:

- Single-use, hash-only storage (`signing_tokens`, SHA-256; the token exists only in the
  WhatsApp message and the patient's address bar), with attempt counting and revocation.
- Expiry configurable per clinic: **`esign_link_days` default 7, range 1–90**.
- 3-step journey: **Read → Confirm → Sign**. Must scroll to the end to continue; must tick
  the binding-signature consent box; then draw a signature with a finger **or** type their
  name (with a live preview).
- **Optional WhatsApp OTP** (`esign_require_code`, **off by default** and deliberately
  unadvertised — the link is single-use and only ever lands in the patient's own WhatsApp
  thread, which is what establishes identity).
- **Resume**: `signing_sessions` stores the last step, scroll state, consent, a
  half-drawn signature and field answers, so a dropped connection picks up where it left off.
- **Offline-aware**: "Your signature is safe. It goes through the moment you're back online."
- **Decline** with an optional reason — the clinic is told straight away.
- Every dead end is a real page with a way forward: expired (with **"request a new link"**),
  already used, revoked, voided, not found, too many attempts.
- **Signing screens take their language from the document, not the visitor** — otherwise a
  first-time visitor with no language cookie gets Arabic buttons on an English consent form.

**In-clinic kiosk** — `/sign-device/{slug}/{docId}/{signerId}`:

- Staff press "Sign on this device" and hand over a tablet already showing the document.
  There is **no hand-over gate screen** — containment arms immediately; the instruction is a
  strip staff read over the patient's shoulder. Measured at **4 staff taps and 3 patient taps**.
- Nothing else on the device is reachable during signing.
- Exit requires the staff **PIN** (4–8 digits) or, if none is set, the password.
- **Document lock**: `documents.locked_by` / `locked_at` prevents a second staff member
  opening the same document while a tablet is in a patient's hands.

**In-workspace countersign** — staff read the document and apply their saved signature.

**Send all pending**: everything a patient still owes as **one** WhatsApp message with a
numbered list. Each document keeps its **own single-use link** — a combined session would
let one signature cover several agreements. Only the *message* is combined
(`suppressDelivery` exists precisely so a patient with two forms gets one message, not three).

### Document lifecycle

**Status**: `draft` | `sent` | `partially_signed` | `completed` | `declined` | `expired` | `voided`.

- **Reminders**: first at `esign_reminder_hours` (default **24**), a second at **3×** that.
  Silent if the patient has since signed.
- **Expiry sweep** (worker, every minute): expired documents flip status, revoke their
  tokens, log the event, notify staff, and emit the `document_expired` automation trigger.
- **Void**: requires a reason. The document stays in the record and stays downloadable,
  **marked void on every page**. Cannot be undone. Gated by the `documents.void` capability.
- **Replace / supersede**: a completed document is immutable; a replacement points back at
  it via `supersedes_document_id` and the original stays exactly as it is.
- **Revoke link** without voting the whole document.
- On completion the worker generates the final PDF and **sends the signed copy to the
  patient's own WhatsApp thread** automatically.

### Uploaded signed copies (paper path)

Clinics do print, sign and scan. `documents.final_pdf_source` is `generated` or `uploaded`,
and an uploaded copy is **never dressed up as a captured signature**:

- Staff attach the scan (**25 MB max, PDF only**), tick who signed on paper, add a note.
- The signers ticked are recorded as having signed on paper; the audit trail names who
  attached it; a banner at the top of the detail screen says plainly: *"It was uploaded by
  staff, not signed here — so there is no captured signature, IP address, verification code
  or content hash behind it. Keep the paper original."*
- Necessary because the completed badge, timestamps and download button look identical either way.

### Audit trail & integrity

`document_events` is **append-only, enforced by trigger**:

- `UPDATE` is refused always.
- `DELETE` is refused **unless the parent document is already gone** — which is only true
  inside a cascade (PostgreSQL removes the referenced row first). A targeted
  `delete from document_events` still fails. This lets a patient or clinic be deleted while
  keeping the guarantee that matters: *while a document exists, its history cannot be edited
  or trimmed.*
- Event types are a **check constraint**, so logging a new kind of event is a schema change
  by design: `created`, `sent`, `link_opened`, `otp_sent`, `otp_verified`, `viewed`,
  `field_completed`, `signed`, `declined`, `reminder_sent`, `completed`, `downloaded`,
  `voided`, `expired`, `revoked`, `resent`, `hash_mismatch`, `locked`, `unlocked`,
  `superseded`, `final_uploaded`, `imported`.
- Each event records actor (`staff` | `signer` | `system` | `patient`), IP, user agent, metadata.

**Integrity check**: the content is hashed at freeze time. If the content no longer matches
its fingerprint, **signing is blocked** and the clinic owner is notified
(`document_integrity` / `hash_mismatch`).

### Service-required consent forms

`service_documents` attaches templates to a service with an `auto_send` flag. When an
appointment for that service is **confirmed**, the required forms are raised and sent
automatically — a direct hook rather than an automation recipe, because *which* form is
needed depends on the booked service and one recipe could only ever name one template.
Never raised twice for the same appointment. If a send is blocked (e.g. missing patient
details), staff are notified rather than it failing silently.

---

## 13. Automations

*"Messages that go out on their own, so nobody has to remember."*

One catalog — `src/lib/automation/catalog.ts` — defines every trigger, step and condition
rule with its zod schema. The builder, the save action and the worker all read it, so the
three can no longer disagree (they did: the builder offered seven document triggers the save
action's enum had never heard of, so those flows could not be saved).

### Triggers

| Trigger | Fires on | Filters |
|---|---|---|
| `appointment_created` | Appointment is booked | services, doctors, booked by (team / online / AI), first visit only |
| `before_appointment` | X hours before (`hours`, default 24). Caught up to 6 hours late (a tick gap or a deploy), and an appointment **booked inside the lead time** (at 3pm for 10am tomorrow) is reminded an hour after booking while a quarter of the lead is still ahead, for leads of 6 hours or more. A run counts as "already reminded" only inside the window leading up to the appointment's *current* time, so a rescheduled appointment is reminded again. | services, doctors |
| `appointment_status_changed` | Confirmed / finished / cancelled / no-show. The picker offers these as "Visit is finished", "Appointment is cancelled"… | status, services, doctors |
| `appointment_rescheduled` | Moved to another time or doctor | services, doctors |
| `patient_arrived` | Marked arrived on the board, walk-ins included (once per appointment) | services, doctors |
| `booking_submitted` | Booked through the online link | only those waiting for approval |
| `waitlist_booked` | A waitlist offer turned into a booking | |
| `patient_created` | New patient file | source |
| `tag_added` / `tag_removed` | Tag change — from the desk **or** a flow (the desk used to fire nothing) | one tag, or any |
| `birthday` | Patient's birthday, from 09:00 | |
| `after_last_visit` | X days after the last finished visit (`days`, default 180), from 10:00, in the clinic's calendar | |
| `next_visit_due` | The finish sheet's "come back in N days" (0088) falls due — `days_before` it (default 2) — and nothing is booked since; the run is about that visit, so "same doctor" is the one named for the next visit | days before |
| `prescription_sent` | A prescription is sent (once per prescription) | |
| `inbound_message` | A patient writes | any message / keywords (whole words, Arabic-normalised, ١٢٣ = 123) / first message from a new number |
| `conversation_unanswered` | A patient waited N minutes for a reply (any hour) | minutes |
| `invoice_sent` | Invoice sent (now carries the patient — it used to carry none, so nothing was ever sent) | |
| `invoice_unpaid` | Unpaid X days after sending | |
| `payment_received` | A payment is recorded at the desk (insurer payments are not) | fully paid only |
| `document_*` | sent / viewed / signed / completed / declined / unsigned (X days) / expired | |

### Steps (20)

| Group | Steps |
|---|---|
| Send | `send_whatsapp` (text + optional photo/PDF, replies in the thread that started the run) · `send_document` |
| Timing | `wait` (for a while · until a time of day, optionally on chosen weekdays · X before/after the appointment) · `wait_for_reply` (one way out per expected answer, plus "anything else" and "no reply") |
| Logic | `condition` (all/any of up to 10 rules, each negatable) · `goto_automation` · `stop` |
| Patient file | `add_tag` · `remove_tag` · `update_patient` (status or a custom field) · `add_note` |
| Appointment | `update_appointment` (confirm / cancel — through `applyAppointmentStatus`, the desk's own path, so consent forms, the waitlist offer and doctor alerts all follow) · `book_appointment` · `add_to_waitlist` (below) |

**Book an appointment** (`book_appointment`, migration 0100). Books the patient's next visit
at the first free time: the service and doctor are the run's appointment's ("same doctor") or
chosen, or the first free doctor; about N days from today or from the appointment; searched
over up to 60 days; in the morning / afternoon / evening, or at the same time of day as the last
visit (nearest within an hour); booked as *scheduled* or *confirmed*. Same availability engine
as the booking page (`computeDayCounts` / `computeSlots`), under `lockClinicSchedule`, at least
an hour ahead. Three ways out: **Booked**, **Had a visit** (by default a patient with a visit
ahead is not booked twice) and **Nothing free**. After Booked or Had a visit the run *is about
that appointment* — `automation_runs.appointment_id` moves to it (unless another live run of the
flow already has it), so `{{appointment.date}}`, Confirm/Cancel and the cancel exit all follow;
the builder and validation know it per step (`providesByNode`), so a birthday flow may use
appointment words after a booking and not before. The booking is `source = 'automation'`
("Booked automatically" on the board), audited with the automation's id, and emits
`appointment_created` one level deeper in the chain — the doctor's alert, the clinic's
confirmation flows and closing a waitlist entry all follow. **Add to the waitlist**
(`add_to_waitlist`): the same service/doctor choice, from today for N days, a note for the desk;
a patient already waiting for that doctor is left as they are. QA: `scripts/qa-automation-booking.ts`.
| Chat | `assign_conversation` · `set_ai` (pause for a while / off / on) · `flag_conversation` · `close_conversation` |
| Team | `create_task` (assign to a member or the appointment's doctor) · `notify_staff` (roles, named people, the appointment's doctor) |

Condition rules: tag · gender · age range · patient source / status · custom field · has an
upcoming appointment · finished visits ≥ N · first visit · appointment status / service /
doctor · replied · reply contains · invoice paid · balance above · document status · weekday ·
time window.

### The graph (migration 0079)

A flow is steps plus **edges** (`automation_edges`: from step + output handle → to step; a
null `from` is the trigger). Steps keep their ids across saves, so a run waiting three hours
resumes at the same edge whatever was edited meanwhile; a step that is removed cancels the
runs standing on it (`step_removed`) instead of restarting them. The backfill drew every
existing tree as edges, reproducing the old sibling-then-parent walk exactly, and a flow that
is still written as a tree (no edges, `canvas` without `trigger`) is read as one at run time.
`validateFlow` (`src/lib/automation/graph.ts`) refuses loops, outputs a step does not have,
steps whose context the trigger cannot provide; a flow with errors can be saved as a draft but
not switched on.

### Merge variables

`patient.first_name · name · phone · file_no · age` · `appointment.date · time · day ("today"
/ "tomorrow") · end_time · service · doctor` · `next_appointment.date · time · service` ·
`doctor.name` · `clinic.name · phone · address · map_link · booking_link · review_link` ·
`invoice.number · total · paid · balance · link` · `document.title · status · expires` ·
`reply.text`. A line whose variables all come back empty is dropped, as in system messages.
`clinic.review_link` is `clinics.google_review_url`, set on the automations page.

### Runs, idempotency and history

- `automation_runs` status: `running` | `waiting` | `completed` | `failed` | `cancelled`;
  `waiting_for` is `time` or `reply`.
- **One active run per `(automation, patient, appointment, invoice, document, conversation)`**,
  `NULLS NOT DISTINCT` again (0010 had silently dropped it). Two unknown numbers writing at
  once are two runs.
- Every run passes `startRun`: clinic live and licensed, patient not opted out, the flow's
  **re-entry** setting (every time / once ever / once per N days) and a **chain limit** of 3,
  so flows that trigger each other cannot loop.
- **Early stops** (`settings.exit_on`): appointment cancelled, patient booked again, invoice
  paid, document signed, patient replied — checked whenever a run resumes.
- Each step runs in a savepoint: a step that throws is rolled back alone and the run is marked
  `failed`; a job that exhausts its retries marks its run failed too, and an hourly sweep fails
  runs left `running` with nothing to move them. (Runs used to stay `running` for ever and block
  the patient through the dedupe index.)
- **Replies**: an inbound message first goes to runs waiting for one — claimed with a
  conditional update so a reply and a timeout cannot both win. An answered message does not
  start message flows and does not wake the AI receptionist (it would answer a bare "1").
- **A send is additionally deduplicated by body + attachment** per context — within the same run, or the last 24 hours. (It used to be for ever, so a message that legitimately repeats — next year's birthday, the second recall, a second extraction's aftercare — was sent once in a patient's life and then skipped as "already sent".)
- **Daily triggers** (recall, next visit, birthday, unpaid invoice, stalled treatment, unsigned document) run on every tick from their hour until 20:00 local, guarded by "a run already started today for this", and rest 30 minutes per flow once a pass starts nothing (`worker/daily.ts`). They used to fire only in the first three minutes of the hour, so a deploy or a slow tick then lost the day. Scheduler-started runs are advanced by a job keyed by the run (`advance:<runId>`): job keys are unique for ever, and a reminder keyed by appointment never advanced after a reschedule.
- **Stale automation messages are cancelled, not sent** (`worker/outbound.ts`): one written before its appointment began, once that appointment has started, and anything queued 72 hours ago — a disconnected phone or the daily cap must not deliver "see you tomorrow" after the visit. Status `cancelled` with the reason in `error`.
- **Empty values drop their whole line**: a line whose every `{{value}}` came back empty goes, lead-in and emoji included ("Rate us on Google: …" without a review link), shared with the system messages.
- Automated sends go **at any hour** (2026-11-10). A flow that should land at a particular time of day uses a "wait until" step.
- **Test run** uses the patient's own next appointment, open invoice, latest document and thread.

### The builder

A drag-and-drop canvas (`@xyflow/react`, laid out with `@dagrejs/dagre`): steps drawn under
the trigger, a "+" on every edge and every free output, drag from a dot to connect, drop on
empty canvas to add there, undo/redo, Tidy up, a settings panel (a bottom sheet on phones),
per-step 30-day counts, a list of problems that pans to the step. Tabs: Flow · Activity
(filter, stop a run, stop all waiting) · Settings (description, re-entry, early stops).

**Autosave and Done** (2026-11-21). There is no Save button. Every change goes to
`POST /api/c/[slug]/automations/[id]` a moment after it is made — the whole flow, through
`useAutosave`, so a link waits for it, a closed tab still sends it and an offline edit is
retried — and **Done** sends what is left, confirms it, and goes back to the list. A new flow
is created by the server action the first time there is something to keep (a trigger picked,
a template changed); a template opened and left untouched makes nothing. Both paths go through
`saveFlow` (`src/lib/automation/save.ts`). Beside Done the status says *Saving / Saved*, or
one of three things that need a person: a flow that is **on** with problems is not saved (it
says so, with "Switch it off and keep editing"); a step whose settings the server cannot read
is opened; another screen's newer version asks for a reload. Conflicts are told apart by the
editor's own session (`canvas.session`), so a screen's later saves are never mistaken for a
stranger's; the list's on/off switch and the coordinator clear it. Removing a step that
patients are waiting on asks first. `writeFlowGraph` writes every step and every edge in one
statement each (it was a query apiece), and the save no longer refuses the `already_booked`
output (it allowed handles of 12 characters, which made every "reply 1 to book" flow
unsaveable from the builder) or a description over 300 characters. On a phone the canvas
takes the rest of the screen, cards are not dragged by a pan, a step opens as a bottom sheet
with Done under the thumb, and the step picker does not open the keyboard.

### Templates

`recipe_templates`, seeded from `scripts/seed-recipes.ts` (18 general, plus the coordinator's 3 in `scripts/coordinator-recipes.ts`) and
`scripts/specialty-recipes.ts` (39 across 14 specialties), offered in the **New automation**
gallery. **What a clinic is offered** (`src/lib/automation/template-library.ts`, 2026-11-21):
the general templates and its own specialties' — no longer everyone else's behind "All
templates" — once per job: where each of its specialties has its own version of a general one
(`REPLACES`: the discreet psychiatry reminder for the day-before reminder, a specialty's own
recall for the six-month check-up…) the general one is not offered beside it. Grouped by what
they are for — before the visit, bringing patients back, after the visit, payments and
documents — and a template the clinic already runs (its `recipe_key`, or for a reminder any
active flow on the same lead time) is marked **On / Added** and opens that flow instead of
making a second. A flow made from the gallery now records its `recipe_key`. Each card says **what problem it solves and what the
patient receives** (`description` / `description_ar`, migration 0101), not only its name. A
template removed from the code is set `active = false` by the seeder and leaves the gallery.
New clinics install `RECIPES_ON_BY_DEFAULT` switched on: the welcome (team-added patients
only), the booking confirmation, the day-before reminder, the doctor's follow-up
(`next_visit_due_book`) and the three document tasks; a psychiatry clinic gets the discreet
reminder instead of the standard one. Clinics created before keep the copies they already have.

**Every template is run end to end by `scripts/qa-recipes.ts`** in a throwaway database (so a
day-old worker on the main one cannot take its jobs): its trigger fired, waits fast-forwarded,
replies sent, and the message, booking, task or tag read back.

**Reviewed 2026-11-08** against "does it solve a real problem, reach the right patients, and
work": recalls end on **"reply 1"** (`scripts/recipe-kit.ts`), which books the first free time
like the last visit, waitlists when nothing is free and passes any other answer to a person;
recalls that fit some patients filter by tag (`تقويم` — put on automatically when braces or
aligners are charted —, `حامل`, `مزمن`, `جلسات ليزر`) or age (vaccines, under two) instead of
writing to everybody; preparation that needs days (retinoids, a driver after dilation,
fasting) goes out **at booking**, not beside the day-before reminder; the plastic-surgery
pre-op is on the `موعد عملية` tag, not every appointment, and never tells a patient to stop a
medicine on their own. Removed: "tell the doctor the patient arrived" (the built-in arrival
chime already does), the ENT "allergy season" recall (it fired 180 days after any visit,
whatever the season), and the two specialty "results ready" copies (one general template now).
The document and booking-approval templates create tasks only: the events already notify.

**De-duplicated 2026-11-21.** Retired: "First visit — how to find us" (its map and what to
bring are now the second message of the booking confirmation, for a first visit only) and "A
patient is waiting for a reply" (the instant WhatsApp alert does its job). The welcome waits
five minutes and stays quiet for a patient booked in the same go — the confirmation was a
second hello. A reply a flow cannot read is flagged, no longer also announced by
`notify_staff`: it reached the inbox's people as the message it is. Back-to-back messages in
one flow keep their order (`created_at = clock_timestamp()`; they shared one timestamp and went
out either way round).

Notable general templates: a day-before reminder where "1" confirms the appointment and "2"
sends the patient their own change/cancel link (§9, *Changing or cancelling a booked visit*) — or,
where the clinic keeps that off or it is inside the cutoff, gives reception a call to make; the doctor's follow-up, booked by a reply; a post-visit 1–5
rating that sends happy patients to Google and unhappy ones to the owner; no-show and
cancellation rebooking by a reply, skipped if they have already rebooked; results ready, booked
by a reply; a check-in three days after a
prescription.

The two **patient-facing document reminders (24h / 72h) are built in, not recipes** — they
run off the clinic's own "first reminder after" setting so they're hour-accurate and can't be
switched off by accident, and duplicating them as automations would nudge every patient twice.

**A reply reaches the flow that asked last** (2026-11-09). A waiting run is matched by its
thread, its patient, or a file with the thread's number, and only the one that started waiting
most recently (`context.waiting_since`) is resumed. One "1" used to answer every flow waiting
on the thread at once — a reminder confirmed by a reply meant for another question.

### Treatment coordinator — a test, behind a switch (`coordinator`, migration 0102)

Plays the receptionist for patients part-way through a treatment. **Opt-in, off everywhere**:
Admin → clinic → Features → "Treatment coordinator (test)". Until it leaves the test, no other
clinic sees or gets any of it; the reply fix above is the only part that applies to everyone.

*Who is due* (`src/lib/courses.ts`, read from what the clinic already records — nothing to set
up): the finish sheet's "come back in N days" (wins over everything); a face package with
sessions left and not expired (last session + the plan's spacing, four weeks by default; two
days after the sale if none used); a service given as a course (`services.course_sessions` /
`course_interval_days`: sessions attended of it, the next one the spacing after the last); a
dental plan with work still planned (last step + 7 days, charted + 2 if not started). One next
session per patient. Attended = completed, or past and not cancelled / no-show, so clinics that
never press Finish are counted. Left alone: anything booked ahead, reception's **Stop
following** (`treatment_follow_stops`; a treatment that starts afterwards is followed again),
and **stalled** — the last automatic booking was missed or cancelled, or a month overdue. Late
by more than 3 days is never booked automatically (switching it on does not message the past).

*What it does* (`worker/coordinator.ts`, daily from 10:00; templates in
`scripts/coordinator-recipes.ts`, installed and switched on with the feature; switching it on
pauses every flow on `next_visit_due` / `treatment_unbooked`, marked `paused_by: coordinator`,
and switching it off brings exactly those back):
- **Book the next session** (`treatment_session_due`, action book, 7 days ahead): books it on
  the due day at the time they usually come, with the doctor treating them (any time of day if
  that hour is taken; inside the online booking's notice and doctors), *scheduled*, the note
  naming the session ("الجلسة 3 من 6 — ليزر"). The patient is told: 1 confirms, 2 cancels it
  **quietly** (`update_appointment.quiet` — no cancellation flow also writes) and gives
  reception a call to make. Nothing free in two weeks: waitlist + task.
- **Invite back to a dental plan** (action invite): never books — whether they took the plan
  and how long the visit is are reception's questions. "1" is a task naming treatment and teeth.
- **Asked, did not book** (`enquiry_not_booked`): a thread begun this week, answered by staff
  or the AI, quiet 24 h, nothing booked, a new number or a lead — once per thread: "1" opens a
  file (identity rule, LID-safe) and books the clinic's consultation (first service named
  كشفية / استشارة / معاينة / consultation, else the first bookable one).

*Reception* — Calendar → Waitlist: **Treatments** replaces Due back (it includes it): due,
booked automatically, needs a call; Book (due day, usual hour, their doctor), Stop following
(Undo). Its header counts the last 30 days — booked by it, confirmed, came, no-show,
cancelled, enquiries booked — which is what decides whether it leaves the test.
*Inputs*, shown only with the switch: Settings → Services "Given as a course of N sessions,
every X weeks/days"; face package plans "a session every N weeks". The finish sheet is
unchanged.

### System messages (`clinic_system_messages`)

The eleven messages the platform sends **outside** the automation engine, listed and editable
on the automations page (**System messages** tab). They used to be strings in seven source
files that a clinic could read nowhere and change nowhere.

| Group | Keys | Off-switch |
|---|---|---|
| Booking | `booking_confirmed` · `booking_pending` | yes |
| Booking | `booking_otp` | **no** |
| Booking | `visit_moved` · `visit_cancelled` (the patient changed their own visit, 0115) | yes |
| Booking | `visit_link` (reception's "Send change/cancel link", the booking page's "Already booked?") | **no** |
| Waitlist | `waitlist_offer` | yes |
| Documents | `document_reminder` · `document_signed_copy` | yes |
| Documents | `document_sign_request` · `document_bundle` · `signing_otp` | **no** |
| Invoices | `invoice_sent` · `invoice_receipt` | **no** |

- Same `{{variable}}` syntax as the builder. `src/lib/system-messages.ts` holds the
  registry, the defaults in **both** languages, and the variables offered as chips.
- **Language is per send**, not per clinic: the patient's booking locale, the document's
  language. Both bodies are stored.
- **The four that cannot be silenced** are the ones whose flow stops working without them —
  a patient who never gets their code cannot finish booking, an unsent link is a document
  nobody can sign. Editable, never disableable, and the server enforces it too.
- **Overrides are sparse.** A clinic that has not changed a message has no row, so improving
  a default reaches everyone who never wrote their own. Saving wording identical to the
  default stores nothing; saving nothing at all deletes the row.
- A line that held only variables and rendered empty is **dropped** — an unassigned doctor or
  a clinic with no address leaves no blank line mid-message. Deliberate blank lines survive.
- Switching one off skips the whole surrounding step, never queues a blank message: a
  disabled `waitlist_offer` means nothing is offered *and* nobody's place or cooldown is
  spent.

### Tasks

`tasks` — title, body, patient, assignee, due date, done flag, `created_by` (`staff` or
`automation`). Created by the `create_task` step or by hand.

---

## 14. AI receptionist

A per-clinic WhatsApp receptionist powered by the Anthropic Messages API
(`worker/ai/agent.ts`). Default model **`claude-opus-5`**, per-clinic configurable.

### Setup

| Setting | Values / default |
|---|---|
| Enabled | off by default |
| Agent name | how it introduces itself |
| Instructions | tone and personality |
| Greeting | opening line |
| Language mode | `match` (the patient) · `ar` · `en` |
| Hours mode | **`after_hours` (default)** · `always` (24/7) · `custom` |
| Escalation notes | anything beyond the built-in rules |
| `max_daily_messages` | 200 |
| Model | per clinic |

**After-hours-only is the safest first switch-on**: staff cover the day, the agent covers
nights and weekends, and it's one dropdown to change.

### Knowledge base

`ai_knowledge_items`, categorised: `services_prices` · `doctors` · `hours` · `location` ·
`insurance` · `preparation` · `faq` · `other`. Each item has a title, content, active flag
and sort order. New clinics get seeded entries from `knowledge_templates`.

**The agent answers only from these entries plus the clinic's services, doctors, hours and
live calendar.** No general knowledge, no invented prices. Anything it wasn't taught becomes
a handoff.

### Tools

| Tool | Behaviour |
|---|---|
| `check_availability(service_name, date)` | Real open times from the calendar. Returns **at most 6** slots; the agent is told to offer at most 3. Validates the date is not past and within `max_days_ahead`. Lists the clinic's services when the name doesn't match. |
| `book_appointment(service_name, start_iso, patient_name)` | Takes the **schedule lock**, re-verifies the slot is still free ("That time was just taken…"), creates or updates the patient by the phone identity rule, inserts the appointment with `source = 'ai_agent'`, emits `appointment_created`, increments usage, and notifies owners + receptionists. |
| `escalate_to_human(reason, urgent)` | Flags the conversation, disables AI on that thread, notifies staff, increments escalations. Prefixes 🚨 عاجل for emergencies. |

Runs at **`effort: "low"`** — a receptionist turn is short and scoped, and WhatsApp replies
are latency-sensitive. Max 6 tool iterations, 20 messages of history, 2048 max tokens.
Non-text media the agent can't read is *described* in the transcript, not dropped.

### Gates before it answers

`no_agent` · `disabled` · clinic `suspended` · thread AI off · **paused after a human reply**
· clinic open while in after-hours mode · outside custom hours · daily cap reached.
Inbound messages wake the agent with a **4-second delay**.

### Guardrails (stated in-product)

Never gives medical advice, never invents prices, hands off on emergencies, complaints or
anything it wasn't taught. **Every message it sends is labelled `ai` in the inbox.**
A model refusal or an API failure escalates to staff rather than going silent. With no
`ANTHROPIC_API_KEY` the agent stays off and every message is escalated instead of answered.

### Usage & testing

- `ai_usage` per clinic per day: replies sent, appointments booked, escalations, input and
  output tokens. Shown as a 30-day activity view, and rolled up per clinic in agency monitoring.
- **"Try it" panel** in the workspace: send a message as if you were a patient; nothing goes
  to WhatsApp.
- `worker_status` (single row) records whether the worker can actually reach Anthropic, so
  the settings screen reports the **worker's** capability rather than the web app's own
  environment — the two live in different services and previously disagreed in production.

---

## 15. Invoices & payments

### Invoice

`invoices`: per-clinic sequence (`seq` + formatted `number` using `invoice_prefix`, default
`INV`), patient, optional appointment, currency, subtotal, discount, tax rate + amount,
total, amount paid, notes, `public_token`, `pdf_path`.

- **Status**: `draft` | `sent` | `partially_paid` | `paid` | `void`.
- **The list** shows the newest 100 with *Show older invoices* (a hundred more each time, up to
  1,000), and a search box: who it is for, matched like the patients screen (`patientSearchClause`
  — Arabic spellings folded, any phone format, file number), or the invoice's own number and
  title. The filter chips keep the search (`?status=unpaid&q=…`).
- Optional **insurer split** — see the Insurance & claims section. `total` is always the full
  price; the patient's share is `total - insurer_amount`.
- Line items (`invoice_items`) added from a service or as a custom item, with qty, unit
  price, amount, sort.
- `issue_date` is the invoice's own calendar date in the clinic's timezone. `created_at` used
  to double as it, which for an invoice raised at 01:30 in Amman was the day before.
- Clinic-level invoice settings: prefix, counter, `invoice_tax_rate`, `invoice_tax_label`,
  `invoice_footer`, `payment_instructions`. The tax rate is a **default for a new line**, not
  the invoice's rate.

### Tax and discount, per line

Both live on `invoice_items`, not on the invoice: `discount_amount`, `tax_rate`, `tax_amount`
and a **UBL 2.1 tax category** — `S` standard · `Z` zero-rated · `E` exempt · `O` outside the
scope of tax. `O` is not the same statement as `Z`, and a clinic that is not registered for
sales tax needs to be able to say which it means.

The old model applied one rate to `subtotal − discount`. That is wrong for the ordinary
case: a visit with an exempt consultation and a taxable cosmetic procedure is one visit and
should be one invoice, and the only ways to bill it were to get the tax wrong or to hand the
patient two pieces of paper.

- `computeInvoice` ([src/lib/invoices.ts](src/lib/invoices.ts)) folds per line —
  `net = qty × price − discount`, then `tax = net × rate` — and **every header figure is the
  sum of the stored line figures**, never a second calculation over the whole. That is what
  makes an invoice foot once two rates or a rounded discount are involved, and it is what a
  tax authority recomputes.
- Only an `S` line carries a rate; a stray rate on an exempt line is dropped rather than
  charged. A discount is clamped to its own line.
- The editor's live preview calls the same function the server bills with.
- Migration `0034` spread each existing header discount and rate across its lines in
  proportion, handing the rounding remainder to the last line. Headers were deliberately
  **not** recomputed — payments had been taken against those totals, and moving one by a cent
  would flip a settled invoice back to partly paid.
- Money is still `numeric(12,2)`. JOD divides into 1000 fils and ISTD compares at finer
  precision; that is a recorded limitation, mitigated by deriving every reported total from
  the same rounded line values.

### Actions

- **Send on WhatsApp** (blocked with a clear message when the patient has no number or
  WhatsApp is disconnected).
- **Record payment**: amount, method `cash` | `cliq` | `card` | `transfer`, reference,
  paid-at, recorded-by. Overpayment is rejected. Status recalculates to partially paid / paid.
- **Void**: stays in records, no longer counts toward balances.
- **PDF download** and **patient view**.
- **Receipt**: a real one, `/rcp/{token}`, offered once the invoice is **paid in full**. It
  is a different document rather than the invoice restamped — it describes how the money
  arrived (each payment, its method, its reference), names the invoice it settles instead of
  restating it, and says plainly that it is not the tax document. Its own number series
  (`receipt_prefix`, default `RCP`, and `receipt_counter` on `clinics`), because a courtesy
  document must never consume a number ISTD expects to be an invoice. It is **never filed**
  and never emits `invoice_sent`.
  Re-sending the invoice itself stays available and still goes out worded as a payment
  receipt with `/inv/{token}` stamped **PAID / مدفوعة**; on a settled invoice it becomes the
  secondary action. Re-sending a paid invoice must not start a chase for money already
  collected, so the unpaid-invoice automation ignores it.
  A partial payment produces no receipt — the invoice already shows the balance.
- **Export CSV** of payments.

### Public invoice page

`/inv/{token}` — an unguessable per-invoice token (16 random bytes hex). Carries the
clinic's logo and brand colour, itemised lines, totals, payment instructions and the footer,
plus the Clinicti credit (see the Brand & attribution section).

### PDF generation

The invoice **is** a real page, rendered to PDF by **Playwright Chromium in the worker**
(`POST /render-pdf`). This was the only approach that gave correct Arabic shaping and RTL
table layout without hand-managing font subsets, and headless Chromium doesn't fit in a
serverless function.

### The doctor's share

A clinic can agree a percentage with a doctor, and the system then works out what it owes.

- `clinic_members.commission_percent` — nullable, and **null is not zero**: null means there
  is no arrangement, zero means there is one worth nothing. **Only the owner** can see or set
  it. RLS gives no protection here (`members_access` admits any member to every member row),
  so confidentiality is application-layer: the staff query selects the column only for an
  owner, and the server refuses the write from anyone else.
- `invoice_line_doctors` — whose work a line was, plus the rate **frozen at billing**. Its
  own table so `invoice_items` stays the immutable tax document (§ the UBL is built from it).
  Once the invoice is raised, attribution is fixed: there is no screen that moves a line to
  another doctor (the unused `setInvoiceDoctorsAction` was removed 2026-10-18).
- **The patient never sees any of it.** Not on `/inv/{token}`, not on `/rcp/{token}`, not in
  the UBL.

**The arithmetic** ([src/lib/earnings.ts](src/lib/earnings.ts)) — one exported SQL fragment,
three query builders, no second copy:

- A doctor earns **as the patient pays**, on the **ex-tax net**. At 16% tax, a patient
  handing over 100 earns a doctor on 10% exactly 8.62 — so every screen says *excluding tax*.
- Each payment earns the **difference between two rounded cumulative entitlements**, not its
  own independently rounded share. Summing per-payment rounding drifts: 2.53 against a true
  2.63 on a 15.00 line at 17.5% over twenty-three instalments. The differenced form
  telescopes, so a settled invoice always pays exactly `round(net × rate/100, 2)`.
- A cancelled invoice earns nobody anything, paid or not: its payments are not the clinic's
  money (2026-10-14), so they leave the takings and every doctor's share alike.
- **A treatment's lab work comes into its share, by the doctor's deal** (0081, 0082).
  The cost is the treatment's lab cases', read live until the lab is paid. The deal is
  per doctor (`clinic_members.costs_rule`, owner-only beside the rate, frozen on the
  line): *shared* — (net − lab) × rate; *doctor* — net × rate − lab. A line never earns
  below zero. The lab's bill stays an expense, so nothing is counted twice. Material
  costs were added on 2026-10-17 and taken out on 2026-10-19 (0083) — "it only makes
  things more complicated".

**Screens** — the Earnings tab of the Finance section, one route for two readers.
`earnings` (a top-level capability, on by default for the doctor job) shows a doctor their
own figures, their rate, and the invoices behind them. The clinic's half — the by-doctor
payout table, the collected / doctors' share / kept chain, and the voided-but-paid flags —
needs `invoices.analytics` **and** `hasFullControl(access)`: an owner, or somebody the
owner put on `full` access. It is the one thing in the product that is deliberately not
grantable. A doctor handed every capability an owner can tick still does not see what a
colleague earns (decision 86).

The capability is necessary and not sufficient: the screen appears only for a member the
clinic has actually agreed a share with, or who has earnings on record from one that has
since ended. A doctor with no arrangement gets no nav item and no page — enforced in the
page itself, not merely hidden in the nav.

**Payouts** ([src/lib/payouts.ts](src/lib/payouts.ts), 0091) — the by-doctor table has a
Paid column. **Mark paid** opens the amount still owed for the month on screen (editable),
the day, how (cash, CliQ, transfer, cheque) and a note; the row turns paid at once, with
Undo on the toast. A month can be paid in parts ("15.00 · 25.00 left", **Pay the rest**),
and the badge opens the month's payments, where one recorded by mistake is removed. What is
owed is never stored: it is the month's earnings, read live, less `doctor_payouts` — so a
month that grows after it was paid shows as owed again, and one that shrinks as paid over.
A payout is **not** an expense: the doctors' share is already off what the clinic kept.
**Still owed from earlier months** lists finished months left short, from the first month
the clinic paid that doctor here (earlier months were paid by hand, before this existed),
at most a year back, each opening its month (`?month=YYYY-MM`). The doctor sees their own
month — not paid yet, paid on which day, or what is still to come — and is notified
(`payout_paid`, switch "You've been paid") with a link to that month; removing the payout
takes the notification back. Owner and full access only, like the table itself.

**Who sees the clinic's takings.** `invoices.analytics` gates every clinic-wide money
figure: the dashboard's revenue tile, its 14-day chart and its "what earns" breakdowns, the
payments export, and the **Money report** (Finance → Analytics until 2026-12-03). It is **off by default for every
job**, including reception, and it **never inherits** from `invoices` — so a member granted
Invoices can raise, settle and chase them, and see what one patient owes, without seeing
what the practice takes. An owner grants it deliberately, per person. `full` access still
includes it. The queries do not run at all for a member without it, so the figures never
reach their browser.

The one figure that needs only `invoices` is **Collected today** (decision 144): one line
under the Invoices title — the day's total in a pill, the split by method (cash, CliQ, card,
transfer) beside it — so the desk can check its day against the drawer. A card until
2026-11-16, when it was judged to take too much of the screen. It replaced the
Today / This week / This month / Outstanding tiles, which moved to Analytics. A doctor whose
invoices are filtered to their own work does not get it.

**Invoices and payments are one tab** (2026-11-15). The strip reads Invoices & payments ·
Claims · Earnings · Expenses · Analytics — the reading tab last; the payments list is still
`/invoices?tab=payments` and is reached by a segmented switch on the screen
([list-switch.tsx](src/app/c/[slug]/(finance)/invoices/list-switch.tsx)).

**Switching tabs is one step** (decision 145). There is no Finance-wide skeleton any more:
the pressed tab lights at once, the page that is there fades back after 150ms, the shell's
line runs across the top, and the next tab replaces it whole
([finance-nav.tsx](src/app/c/[slug]/(finance)/finance-nav.tsx), `FinanceFrame`).

**Analytics** ([src/lib/finance-analytics.ts](src/lib/finance-analytics.ts),
`/analytics?p=month|year|all|2026-10|2025`) — the clinic's money over a period. Three named
periods — this month, this year, all time — and a menu of any single month or year, grouped
by year, reaching back to the clinic's first payment, invoice or expense
([src/lib/finance-periods.ts](src/lib/finance-periods.ts)). A period still running ends today
and is compared with the same days one step back (the 1st–15th against the 1st–15th); a past
month or year is compared whole with the one before; all time runs from the month of the
first record and is compared with nothing. It shows what was collected and invoiced with the
change against the period before; money in as a chart (by day, month, or — past three years
of all time — by year); how
patients paid; what earned the most (by what was invoiced); the work invoiced under each
doctor; what is owed as of today by how long it has waited (30 / 60 / 90 days and over) and
who owes the most; and Export CSV for the period's payments. Two parts answer to other
grants: what was spent, by category, and what is still to pay suppliers need `expenses`;
the doctors' shares in "what the clinic kept" need full control — without it the chain reads
"left after expenses". A card with nothing in it is left out. Refused, not just hidden, for a
member without the capability and for a doctor whose invoices are their own.

**The Expenses screen** (redesigned 2026-11-16, decision 146) answers two questions before any
list: **Spent** in the month on screen (the month arrows live in that card, because only
spending changes by month) and **Still to pay** — everything owed to suppliers and outside
labs, with how many are overdue; the card opens that list. Under them one list at a time, by a
switch mirrored into the URL: **Spent** (the month's expenses grouped by day, each with its
category, how it was paid and any note, beside "Where it went"), **To pay** (`?view=pay`,
supplier by supplier with their bills and Pay) and **Every month** (`?view=monthly`, the
repeating bills). Categories are set up from a small button, in a window of their own. Stock's
"still to pay" link opens `?view=pay`; an old `#to-pay` link still does.

**One form adds any expense** (2026-11-16, decision 147). Add expense opens on a three-way
choice — **Paid** · **Not paid yet** · **Every month** — and the fields follow it: a paid one
asks the date, how it was paid and a receipt; one not paid yet asks the bill's date, when to
pay by and who it is owed to; every month asks the day of the month instead of a date, and no
receipt. Saving a new one shows the list it went to (Spent, To pay or Every month); a repeating
one records this month's expense at once. Its own form is gone: "Add a repeating bill" on the
Every month list opens the same form with Every month chosen, and editing a rule opens it
there too, with Running / Paused.

**Icons.** Each Finance tab carries one — Invoices & payments a receipt, Claims a shield,
Earnings coins in a hand, Expenses a banknote, Analytics a column chart — and the switches
inside use the same pictures (a card for Payments; banknote, calendar-clock and repeat for
Spent, To pay and Every month). On a phone the switches drop theirs to fit, and the strip
scrolls the open tab into view.

**A doctor's invoices are their own.** A doctor who is granted Invoices, and who is not the
admin or on full access, sees only invoices carrying their name on a line
(`invoice_line_doctors`) — in the list, the payments tab, the detail page, the PDF route,
the dashboard's unpaid count and the patient file's invoice tab and balance. Ten server
actions that take an invoice id call `mayTouchInvoice` for the same reason: hiding a row
while leaving `voidInvoiceAction` reachable by id is a wager, not a permission. They get no
clinic totals either, whatever else they hold — a screen that filters the rows and sums
every row in the clinic above them is two different answers stacked. **Reception is never
filtered**: settling at the desk for whoever is in the chair is the job.
Attribution is set when the invoice is raised and not changed afterwards, so a filtered
doctor has no way to point a line at themselves (decision 88).

### Money views

Invoices list filters (All / Unpaid / Partly paid / Paid) plus Today, This week, This month
and Outstanding totals.

### JoFotara — Jordan's national e-invoicing (`einvoicing` module)

Mandatory for taxpayers inside the net since 1 April 2025. Off unless the agency licenses it
**and** the clinic fills in its registration — the only opt-in module, because a missing
feature key meaning "enabled" is right for something a clinic already pays for and wrong for
something that files their sales with a tax authority (`OPT_IN_FEATURES`,
[src/lib/features.ts](src/lib/features.ts)).

**Registration** (`clinic_einvoice_settings`, one row per clinic, RLS-isolated, read by the
worker under `withSystem`, never returned to the browser): taxpayer type `income` |
`general`, registered name, tax number, income source sequence, Client ID, Secret Key, and a
live/test device switch. A separate table rather than columns on `clinics` because several
server components select `cl.*` and pass the row to a client component. The settings screen
receives `hasSecret`, never the key; saving a blank key means *unchanged*.

**Taxpayer types.** `income` charges no sales tax — most small Jordanian clinics, the
services registration threshold being JOD 30,000. `general` is per-line sales tax. **Both
carry the income source sequence** (تسلسل مصدر الدخل) on every invoice; a registration without
it is not ready, for either type. Special sales tax is deliberately not offered: it covers goods no clinic
sells, and a menu entry nobody should pick is one somebody eventually picks.

**The document** ([src/lib/einvoice/ubl.ts](src/lib/einvoice/ubl.ts)) is UBL 2.1 XML, base64
in a JSON body, `POST /core/invoices/` with `Client-Id` and `Secret-Key` headers. `388`
invoice / `381` credit note; sub-type digits encode cash (`011`/`012`) vs receivable
(`021`/`022`) and income vs sales taxpayer. Its shape follows ISTD's technical guide for the
e-invoicing API (v1.4) as two independent readings agree — the jofotara-kit validator's rule set
and the jafar-albadarneh PHP SDK, whose author has filed income invoices live. Reconciled on
2026-11-15, when it was found wrong in eight places; the rules that matter:

- every amount carries `currencyID="JO"` (the document and tax currencies are `JOD`);
- an **income** invoice has **no tax block at all**, line or document; a **sales** invoice has
  one on every line, with the category inside `TaxTotal › TaxSubtotal › TaxCategory`, never
  under `Item`;
- ISTD's categories are `S`, `Z` (**exempt**) and `O` (**zero-rated**) — the opposite of UN/ECE
  for two of them, and no `E`. `istdCategory` maps ours: exempt → Z, zero-rated → O, out of
  scope → Z. Sales-tax rates are limited to 1, 2, 3, 4, 5, 7, 8, 10 and 16%;
- `TaxExclusiveAmount` is Σ quantity × price **before** discount; the allowance is the sum of
  the line discounts; `TaxInclusiveAmount` = that − discount + tax = `PayableAmount`;
- the buyer is `PartyIdentification` scheme `NIN` — the patient's national number when the file
  has one, empty for a walk-in cash sale. The name goes always; it is required on a receivable
  invoice or one over 10,000 JOD;
- a credit note's `BillingReference` is the original's **number, UUID and payable amount**, its
  reason is `PaymentMeans/InstructionNote` (code 10), and its sub-type is the original's — a
  cash invoice is reversed as cash. A sales return also carries `TaxableAmount`,
  `BaseQuantity C62 = 1`, document `TaxSubtotal`s and `PrepaidAmount 0`.

**Preflight** (`preflight` in ubl.ts) refuses, before anything is sent and in a sentence the
clinic can act on: a missing or non-numeric income source sequence or tax number, a rate ISTD
does not take, a credit note without its original. It fails the invoice the way an ISTD
rejection would. A document that comes to nothing (a free visit, or one the insurer covers in
full) is skipped — ISTD refuses zero.

**The verdict is in the body, not the status code.** A 200 can carry `EINV_STATUS:
NOT_SUBMITTED` with `EINV_RESULTS.ERRORS`; that is a rejection, with ISTD's messages kept.
`SUBMITTED` / `ALREADY_SUBMITTED` (a retry of a filed document — same UUID) is accepted. A 200
with no verdict and no QR is not counted as filed; it is retried.

> ⚠️ Still a reading of the guide, not ISTD's own acceptance, and ISTD has no sandbox. The
> first real filing from a clinic's own device is the test that settles it — file one small
> real invoice, check it appears on the JoFotara portal, then reverse it with a credit note.

**When it files.** Three triggers, one function, one dedupe key — whichever fires first wins:

1. the first payment is recorded (the primary trigger, and where cash/receivable is decided);
2. the invoice is delivered (WhatsApp send or PDF download);
3. a daily 04:00 sweep for anything non-draft still unfiled after 24 hours, which also
   rescues submissions stranded by a worker restart.

Never in the path of taking money — always a queued job. Sending and downloading **wait for
the stamp**, because an invoice PDF without its QR is the document that is not compliant; a
successful submission clears `pdf_path` so the next render includes the QR.

**Failure.** A 4xx is not retried — it is the invoice, not the weather, and would be rejected
identically four more times. Timeouts, 5xx and 429 get the job runner's backoff; when the
attempts run out the invoice goes `failed`, keeps ISTD's own words, and staff are notified
once (`dedupeKey`). A **Try filing again** button on the invoice clears the dedupe key and
requeues.

**Corrections.** ISTD has no delete. Voiding a *filed* invoice raises a **credit note** —
`381`, `credit_note_of` pointing at the original, lines mirrored, own number, submitted the
same way — and both invoices show the link. Voiding an unfiled one behaves as before. It does
not touch the payment ledger: `payments.amount > 0` forbids a negative row, so refunds remain
a gap this product has.

**An insured invoice files the patient's share only** ([src/lib/einvoice/share.ts](src/lib/einvoice/share.ts)).
The insurer's share is invoiced to the insurer — by Hakeem Claim, which issues the JoFotara
invoice itself when a claim is submitted through it, or by the clinic directly — so filing the
full total against the patient reported it twice. The patient's document spreads
`total − insurer_amount` over the same lines in proportion to each line's gross, to the fil
(largest remainder; each line's discount folded into its price; tax is the share less the
net, so the document totals exactly what the patient owes). `einvoice_excluded` records what
a filing left off, and a credit note splits by the original's record rather than today's
insurer amount — null, on anything filed before this existed, means nothing was left off. Cash
or receivable is judged against the patient's share. An invoice the insurer covers in full is
never queued (and the nightly sweep skips it). Once filing is pending or done, the insurer
amount is locked (`einvoice_split_locked`); the way to change it is the credit note. Not yet
built: Clinicti filing the insurer's own invoice — its shape (per visit, monthly, or via Hakeem
Claim) waits on what EHSI and the insurers require.

**The device secret is sealed at rest** (`APP_ENCRYPTION_KEY`, see §29): sealed when the
settings route saves it, opened only by `submitInvoice` in the worker at send time — loading
the settings also happens while a payment is recorded, and a missing key must never stop the
desk taking money. Without the key a sealed secret makes the filing fail, unretried, with the
reason on the invoice.

**On the invoice**: the QR (rendered from `einvoice_qr` at request time), the seller's tax
number, the UUID, and the credit-note reference. **Trail**: `invoice_einvoice_events` records
every queue, acceptance and rejection per invoice — mirroring `document_events` rather than
`audit_log`, which has no clinic-facing viewer.

**Testing**: [scripts/mock-jofotara.ts](scripts/mock-jofotara.ts) stands in via
`JOFOTARA_BASE_URL` and validates the document rather than rubber-stamping it — the real
endpoint is never in a test's reach, because filing an invoice is recorded and irreversible.
It parses the XML and enforces the guide's rules under jofotara-kit's rule ids (structure and
order, header, parties, `JO` amounts, line and document arithmetic, income vs sales tax blocks,
categories and rates, returns), remembers what it accepted so a credit note must reverse an
accepted invoice by its number, UUID and type, and answers in ISTD's shape. `qa-einvoicing`
queues every filing with its job pushed a day ahead (`held`), and switches filing off for the
browser void, so a worker running on the same machine — which never saw `JOFOTARA_BASE_URL` —
cannot claim one and send a fixture to the real ISTD.

---

### Expenses (`/c/{slug}/expenses`)

What the clinic pays out — the other half of the money, and the thing that turns "collected"
into "kept". Attached to nothing but the clinic: not a doctor, not a patient, not a service
section. A purchase the clinic made is not a deduction from anybody's pay.

- `expenses`: amount (`> 0`, the direction is the table not a sign), `spent_on` (a **date**,
  so every reader uses `fmtDateOnly`), vendor, note, method (cash · CliQ · card · transfer ·
  **cheque**, which the patient-side methods do not have), an optional receipt, and
  `category_id`/`schedule_id` both `on delete set null`.
- `expense_categories`: seeded per clinic — Rent · Salaries · Supplies · Lab · Utilities ·
  Marketing · Other — renameable, recolourable, hideable and deletable. Deleting one drops
  its spend into the uncategorised group; it never destroys it.
- `expense_schedules`: the recurrence **rule**, a separate table so a template can never land
  in a total. `day_of_month` 1–31, clamped to the month's last day, so "the 31st" means the
  28th in February rather than never firing.

**Repeating bills** are posted by `postScheduleMonth` (`src/lib/expenses.ts`), called two ways:
by `postRecurringExpenses` (`worker/expenses.ts`, registered in the scheduler's tick array) for
every clinic once a minute, and by the save on the expenses screen for the rule just entered —
so its bill is in the month's total when the page comes back rather than up to a minute later.
The claim on `last_posted_on` makes the two safe to race. Driven by stored state rather than by
the clock — see decision 76 for why an exact-hour gate would skip a month.

**A bill belongs to the month it falls in, not to the day** (decisions 96–98). The month's
occurrence is written as soon as the month is current, so rent due on the 25th is part of
that month's expenses from the 1st, and a rule described after its day has gone by still
records that month. `spent_on` is the due date, so the row is dated for the day the bill is
for. The claim compares months rather than dates, so moving a rule's day mid-month cannot
bill it twice. It never backfills: only the current month's occurrence is considered, so a
worker down for three months posts one rent, not three.

**Receipt**: one photo or PDF per expense, attachable while the expense is still being
typed — the file is held and sent as soon as the row has an id. ≤ 10 MB, served back through
`fileResponseHeaders`
so anything off the inline allowlist is an attachment rather than a scripting document.
**CSV export** at `/api/c/{slug}/expenses/export`, with every free-text column escaped.

**Access**: the `expenses` capability — top-level, in no role's defaults, never inherited,
included in `full`. Granted per person by an owner.

An expense paid for a face chart delivery says so ("Delivery of Botox"), links to Stock for
somebody who keeps it, and warns before it is deleted that the units stay on hand.

**What is owed — To pay (ذمم, 0099, [src/lib/bills.ts](src/lib/bills.ts))**. Goods taken on
credit and bills not paid yet are `supplier_bills` (who is owed, amount, the bill's date, an
optional pay-by date, a note), never expenses. **Add a bill to pay**, or **Payment → Not paid
yet** in Add expense, writes one; **Receive stock → Not paid yet** writes one for the product's
company, and the delivery carries it (`stock_batches.bill_id`). The To pay card, above the
month's expenses and never scoped to it, lists what each supplier is owed (a name typed two
ways is one supplier), each bill with its date, its pay-by (red once it has passed) and what
was paid of it, plus what the outside labs are owed (read from Lab work, opened on its To pay
tab). **Pay** takes all or part of what a supplier is owed, never more, settles the oldest
bills first, and writes one expense per bill paid on the day it is paid (`expenses.bill_id`;
a delivery's bill under Supplies), with Undo. What is owed is never stored: a bill less the
expenses pointing at it, so deleting a payment in Expenses makes the bill owed again. A bill
cannot be cut below what was paid toward it; deleting one leaves its payments in Expenses.
Profit counts the money when it is paid, as it always counted expenses. Stock shows what is
still to pay the companies, a delivery not paid for, and each company's balance; deleting a
delivery on credit takes its bill with it unless something was paid toward it (Undo restores
both). Access: `expenses` to add, edit and pay bills; `stock` to receive on credit.

### Stock (`/c/{slug}/stock`)

The shelf of every clinic, whatever its work (0135; the `stock` module, on in every plan, and
the `stock` capability). Tables keep their 0085 names: companies → products
(`aesthetic_products`) → batches (a delivery) → moves. On hand is never stored: it is the sum of
the moves. Three tabs, mirrored in `?view=`: **Shelf**, **To order**, **What services use**.

- **Starting**: an empty shelf offers the usual products for the clinic's specialties
  (`lib/stock-starters.ts`, all 15), each with its kind, unit, pack and low line. A product has a
  kind (consumables, medicines, materials, injectables, retail, other) and one of 22 units.
- **What services use** (`service_supplies`): set once per service — a composite filling takes
  half a syringe and a carpule. Then the work takes it by itself, in the database:
  chart work (dental, face or general) when it becomes done, handed back when voided or put back
  to planned, gone with it when undone; a service billed on its own (no chart work behind the
  line) when the invoice is made (`stock_take_invoice`, called by `createInvoiceAction`), handed
  back when the invoice is cancelled or deleted. A credit note takes nothing. **Supplies never
  touch a doctor's share**; only the face chart's own product picks do (0081).
- **Count the shelf** (`stock_count`): what is really there; short is taken from the batch that
  expires first, over is added to the latest delivery or, never received, becomes an opening
  delivery with no expense. **Take out** records what was used, wasted or expired outside a visit.
- **To order**: everything at or below its low line, by company, with packs suggested from the
  last 30 days' use (`suggestPacks`), the order written out for the company's WhatsApp or to
  copy, and **It came** opening the delivery with those packs.

- **Receiving** makes a batch and a Supplies expense in one step, dated the day it came — or,
  taken on credit, a bill to the company under To pay (0099), which reaches Expenses when paid —
  or, **already on the shelf** from before the clinic kept stock here, no expense at all.
  A company's "bought" counts only deliveries paid or owed.
- **Using**: a treatment takes the batch that expires first; expired batches come last, and the
  chart warns when they are all that is left. Used with none on hand still records, and the
  next delivery settles it; voiding afterwards gives the units back to that delivery.
- **Deleting** is one tap with an Undo (read back from `audit_log`, same person, 30 minutes).
  A product or company something reaches back to is archived instead; a delivery a treatment
  drew from cannot be deleted; a delivery's expense goes with it unless somebody changed it.
- **Connected**: each product has a history (patients named only with `patients`); the chart
  names the lot a patient received; renaming or archiving a product carries to its price;
  companies show what was bought from them; Stock links to Face prices (under More) where the
  clinic has the face chart, and they link back.
- **Running low** has one rule (`needsRestockSql`), shared by the nav badge, the page, the
  dashboard card and the worker. `worker/stock-alerts.ts` tells the owner and the desk who keep
  Stock, once per occurrence (claimed in `jobs` by `dedupe_key`), between 09:00 and 21:00.
- People without `stock` are not sent product costs on the chart (`withoutCosts`).

### Face chart: the clinic's own treatments and their kinds (0094)

The thirteen treatments in `src/lib/charts/face/catalog.ts` are a start, not the list. A doctor
adds one at the chair ("Add a treatment", on the areas just picked) or a kind of any treatment
("Add a kind": TCA or glycolic, PDO or PLLA).

- `aesthetic_treatments` keys are `aes_c_<id>`: the `aes_` prefix keeps them with the face prices
  and off the dental list. Never deleted, archived: past entries name them. `resolveTreatment`
  finds built-in and own alike, and every reader (recording, prices, packages, products) uses it.
- `aesthetic_treatment_variants` belong to any treatment. A kind may have its own price (a service
  whose `chart_variant` is the kind's id) and may preselect a product. Pricing picks the kind's
  price, then the product's, then the treatment's (`pickFacePrice`).
- Each entry freezes how it counted and which kind it was in `chart_marks.detail`, because the
  clinic may rename or archive its own treatment later; `shapeOf` reads it when the catalog cannot.
  The invoice line names the kind.
- Settings → Face prices adds one too, with the same form, and lists it at once for its price.
- Built in since 2026-11-08: six more treatments in code (biostimulator, exosomes, IPL, carbon
  laser peel, microdermabrasion, dermaplaning), and 26 kinds of the built-in ones as rows (0097:
  `face_seed_kinds`, once per clinic, on the migration and when `aesthetic` is switched on;
  a kind the clinic switched off is not brought back).

### Face chart: points, and the head turned (2026-11-08)

Any treatment is recorded on any part of the face; a treatment's usual parts only order the
list. The price is a box when recording (`fee_manual`), and Retouch records a top-up against an
earlier entry (`redo_of`) at the price the doctor says, 0 if free.

- A tap stores the exact spot, `areas[].points [{x, y, v}]`, as shares of its picture; the part
  follows from where it is (`zoneAt(x, y, view)`, which the server re-asks of every point). Dots
  alone choose where (Yamen, 2026-11-08: "just depend on the dot"): no quick picks, no outlines,
  no tinted parts. The parts are invisible buttons for the keyboard; Enter puts a dot in the middle.
  Work recorded on a whole part before dots is drawn as a dot in that part's middle (the back of the
  head and neck on the left profile).
- Five pictures, `VIEW_SRC`: left, front-left, front, front-right, right, the patient's sides.
  The turned ones were cut from one Canva sheet (page 2 of design DAHZTbj2560) and set at the
  front's 945 × 1264; `zonesOn(view)` places only the parts each one shows.
- The five pictures are one head (`lib/charts/face/head.ts`, fitted by
  `scripts/bake-face-head.ts`): each height a closed curve fitted to the outlines on the front,
  profile and three-quarter pictures and to where the eye corners, cheekbones and mouth corners
  are; each turned picture keeps its own heights and is pulled to meet its own eyes, nose, lips
  and chin. A dot is a spot on that head, drawn on every view whose picture faces that skin and
  on no other (Yamen, 2026-11-08: "if I put something on the left ear it should not disturb my
  work on the right ear"): the right half of the forehead is not on the left profile, the middle
  of the lips is on both. The ears are parts of their own (`ear_r`, `ear_l`) and are matched
  outline to outline. Stored points are unchanged: the spot is worked out from the picture and
  place they were tapped on. One opens a card with what was done, by whom, how much and with
  which product, and Treat here again. Repeat starts on the same spots.
- The profiles add the back of the head and of the neck (`BACK_ZONES`), where a migraine's toxin goes.
  Every treatment is always offered, the usual ones for the dots first.
- Colours and deleting (0098 `aesthetic_treatment_looks`): Settings → Face prices picks each
  treatment's colour (dots, cards, the key under the face) and deletes it with Undo; a deleted one
  is not offered anywhere and refused for new work, and can be brought back.

### What the clinic kept

On the Earnings tab, gated on `invoices.analytics` **and** full control, the chain rather
than one composite:

```
Collected            8,400        what the patients paid, tax included
Sales tax           −1,159        only rendered when the clinic charges any
Doctors' share      −2,100
Expenses            −3,050        only for a reader who also holds `expenses`
──────────────────────────
Clinic kept          2,091        may be negative, and is coloured when it is
```

Tax comes out because otherwise the sign can be wrong (decision 78). Expenses are counted
tax included, with no input tax reclaimed — exact for an unregistered clinic, deliberately
conservative for a registered one. The money-in side is scoped by UTC instants and the
money-out side by calendar dates; `clinicProfit` is the only place they meet.

One-off expenses count when they happen; **repeating bills count from the start of the month
they fall in**, which makes this figure an accrual on the money-out side against takings
measured on the day they arrived (decision 98). Deliberate: the question asked of this screen
is what the month costs, and a rent that appeared on the 25th would otherwise make every
month look profitable for three weeks.

---

## 16. Insurance & claims

*"Reception's question at the desk is 'how much does this person pay right now'."*

### Insurers

`insurers` per clinic: `name`, `code` (what reception types into the insurer's own portal —
almost never the same string as the name), `notes`, `active`. Unique on `(clinic_id, name)`.

**Terms** (migration `0065`): `coverage_percent` (what the company pays) and an optional
`coverage_cap` (the most it pays on one invoice), set on the insurers screen. With them, a new
invoice for an insured patient fills in `insurer_amount` itself — at creation, before the first
payment, because the split decides what JoFotara is told and locks once filing starts. No terms,
no change: the amount waits for a person, as before. The claim card suggests the share when a
company with terms is picked, only into an empty box. All the arithmetic is
[src/lib/insurance.ts](src/lib/insurance.ts), pure and shared by the server and the screens.

### On the patient

`insurer_id`, `insurance_no`, `insurance_valid_until` — so the desk can see cover has lapsed
before the visit rather than after the claim. The patient file gives them an **Insurance card**
of its own (hidden for a clinic with no companies): whether cover holds *today* — active, ending
within 30 days, or expired, measured against the clinic's own date with the column read as text
— the company's terms, photos of the card (`patient_files.kind = 'insurance_card'`, camera on a
phone), and this patient's claims with what the company still owes. The header carries the
company, in red once cover has lapsed. Lapsed cover takes no share on a new invoice and says so
on its claim card; the invoice still names the company, in case the patient renewed.

### On the invoice

`insurer_id` and `insurer_amount` — what the company is expected to cover. `total` stays the
**full** price, so the patient's share is `total - insurer_amount` and never needs storing twice.

- **Claim status**: `none` | `to_submit` | `submitted` | `approved` | `rejected` | `paid`.
  `none` is the common case — most visits are cash.
- `claim_ref`, `claim_submitted_at`, `claim_note` carry the rest.
- The claims worklist is "everything not settled", read straight off a partial index on
  `claim_status <> 'none'`.

### The claims screen (`/c/{slug}/claims`)

A tab of the money section, behind the `invoices` capability and only for a clinic with at least
one company (`hasInsurers` on the finance viewer). Scoped like the invoice list. Loaded by
[src/lib/claims.ts](src/lib/claims.ts), the same loader the statement uses:

- **Per company**: what it owes (to submit, submitted, approved), how many were rejected, and the
  amount aged by issue date — ≤30, 31–60, 61–90, 90+ days. Across every open claim whatever the
  list is filtered to; a card is also the company filter.
- **The list**, filtered by company, status (open by default) and month, each row with the
  patient's national number and policy, and lapsed cover flagged.
- **Bulk work** on the ticked rows: submitted (stamps `claim_submitted_at`), approved, rejected
  (the reason kept in `claim_note`), and **paid by insurer** — which records a real payment on
  each invoice, by transfer, for the company's share or what is left owing, with the company
  and the transfer reference on it. The invoice settles, the patient's balance stops counting
  the company's money, and earnings see it collected. No message goes to the patient.
- **Monthly statement**: `/api/c/{slug}/claims/export` — the filtered claims as Excel, one row
  per claim (patient, national number, policy, services, billing codes, total, company's and
  patient's share, status, reference, and a totals row) plus a sheet of service lines. Audited
  as `claims.export`.
- Claims are still entered in the insurer's or Hakeem Claim's portal by hand. Hakeem Claim
  (EHSI's national claims hub) has APIs for clinic systems, but the spec is partner-only; the
  adapter waits on it. With JoFotara on, only the patient's share is filed (see JoFotara above).

---

## 17. Dashboard

**Nav order** (sidebar, and the first four become the phone's bottom bar):
Dashboard · Patients · Calendar · Finance · Documents · [Devices · Lab work · Stock] ·
Conversations · Campaigns · Automations · AI agent · Settings. Finance is one entry for Invoices,
Payments, Earnings, Expenses and Claims (tabs inside it, pointing at the first this member may
open); the waitlist is a tab of the Calendar. Devices and Lab work appear only once the
clinic has a machine or a lab; Stock is there for every clinic unless the module is off. The order is the clinic's working day,
not the order the features were built — it decides what a receptionist reaches with one thumb.
Each item is filtered by the member's capabilities.

**A tap is answered at once** (2026-11-14). Pages are rendered on the server, and on a phone on
mobile data the old screen used to stay up, with the tapped tab unlit, until the new one
arrived. The shell now takes the destination from the click itself: the tab lights at once and
a thin line runs across the top of the screen (`.nav-progress`, after 120ms so an instant page
does not flicker) until the path changes, Back is pressed, or fifteen seconds pass. The
workspace's fallback skeleton (`c/[slug]/loading.tsx`), which shows before a page's own one has
been fetched, is a title over a list — the shape nearly every page shares — and no longer the
dashboard's four tiles. On a phone each announcement is cut to two lines (tap for the rest) with
a 40px close button.


The one screen everybody can open. Tiles respect the same capabilities as the nav:

- **Set up your clinic** (owner / full access, until done): only the steps left get a row;
  finished ones are a line of ticked chips under them, so a clinic one step from done is not
  shown a screen of struck-through items.
- Today's appointments: **the same list for every role** (2026-11-08) — the clinic's whole day,
  with counts across the top that also filter (in the waiting room · with the doctor · coming ·
  finished), each row's stage, and the next step (Arrived / Call in / Finish). A doctor's own
  patients read "You" where the others name their doctor. On a phone the list comes before the
  number tiles, for everybody. The calendar's Patients today board likewise opens on Everyone for
  every role, with Mine and each doctor as chips.
- Unread conversations (requires `conversations`)
- Revenue this week vs last week, with direction (requires `invoices`) — no comparison line
  when both weeks are empty.
- Owed to the clinic, no-show rate, new patients — four tiles, chosen by what this member may see.
- Pending items: unpaid invoices, unconfirmed appointments, patients due back.
- 14-day charts (collected, appointments), what earns, by doctor. A fortnight of zeros is one
  line ("Nothing in the last 14 days"), not fourteen flat bars.
- No WhatsApp or AI status badges: a disconnection reaches the owner as a notification.

All counters are one SQL statement, not a query each. (Related perf note: `Promise.all` over
a single `pg` client is a no-op — node-pg serializes per connection. Merge the SQL or open
separate transactions.)

---

### Reports (`/reports`, 2026-12-03)

One sidebar section for the clinic's figures, a tab per area, the same period on every tab
(`?p=month|year|all|YYYY-MM|YYYY`, three presets and a menu). Loaders in `src/lib/reports/`,
pages in `src/app/c/[slug]/reports/`, one export route `api/c/[slug]/reports/[area]/export`.

| Tab | Who | What |
|---|---|---|
| Overview | two or more clinic areas | What needs attention now (`insights.ts`, fixed windows ending today, each with a button to the screen that fixes it), then one card per area |
| My work | a doctor with `reports` (every doctor by default) | Their own visits, no-shows, patients, diary fill (and the next 14 days), plans with nothing booked, what they did |
| Appointments | `reports.appointments` | Booked, attended, no-show and cancel rates; visits trend; busy-hours grid; booking sources; who cancels and why; waiting room; how far ahead |
| Patients | `reports.appointments` | New files, seen, returning, slipping away (180 days); where they came from (0128); age and sex; recalls kept |
| Treatments | `reports.treatments` | Done (a bridge is one), planned, planned with nothing booked, done and not billed (Ready to bill's rule); labs; paperwork |
| Money | `invoices.analytics` | The old Analytics page, whole |
| Team | `reports.team` | A card per doctor (visits, missed, patients, time in room, diary fill, treatments, billed with Money); bookings and payments by person |
| Messages | `reports.messages` (masked without the inbox) | Sent, delivered, read, failed and why; reply times; reminders vs missed visits; automations; campaigns; AI |
| Branches | Money in two or more branches | The branches table, following the period |

Rules: the Reports switch in the access editor ticks no area; amounts inside a report show only with Money;
a name links to the file only with `patients`; downloads carry no phone numbers and name patients only
with `patients.export` (DECISIONS 166–168). Figures that need the desk's habits (Arrived / In room, marking
visits) are hidden below ten samples. QA: `scripts/qa-reports.ts`.

## 18. Notifications & PWA

### Writing a notification

Every notification goes through `src/lib/notify.ts`, which calls the database function
`app_notify()` (migration 0061). Three things are decided there, in one statement:

- **At most once.** The key is scoped per recipient (`${dedupeKey}:${userId}`) against a
  partial unique index. Callers that should fire once per event pass one (e.g.
  `waitlist_booked:${appointmentId}`); callers that legitimately repeat pass none.
- **Who may be addressed.** Inside a member's own transaction: themselves, or a member of
  the clinic that transaction is acting for. Anybody else is *skipped*, not refused. The
  worker and public routes (system context) may address anyone. It is a `security definer`
  function because the `ON CONFLICT` clause holds the new row to the **read** policy, and a
  colleague's notifications are not ours to read. Before 0061 a member notifying a colleague
  was refused by RLS and the refusal rolled back the whole transaction — in-person signing,
  a staff decline, "request a new link", sending a document a doctor must sign — in any
  clinic with more than one owner or receptionist.
- **Switched off.** A kind the recipient set to *off* is never written.

The registry of kinds lives in `src/lib/notification-kinds.ts`: which personal switch
silences each kind, which are urgent, how long a push may wait. The worker, the preferences
page and the header all read it.

### In the app, the moment it happens

- **Bell badge**: live unread count on the sidebar bell; on a phone, a dot on **More** and a
  count beside Notifications in its sheet. Also the installed app's icon badge
  (`navigator.setAppBadge`, and from the service worker on each push).
- **Pop-ups**: a new notification appears top-end on whatever screen is open (not on the
  notifications page itself, whose list updates in place). Tap opens it and marks it read;
  it leaves after 8 s, paused while hovered; at most 3 at once. Optional chime.
- Both ride the realtime stream (`notifications` events for this user, from this clinic and —
  via `subscribeUser` — from any other clinic they belong to). The header re-reads once when
  its connection opens, so nothing written between render and connect is missed.
- **One live connection per tab.** `useRealtime` pools every subscriber on a screen into one
  `EventSource` carrying the union of their tables, reopened (new before old closes) only
  when the union changes. A header subscription on top of each screen's own would have been
  two per tab, and HTTP/1.1 allows six per site across all tabs.
- Reading on one device clears the badge everywhere: the emit trigger also fires on
  `update of read_at`, with no row id so a mark-all folds into one event per transaction.

Notification centre: **Inbox** (All / Unread, paged by `before=`, merged live) and
**Settings** tabs; `?tab=settings` links straight to the second.

### Personal settings (`users.notification_prefs`)

| Setting | Values |
|---|---|
| Per kind (grouped: appointments, summaries, patients and documents, the clinic) | **Phone and app** · **App only** · **Off** |
| Quiet hours | on/off, from, until (clinic timezone), let urgent alerts through |
| While in the app | pop-ups on/off, sound on/off |
| Language of my notifications | Arabic / English (`users.locale`) |
| Before my appointments (doctors) | `clinic_members.reminder_minutes` |

- A row is shown only for what this person can be sent — by their access and by which of the
  clinic's team alerts name their role.
- Legacy booleans keep their meaning: `false` = app only.
- **Cannot be switched off**, only kept in the app: the WhatsApp number (`whatsapp_*`) and
  the AI assistant handing a patient back (`ai_escalation`). `document_integrity` and
  `test` answer to no switch.
- **Send me a test** (`POST /api/me/notifications/test`, one per 15 s) writes a real
  notification, so the badge, pop-up and push can each be seen working on a device.

### Web push

- VAPID web push (`web-push`), subscriptions in `push_subscriptions`, mirrored **once** per
  notification (`push_sent` flag). Revoked subscriptions are pruned.
- What goes to the phone is decided by `planDelivery()` (pure, tested at any hour):
  already read in the app → not pushed; *app only* → not pushed; inside quiet hours → held
  in `push_after` until they end, then everything held for one person comes out as **one
  summary push**; urgent kinds break through if allowed; a reminder is not held, because
  late it is noise.
- Push **urgency is high** for urgent kinds, reminders, bookings and appointment changes, so
  a phone in battery saving does not sit on them. TTL: 30 min for reminders, 6 h urgent,
  3 h otherwise.
- One lock-screen entry per event (tag = notification id); summaries replace their own
  previous one (tag = kind). Tapping marks it read and focuses or opens the app; text
  direction follows the words (Arabic RTL, English LTR).
- **Critical alerts fall back to WhatsApp** on the staff member's own number when no push
  subscription is live: `whatsapp_disconnected`, `whatsapp_errors`, `ai_escalation` — exactly
  the failures that make the app itself untrustworthy.
- Rows more than a day past their moment are marked sent by a sweep, so the unsent index
  stays the size of the backlog.

Worker-written texts (reminders, summaries, appointment alerts) are in the **recipient's**
language (`src/lib/notification-text.ts`); `users.locale` is `ar` unless chosen otherwise.

### Doctor and team alerts (`clinic_staff_alerts`)

Rows the clinic edits on its own automations page (**Team alerts** tab,
`/automations?tab=alerts`), not hardcoded rules. Every clinic is given these — by a trigger
on `clinics`, so a clinic created down any path has them, because a clinic missing them does
not look broken, its doctors simply stop being reminded. 0061 added the last six to every
existing clinic.

| Kind | Default | To whom |
|---|---|---|
| `patient_message` | instantly, each WhatsApp message (0110; a row since 0111) | owners, whoever else answers the inbox, and **doctors** — the patient's own (next visit's, else last visit's, or the thread's assignee), every message for a doctor who answers the inbox |
| `appointment_reminder` | each recipient's own `reminder_minutes` | the appointment's doctor |
| `day_schedule` | 08:00 | each doctor |
| `unread_digest` | 12:00, only if ≥ 3 unread | owners + receptionists |
| `day_end` | 20:00 — completed, no-shows, revenue | owners |
| `appointment_booked` | instantly | the appointment's doctor |
| `appointment_cancelled` | instantly | the appointment's doctor |
| `appointment_rescheduled` | instantly (time or doctor changed) | the appointment's doctor |
| `unconfirmed_tomorrow` | 17:00, only if any | owners + receptionists |
| `tomorrow_schedule` | 20:00, **off** by default | each doctor |
| `weekly_summary` | Sunday 09:00 — last 7 days | owners |

- **One row per job** (0111). The add dialog lists every alert once (it used to offer the
  same ones per role, "Appointment cancelled" three times, and each pick made another row);
  picking an instant alert the clinic has opens that row, and a new row of the same kind at
  the same time adds its people to the existing one. 0111 merged the duplicates clinics had.
- **A patient writes on WhatsApp** (`worker/wa/message-alert.ts`): one line per conversation
  and person, replaced by the latest message. A doctor who cannot open the inbox is sent to the
  team chat (push button "Tell the team") to pass it on. Not sent for a short reply a waiting
  flow understood — the "1" that confirms or books — since the flow acts on it; a reply it
  could not read, or a longer one, is. A `notify_staff` step within 15 minutes of a reply
  skips anyone whose bell still has that message unread. Each person can still set it to app
  only or off ("Patients' WhatsApp messages"), doctors included.
- For the reminder and the three instant kinds, *doctor* means **the appointment's own
  doctor**. Nobody is told about a change they made themselves (`actorUserId` in the trigger
  payload). A booking from the public link or the AI assistant does not re-notify the front
  desk, which its own `booking` / `ai_booking` notification already told. A request awaiting
  approval is announced when approved. An appointment already over wakes nobody.
- Moves are emitted as `trigger:appointment_rescheduled`, held 60 s and keyed per
  appointment, so dragging a block around the calendar is one alert about where it ended up
  (and none if it ended where it started). The worker frees the key as it runs.
- Instant alerts run after the clinic's automations for the same trigger and cannot fail the
  job (a retry would re-run the automations); they are keyed by the job.
- `minutes_before = null` means **"whatever each person set for themselves"** — the
  per-member `reminder_minutes` the notifications page writes. A number overrides it
  clinic-wide, which is how a clinic adds a second, earlier nudge without touching anybody's
  preferences.
- A clinic can add rows, change the hour, change the audience, or delete what nobody reads.
  Two rows of the same kind at different hours are two different digests.
- `day_schedule` / `tomorrow_schedule` send a **doctor** their own list and anyone else the
  clinic's — "how busy are we" and "what have I got" are the same question about different
  rows.
- Every summary checks what its recipient may open: the takings only with
  `invoices.analytics`, the unread digest only with `conversations`, the clinic's lists only
  with `calendar`.
- **Catch-up windows**: a reminder may go out up to 10 minutes after its moment, a digest up
  to 15 minutes after its hour — so a worker restarting over a deploy no longer skips them.
  The keys stop the width sending twice: reminders are keyed by appointment **and start
  time** (a moved appointment is reminded again at its new time; 0061 rewrote recent keys so
  nothing repeated on the day it shipped), digests by alert per clinic-local day
  (`digest:{kind}:{alertId}:{date}`).
- Notification `kind` values for the first four are unchanged (`doctor_reminder`,
  `daily_summary`, `day_end`, `unread_digest`) because every user's saved preferences are
  keyed by them.

Not a row, and still fixed: **Sunday 09:00** — documents still waiting for signature (+ how
many expire within 2 days), to owners. Sunday is the start of the working week in Jordan; a
digest landing on a Saturday evening is one nobody reads. Dedupe key is the ISO week.

### PWA

- Installable to the home screen, with an in-app **Install app** button and explicit iOS
  Safari instructions ("tap Share → Add to Home Screen").
- Service worker, offline page with a retry button, safe-area insets for notched phones.
- **Mobile bottom nav**: the first 4 permitted sections, plus a **More** sheet holding the
  rest, notifications and install.
- Desktop: left sidebar with unread badges, impersonation banner, language toggle.

---

## 19. Realtime

PostgreSQL `LISTEN/NOTIFY` triggers (`emit_change`) fan out to browsers over **one SSE
endpoint per clinic** (`/api/c/{slug}/events`, `src/lib/realtime-server.ts` +
`src/lib/use-realtime.ts`).

Tables that emit: `conversations`, `messages`, `appointments`, `patients`, `invoices`,
`tasks`, `automation_runs`, `whatsapp_sessions`, `notifications`, `documents`,
`document_signers`, `campaigns`, `campaign_recipients`.

Dropped connections resubscribe silently and refetch. **Requires the session pooler, not the
transaction pooler.**

Related UI principle: **controls answer the click, not the server** — interactive state is
held locally, because perceived slowness here is almost always missing acknowledgement rather
than a slow query.

---

## 20. Agency admin panel (`/admin`)

| Screen | What it does |
|---|---|
| **Clinics** | Every tenant with health, last activity, subscription status |
| **New clinic** | Name (+Arabic), slug, owner name/email/password, plan, monthly price. Seeds field definitions, signer roles, recipes, knowledge and the document library copy |
| **Clinic detail** | Subscription modal (status / plan / price) and **Open workspace** (impersonation) |
| **Monitoring** | Worker up/down + uptime; jobs pending / failed / running / stale; outbox queued & failed; storage MB; per-clinic WhatsApp status, sent-today vs cap, AI replies, AI tokens, failed runs/messages/WA errors, last activity; the 10 most recent failed jobs with their errors; total AI token spend across all clinics (30 days) |
| **Announcements** | Platform-wide messages to all clinics, dismissible per user |
| **Defaults** | Everything a new clinic is seeded with: the starter document template library, the automation recipes and the AI knowledge templates. Gated per section — `documents` opens the library, `defaults` the rest |

---

## 21. Settings inventory (per clinic)

| Page | Contents |
|---|---|
| **Clinic profile** | Name + Arabic name, slug, logo, brand colour, address (+Arabic), phone, Google Maps URL, timezone, default locale |
| **Staff & access** | Add/invite members, photo, job, title, specialty, calendar colour, reminder minutes, **full vs limited access with per-capability tick boxes**, custom working hours, deactivate/reactivate, resend invitation |
| **Services** | Name (+Arabic), duration, price, colour, buffer after, bookable online, doctors who perform it |
| **Working hours** | Weekly ranges per day, multiple ranges, blocked dates |
| **Booking links** | Name, URL slug, min notice, max days ahead, slot granularity, approval mode, doctor restriction, service restriction, copy link, open page; the page's own headline / intro / after-booking note in both languages, show-prices, allow-any-doctor, required agreement text |
| **Booking questions** | What else the page asks: label (+Arabic), help text, answer type, choices, required, which link, which services, whether the answer also fills a patient field, reorder, switch off without losing past answers |
| **WhatsApp** | Connect/disconnect, QR, number, last activity, **daily message cap**, sent today, number-protection explainer |
| **Invoice settings** | Prefix, tax rate + label, footer, payment instructions, currency |
| **Patient fields** | The merge-variable list: label (+Arabic), key, type, options, required, hidden, show-in-profile, reorder; built-ins renameable but not deletable; "used in N templates" |
| **Document templates** | Create, copy from library, versions, signer setup, extra questions, attached services + auto-send, preview in either language. PDF upload and Word/PDF import were withdrawn — see decision 44 |
| **Signer roles** | Built-in six plus custom roles (key, label +Arabic, signs-in-workspace flag) |
| **Signing** | Link expiry days, require WhatsApp code, first reminder hours |
| **My signature** | Draw once, reuse; device PIN (4–8 digits) |
| **Notifications** | Per-kind preferences and reminder lead time |
| **Language** | Arabic / English toggle |

---

## 22. Files, storage & backups

### Storage (`src/lib/storage.ts`)

One API, two drivers, chosen by whether `S3_BUCKET` is set:

- **Local disk** in development: `./storage/{clinicId}/…`, with traversal guarding.
- **S3-compatible** in production (Cloudflare R2) — path-style addressing.

**Serverless filesystems are ephemeral, so production must set S3 or uploads vanish between
requests.** Everything is served through authenticated API routes; nothing is a public URL.
Deployment-level files (backups) go under `_system/` rather than being filed under a clinic.

Holds: patient files, clinic logos, staff photos, WhatsApp media, invoice PDFs, template
source PDFs, signature SVG/PNG, final signed PDFs.

### Backups (`src/lib/backup.ts`)

- Logical backup of the whole database, **daily at 03:00 UTC**, written to object storage.
- Retention `BACKUP_KEEP`, default **14**.
- **Skipped entirely unless object storage is configured** — a backup written to the failing
  container's own disk would vanish with it.
- Deliberately *not* wrapped in a job row: if the job system is what broke, the backup is
  exactly the thing that still needs to happen.
- `restoreDatabase()`, `listBackups()`, `readBackup()` exist for recovery.

---

## 23. Jobs, scheduler and the worker

### Job runner (`worker/jobs.ts`)

- `jobs` table claimed with **`FOR UPDATE SKIP LOCKED`**, so multiple worker instances never
  double-process. `dedupe_key` (unique) gives idempotency.
- Retries with backoff (`least(attempts,6) × 30s`), `max_attempts` default 5, then `failed`
  with the error recorded.
- **Two lanes**, because a job that waits on somebody else's server used to hold up every
  job behind it. The fast lane ticks every second and drains up to 20; the slow lane takes
  one at a time. Kinds are sorted by prefix, so a new sibling job joins the right lane by
  being named like one:
  - **slow** — `ai:*` (Anthropic), `einvoice:*` (ISTD), `document:*` (Chromium). Seconds each.
  - **fast** — everything else: `trigger:*`, `automation:advance`. Tens of milliseconds.
- `WORKER_SLOW_LANES` (default 1) is how many slow jobs may be in flight. One clears roughly
  14,000/day; raising it multiplies load on third parties and on the single Chromium, so it
  is a number to raise after measuring.
- Kinds: `trigger:*` (domain triggers), `automation:advance`, `ai:respond`,
  `einvoice:submit`, `document:finalize`, `document:advance`, `document:remind`,
  `document:digest`.

### Scheduler (`worker/scheduler.ts`) — every 60 seconds

| Task | Timing |
|---|---|
| Wake sleeping automation runs | when `wake_at` passes |
| `before_appointment` reminders | inside a 90-second window at the configured lead time |
| `after_last_visit` recall | ~10:00 clinic-local, once a day |
| Birthdays | ~09:00 clinic-local |
| `invoice_unpaid` | ~11:00 clinic-local |
| Expired-document sweep | continuous |
| Unsigned-document sweep | ~10:00 clinic-local |
| Weekly pending-documents digest | Sunday 09:00 clinic-local |
| Database backup | 03:00 UTC |

Every enqueue carries a `dedupe_key`, so a restart or a second worker can never double-fire.

### Worker internal HTTP API (default port 4020, `x-internal-secret` header)

`POST /sessions/{clinicId}/connect` · `POST /sessions/{clinicId}/disconnect` ·
`GET /health` (uptime + per-clinic session state) · `POST /render-pdf` ·
`POST /render-overlays` · `POST /simulate-inbound` (QA).

### Other worker loops

- **Outbound sender** — every 1.5s
- **Campaign pump** — every 2s
- **Notification delivery** — every 5s; digests every 60s
- **WhatsApp sessions** — one Baileys socket per clinic, auto-reconnect from
  `whatsapp_auth_state`
- **Status heartbeat** — rewrites `worker_status` (ai_ready, whatsapp_ready, version)

---

## 24. Internationalisation

- Two complete dictionaries: `src/lib/i18n/ar.ts` and `src/lib/i18n/en.ts` (~1,320 lines each),
  typed so a missing key is a compile error.
- Server (`src/lib/i18n/index.ts`) and client (`src/lib/i18n/client.tsx`) providers, plus
  `useI18nSafe` for components that must work both inside and outside the workspace provider.
- Locale from the user, falling back to the clinic default; `dir="rtl"` for Arabic throughout,
  with `rtl:rotate-180` on directional icons.
- Arabic UI uses **Latin numerals** (`ar-JO-u-nu-latn`).
- Patient-facing surfaces (booking, invoices, signing) pick language from the patient or the
  document, not from the staff member's cookie.
- Arabic fonts are fetched and self-hosted (`npm run fonts`).

---

## 25. Phone handling (`src/lib/phone.ts`)

E.164 normalisation is **the single source of patient identity**.

- Supports **JO (+962)**, **SA (+966)**, **AE (+971)**, and accepts any plausible foreign
  E.164 that arrives with a `+`.
- Converts **Arabic-Indic and Persian digits** (`٠-٩`, `۰-۹`) to ASCII.
- Handles `00` prefixes, a retained trunk `0` after the country code, local `07x`, bare
  `7x`, `05x`, bare `5x`, and Jordanian landlines `0[2356]…`.
- **Ambiguous `05…` resolves to Saudi (+966) unless the clinic's country is UAE** — SA and
  AE share the local mobile shape; SA is the larger Gulf market and the clinic's country
  breaks the tie.
- **Palestine (+970)**: a clinic in Palestine reads `059…` / `056…` (Jawwal, Ooredoo) as +970,
  before the Saudi rule claims every `05…`. Any other country set as the default reads its own
  trunk-zero local form (2026-11-14).
- Display grouping `+962 79 074 4070` (also +970, +966, +971, +963); helpers for WhatsApp JID
  conversion both ways.
- **The phone field** (`components/ui/phone-input.tsx`) is used wherever a patient's number is
  first typed — New patient, the booking panel's and the walk-in's new patient, a consent
  form's signer, the public booking page — as well as on the patient file. The country is a
  control of its own showing the flag and code; tapping it opens the phone's native picker,
  listing each country **by name** in the reader's language ("🇵🇸 فلسطين +970"), because
  Windows and many Android phones draw the flag as the letters "PS". It starts on the
  clinic's country (`countryFromClinic`), a number pasted with its code ("+970 59…",
  "00970…") moves it to that country, and a local number handed over from a patient search
  is sent up with its country at once rather than left for the server to guess.
- `npm run test:phone` covers the matrix; `scripts/qa-phone-ux.ts` covers the field in each form.

---

## 26. Data model reference

**Identity & tenancy** — `users`, `sessions`, `auth_tokens`, `clinics`, `clinic_members`,
`announcements`

**Patients** — `patients`, `patient_notes`, `patient_files`, `custom_field_defs` (legacy),
`patient_field_definitions`, `import_batches`

**Scheduling** — `services`, `service_sections`, `service_doctors`, `appointments`,
`booking_links`, `booking_verifications`, `booking_questions`, `waitlist_entries`

**Notes** — `patient_notes`, `patient_note_versions`, `note_categories`

**Messaging** — `conversations`, `messages`, `quick_replies`, `whatsapp_sessions`,
`whatsapp_auth_state`, `campaigns`, `campaign_recipients`

**Money** — `invoices`, `invoice_items`, `invoice_line_doctors`, `payments`, `insurers`,
`expenses`, `expense_categories`, `expense_schedules`

**Automation** — `automations`, `automation_steps`, `automation_runs`,
`automation_run_logs`, `tasks`, `recipe_templates`

**AI** — `ai_agents`, `ai_knowledge_items`, `ai_conversation_state`, `ai_usage`,
`knowledge_templates`

**Documents** — `document_templates`, `document_template_versions`,
`document_template_library`, `service_documents`, `documents`, `document_signers`,
`document_fields`, `document_field_values`, `document_events`, `signing_tokens`,
`signing_sessions`, `signer_roles`

**Platform** — `notifications`, `push_subscriptions`, `jobs`, `audit_log`, `worker_status`,
`_migrations`

Every table with `updated_at` gets a `touch_updated_at` trigger automatically.

---

## 27. Route map

### Clinic workspace — `/c/{slug}`

`/` dashboard · `/conversations` · `/calendar` · `/patients` · `/patients/{id}` ·
`/campaigns` · `/campaigns/{id}` ·
`/documents` · `/documents/{id}` · `/waitlist` · `/patients/import` · `/automations` ·
`/automations/{id}` · `/ai` · `/profile` ·
`/notifications` · `/signature` ·
`/settings` (+ `/booking`, `/documents`, `/documents/{id}`, `/einvoicing`, `/fields`,
`/hours`, `/insurers`, `/invoicing`, `/services`, `/staff`, `/tags`, `/whatsapp`)

**Finance** — one nav entry, up to five tabs, and the URLs are unchanged from when they were
three separate sections. The folders live under the route group `(finance)`, which is
parentheses-named and so contributes nothing to the path (decision 85):

`/invoices` · `/invoices?tab=payments` · `/invoices/new` · `/invoices/{id}` · `/analytics` ·
`/claims` · `/earnings` · `/expenses`

### Agency admin — `/admin`

`/` · `/clinics/new` · `/clinics/{slug}` · `/monitoring` · `/announcements` · `/defaults` ·
`/documents`

### Public / unauthenticated

`/login` · `/forgot` · `/reset/{token}` · `/invite/{token}` · `/suspended` · `/offline` ·
`/book/{bslug}` · `/inv/{token}` · `/sign/{token}` ·
`/sign-device/{slug}/{docId}/{signerId}` · `/doc-print/{id}`

### API (representative)

`/api/health` · `/api/c/{slug}/events` (SSE) · `/api/c/{slug}/…` (patients, appointments,
conversations, documents, invoices, files, staff photos, WhatsApp status, payments export) ·
`/api/public/book/{bslug}/{slots,days,start,verify,resend}` · `/api/public/sign/{token}/{code,decline,pdf,progress,request-link,submit}` ·
`/api/public/clinic-logo/{slug}` · `/api/me/{notifications,push,dismiss-announcement}`

---

## 28. Commands

```bash
npm run dev:all       # database + web + worker in one terminal (migrates & seeds on boot)
npm run db            # embedded PostgreSQL + migrations
npm run dev           # Next.js on :3000
npm run worker        # WhatsApp, automations, AI, notifications on :4020
npm run seed          # reset the demo clinic with fresh Arabic data
npm run seed:recipes  # (re)load agency automation recipes
npm run migrate       # apply pending migrations
npm run doctor        # readiness check; every line is fine, or the command that fixes it
npm run typecheck     # app + worker
npm run test:phone    # phone normalization
npm run test:rls      # tenant isolation across every clinic-scoped table
npm run test:search   # Arabic search normalisation
npm run qa            # all ten browser QA suites in order
npm run qa:clean      # tear down QA fixtures
npm run bench         # performance benchmarks
npm run fonts         # fetch and self-host Arabic fonts
npm run icons         # generate PWA icons
```

### QA suites

Real browser (Playwright) against the running app, asserting against the database:

1. foundation, auth, tenancy · 2. patients · 3. calendar · 4. public booking ·
5. WhatsApp inbox · 6. invoicing · 7. automations · 8. AI receptionist ·
9. PWA & notifications · 10. admin & demo data

Plus focused suites: `qa-access`, `qa-automation-coverage`, `qa-backup`, `qa-booking-race`,
`qa-doctor-earnings`, `qa-receipts`, `qa-expenses`, `qa-finance`, `qa-service-sections`,
`qa-brand-credit`, `qa-campaigns`, `qa-campaign-media`, `qa-db-resilience`, `qa-documents`, `qa-esign`,
`qa-esign-browser`, `qa-finance`, `qa-first-message`, `qa-import-digest`, `qa-mobile`,
`qa-mobile-width`, `qa-tablet`,
`qa-einvoicing`, `qa-payments`, `qa-pdf-idle`, `qa-photos`, `qa-waitlist-insurance`,
`qa-national-id`, `qa-insurance-desk`, and for security `qa-hardening`, `qa-mfa`,
`qa-idle-lock`, `qa-hipaa-mode`, `qa-activity-log`, `qa-integrity`, `test:rls`.

`qa-mobile-width` and `qa-tablet` walk **one shared route list** (`scripts/lib-layout.ts`)
and ask two questions of every screen: does the document scroll sideways, and does anything
sit outside the box that holds it. The second is not implied by the first — when an
ancestor clips, an element overflows it by two hundred pixels while the page width stays
perfect. Containers that scroll on purpose are skipped.

The layout rule those suites enforce: **a card takes the width it is given.** `Card` carries
`min-w-0`, headers wrap, long tokens break, and anything that genuinely cannot shrink — a
table of invoice lines — gets its own `overflow-x: auto` (decisions 92–95).

Run `qa-warm` first. A cold `next dev` compiles routes on first hit, and the resulting
timeouts look exactly like a dozen regressions.

Two things run against local doubles because both need credentials the dev environment lacks:

- **The AI receptionist** runs against `scripts/mock-anthropic.ts`, which speaks the Messages
  API. The agent's real code path — tool calls, availability lookup, booking, escalation, DB
  writes — is fully exercised; only the model is stubbed.
- **Web push** is verified against a local TLS endpoint (encryption, delivery, and pruning of
  revoked subscriptions all run for real). Headless browsers can't reach a live push service,
  so `pushManager.subscribe()` is only exercised as far as the permission grant.

---

## 29. Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | App connection, as the RLS-bound `clinicos_app` role |
| `DATABASE_SUPER_URL` | Superuser connection, migrations and seeds only |
| `PG_PORT` | Embedded PostgreSQL port (dev, default 5544) |
| `APP_URL` | Public base URL — used in WhatsApp links and invoice PDFs |
| `WORKER_URL` | Where the web app reaches the worker (default `http://localhost:4020`) |
| `INTERNAL_API_SECRET` | Shared secret between web and worker |
| `APP_ENCRYPTION_KEY` | Seals third-party credentials at rest (the JoFotara device secret) — `src/lib/crypto-secret.ts`. **Same value on web and worker.** Unset, nothing is sealed and plain values pass through; a sealed value with no key fails its filing in the worker, never the payment at the desk. `scripts/seal-secrets.ts` seals what was stored before |
| `SESSION_SECRET` | Reserved for signed-cookie use |
| `STORAGE_DIR` | Local storage root (dev) |
| `S3_BUCKET` / `S3_REGION` / `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Object storage (**required in production**) |
| `ANTHROPIC_API_KEY` | Enables the AI receptionist. **Must be set on the worker**, which is where the agent runs |
| `JOFOTARA_BASE_URL` | Overrides the ISTD host. Only for QA, which points it at `scripts/mock-jofotara.ts` — the real endpoint is the default |
| `ANTHROPIC_MODEL` | Fallback model when a clinic hasn't picked one |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web push |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | Same public key, exposed to the browser |
| `BACKUP_KEEP` | Backups retained (default 14) |
| `BACKUP_KEEP_MONTHLY` | Monthly backups retained (default 12) |
| `BACKUP_ENCRYPTION_KEY` | Seals every backup with AES-256-GCM (`*.sql.gz.enc`). **Worker, and wherever a restore runs.** Unset, backups are plain and an ops alert says so. Lose it and the backups are unreadable: keep offline copies |
| `BACKUP_ENCRYPTION_KEY_PREVIOUS` | The key before a rotation, so older archives still open |
| `BACKUP_S3_BUCKET` (and `BACKUP_S3_*`) | A separate bucket and credentials for backups, so one leaked key cannot reach both the files and the backups |
| `ADMIN_MFA` | `1` asks agency admins for the emailed code outside production too (always on in production) |
| `OPS_ALERT_EMAIL` | Where operations alerts go (stale or unencrypted backups, email unconfigured, failing jobs) |
| `SESSION_IDLE_DAYS` | Days unused before a session ends (default 7) |
| `REAUTH_WINDOW_MINUTES` | How long a re-entered password counts (default 10) |
| `SUPPORT_VISIT_HOURS` | How long a support visit lasts (default 4) |

---

## 30. Brand & attribution

- **Product**: Clinicti / كلينيكتي. **App**: `https://app.clinicti.app`. **Marketing site**:
  `clinicti.app` (the `landing/` directory, not yet deployed).
- Operated by the agency Makan Scaling, which is **not** named on any clinic- or
  patient-facing surface.
- Accent `#0b1220`, which is the same value as `--color-night` — the accent and the dark
  chrome are deliberately one colour. Brand steps 50–400 stay light and cool because they are
  backgrounds carrying brand-700 text.
- A clinic sets its **own** `brand_color` (schema default `#0f6e5c`) and logo; every
  patient-facing surface wears the clinic's colour, not Clinicti's.

### Privacy policy

`https://privacy.clinicti.app` — Arabic by default with an English toggle, written against
Jordan's **Personal Data Protection Law No. 24 of 2023**, contact `privacy@clinicti.app`.
Hosted separately (Netlify), so it stays reachable when the app is not.

Linked from every surface that collects personal data, and the two that only display it:

| Surface | Form |
|---|---|
| Public booking | Footer link **and** a consent line on the details step, under the button that submits the name and phone — not the OTP step, which does not exist when the clinic's WhatsApp is offline |
| Remote signing | Footer link |
| In-clinic signing kiosk | Address printed as **text**, not a link |
| Public invoice (screen) | Footer link |
| Login | Footer link |
| Invitation + password-reset emails | Footer link, both languages |
| Landing page | Footer link |

Deliberately **absent** from the printed surfaces — the invoice PDF and the document sheet.
A URL nobody can click is clutter on a financial record, and the signing certificate already
states in full what was recorded and why.

Note on roles: the **clinic** is the data controller for its patients' records; Clinicti is
the processor. The policy covers Clinicti's own handling, and does not replace whatever
notice a clinic owes its own patients.

### The credit

`src/components/powered-by.tsx` — the mark, the product name and a link to
`https://clinicti.app`, at 11px grey. It appears on every surface that leaves the clinic:
public booking pages, the public invoice (and therefore the invoice PDF, which is that page
printed), the document sheet, and the signing certificate. Printed surfaces also spell the
domain out, because a link annotation survives into a PDF but paper has no cursor.

**Exception**: the in-clinic signing kiosk renders the credit as plain text, not a link. The
tablet is in a patient's hands mid-signature and a browser is one tap from the rest of the
internet, so the signing chrome offers no link out. It is a link only when the signing session
is `remote` — the patient's own phone.

---

## 31. Design decisions worth knowing

Condensed from `DECISIONS.md`; each of these explains why something is the way it is.

**Infrastructure**

- Plain SQL migrations and genuine RLS/`LISTEN NOTIFY`, so the database is portable.
- Custom session auth (bcrypt + SHA-256 tokens, httpOnly cookies) rather than a hosted auth service.
- A Postgres `jobs` table instead of Redis/BullMQ — `FOR UPDATE SKIP LOCKED` plus `dedupe_key`.
- PDFs via headless Chromium, not a React PDF library: the only approach giving correct
  Arabic shaping and RTL tables without hand-managing font subsets.

**Tenancy**

- One database role with an `app.is_admin` escape hatch for the worker and auth layer, which
  legitimately span clinics; those run in an audited system context.
- Impersonation issues a separate session and is banner-flagged.

**Product**

- Path-based booking (`/book/{slug}`) maps 1:1 to a `book.domain.com` rewrite.
- Platform accent in the staff workspace, clinic branding on patient-facing surfaces.
- WhatsApp offline doesn't block online booking.
- The AI defaults to after-hours only and answers strictly from the knowledge base.
- Automation idempotency is scoped to the context, not the run.
- Critical alerts fall back to WhatsApp when push fails.

**Documents**

- The frozen snapshot, not the PDF, is what the hash covers and what a dispute is resolved against.
- `document_events` is append-only, with a cascade-aware exception so tenants remain deletable.
- Placed field coordinates are page fractions.
- Editing a template publishes a version rather than mutating one.
- An uploaded signed copy is marked as one and never dressed up as a captured signature.
- The kiosk has no hand-over gate; containment arms immediately.
- The document list loads both scopes and filters in the browser (tab switch under 400ms,
  no navigation).

**Gotchas that bit during the build**

- `jsonb` read back from `pg` must be **re-stringified** before being written again —
  node-pg encodes a JS array as a Postgres array literal, which fails as JSON.
- `Promise.all` over a single `pg` client is a no-op; node-pg serialises per connection.
- A `date` column comes back from node-pg as a JS `Date` in the *server's* zone, so
  clinic-local day comparisons must cast `::text` (this silently broke the daily cap).
- The PostgreSQL cluster must be initialised `--encoding=UTF8`; Windows `initdb` defaults to
  WIN1252, which cannot store Arabic at all.
- Baileys is pinned to 6.7.21; 7.0.0-rc pulls a native bridge that breaks Node's resolver.
- TypeScript is pinned to 5.x.

**Operational notes carried in project memory**

- Every requested change ships to production the same turn: migrate-prod, push to main, verify.
- "Target crashed" on PDF renders usually means a stale worker still owns port 4020.
- `EAUTHQUERY` / connection-refused 500s are almost always the pooler, not Postgres — check
  `pg_postmaster_start_time` before blaming the database.
- The app retries **connects**, never queries; widening the retry to queries would double writes.
- Measure performance against a scratch `dist` dir — dev mode is ~10× slower than production,
  and never build into `.next` while dev is running.
