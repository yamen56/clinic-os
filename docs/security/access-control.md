# Access control

How Clinicti decides who can see and change patient information. This follows the HIPAA Security Rule's access control (§164.312(a)), person authentication (§164.312(d)) and workforce access (§164.308(a)(3)–(4)).

## Accounts

- Every person has their own account. Accounts are never shared. A clinic adds staff by inviting them by email, and the invite link expires.
- Passwords are stored only as bcrypt hashes. The minimum is 8 characters, and 12 for anyone working at a clinic in HIPAA mode, enforced the next time the password is set.
- Google and Apple sign-in can be linked to an account. In HIPAA mode they still need the emailed code.
- A reset link is sent only to the account's email address, is single-use and expires. Resetting a password ends the account's other sessions and forgets its trusted devices.

## Signing in

- **Throttling.** 10 tries per address and 15 per account in 15 minutes. The answer is always "email or password is incorrect", so the form never says whether an account exists.
- **Failed sign-ins** are logged against the account with the address and browser, never with the email that was typed.
- **Two-step sign-in (HIPAA mode).** Each new device needs a 6-digit code sent by email.
  - The code is stored only as a keyed hash.
  - It dies after 10 minutes or after 5 wrong tries.
  - A new one can be sent after 60 seconds, up to 10 an hour per person.
  - "Trust this device" skips the step on that browser for 30 days.
- **Clinicti staff accounts** (the admin area) need the emailed code in production whatever the clinic's setting.

## Sessions

- A session is a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie, `Secure` in production. Only its hash is stored.
- A session lasts up to 30 days and ends after 7 days unused.
- In HIPAA mode:
  - The screen locks after the clinic's chosen 5, 10, 15, 30 or 60 minutes without use (default 15). It opens again with the personal PIN, the password or an emailed code.
  - The server, not the browser, decides: past the minutes plus 2 minutes' grace, pages send the person to the unlock screen and the API answers 423.
  - Five wrong unlock tries end the session.
  - After 12 hours without use the person is signed out.
- Asking again for the password (re-authentication, valid for 10 minutes) is required before:
  - exporting every patient;
  - exporting the Activity log;
  - turning HIPAA mode off.

## What each person can do

- Access is per clinic. A person can work at several clinics, with different access at each.
- Within a clinic, access is a set of **capabilities**, such as `patients`, `invoices`, `patients.export` and `settings.audit` (the full list is in `src/lib/permissions.ts`).
  - Owners and members on full access hold all of them.
  - Everyone else holds what is ticked for them. The editor starts from their job's defaults, or from a starting point for the work they do: doctor, receptionist, assistant or nurse, accountant, practice manager.
  - The defaults follow one rule: the desk runs the day, the owner sets the terms. No starting point except the practice manager's lets someone change prices or insurer terms, unlink WhatsApp, change the booking page, or cancel an invoice. Nothing written in a doctor's name is in any non-clinical starting point.
  - The editor shows only switches that do something in that clinic: none for a module the clinic does not have, and Earnings only for doctors.
- Capabilities that reveal many patients at once are in no job's defaults. An owner must tick them:
  - `patients.export`;
  - `settings.audit` (the Activity log, which also lists Clinicti support visits);
  - `settings.security`.
- **Who may give access.** The staff screen (`settings.staff`) can be given to someone who is not the owner. That person:
  - gives only capabilities they hold themselves, and never full access;
  - cannot change the access of, switch off or remove anyone who holds something they do not.

  The server enforces this on every save and invitation (`fitGrant` and `withinReach` in `src/lib/permissions.ts`), so a hand-crafted request is refused like the screen. `npx tsx scripts/qa-staff-reach.ts` tests both. Only the owner sets pay.
- Every page and every API route checks its capability on the server. Hiding a button is never the control.
- Underneath, Postgres row-level security keeps each clinic's rows to that clinic, whatever the application code does. `npm run test:rls` checks every clinic table.

## When someone leaves

- Disabling or removing a member ends their sessions at once, unless they still work at another clinic.
- An open live-update stream closes within 5 minutes and must re-check access to reopen.
- Their name stays on what they wrote: records, notes and the audit log keep their history.
- Deleting a user account forgets the user on version history and audit rows (the link becomes empty) without changing what was recorded.

## Patients' own links

Patients reach their visit, invoice, receipt, prescription and signing pages through unguessable links with no account. They are rate-limited. In HIPAA mode:

- the visit link expires 30 days after the visit;
- a settled invoice or receipt link expires 90 days after it was last paid.

## Emergency access

- If email fails in a HIPAA-mode clinic, Clinicti support can turn HIPAA mode off for that clinic from the admin area. A reason is required, the change is audited, and the owners are told.
- Owners can always reset a member's access.
