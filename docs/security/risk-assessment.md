# Risk assessment

A risk analysis in the sense of the HIPAA Security Rule (§164.308(a)(1)(ii)(A)) and the PDPL's duty to protect personal data: what could expose, alter or lose patient information, how likely and how bad, and what Clinicti does about it.

First done 2026-12-04, from a review of the whole codebase and the hosting. Review it yearly, and after any incident, new subprocessor or major feature.

Likelihood and impact are Low, Medium or High. "Residual" is what is left after the controls.

## What we protect

- **Patient records:** demographics and phone numbers; notes, visit records, vital signs and medical history; dental and face charts; prescriptions and medical letters; files, x-rays and scans; signed documents; invoices and payments; WhatsApp conversations.
- **Credentials:** staff passwords, session tokens, personal PINs, emailed codes, WhatsApp login keys, third-party credentials such as the JoFotara device secret.
- **Backups**, which hold all of the above.

## Risks and controls

| # | Risk | Before | Controls now | Residual |
|---|---|---|---|---|
| 1 | Stolen or guessed staff password | High | bcrypt hashes. Sign-in throttled per address and per account. In HIPAA mode, an emailed code on each new device, with trusted devices for 30 days. 12-character passwords in HIPAA mode. The owner is alerted when an account is locked out. | Medium, without HIPAA mode. Low, with it. |
| 2 | Unattended screen at the desk | High | In HIPAA mode the screen locks after 5–60 minutes without use and opens with a PIN, the password or an emailed code. Five wrong tries end the session. After 12 hours unused the person is signed out. | Low, with HIPAA mode. |
| 3 | A member who leaves keeps access | Medium | Disabling or removing a member ends their sessions at once unless they still work at another clinic. Event streams re-check access every 5 minutes. | Low |
| 4 | One clinic sees another's data | High | Postgres row-level security on every clinic table, tested for every table by `npm run test:rls`. A support visit is held to the visited clinic by the same policies. | Low |
| 5 | Insider reads records they have no reason to | Medium | Per-capability access. Every file opened is in the audit log. The owner's Activity log shows who opened whose file. In HIPAA mode the owner is alerted when someone opens more than 100 patients' files in an hour. | Medium: detected, not prevented. |
| 6 | Audit trail altered to hide something | Medium | The audit log is append-only in the database: the trigger refuses updates and deletes from the app itself. Each row carries the IP and browser. | Low |
| 7 | A clinical record changed after the fact | Medium | Notes and visit records keep every version. The version history is append-only (0134); only the author may fold edits into their open version, within the same 10-minute sitting. | Low |
| 8 | A file deleted by mistake or on purpose | Medium | Deleted patient files wait 30 days in a bin with their bytes. An owner restores them from the Activity log. The delete, the restore and the final purge are all logged. | Low |
| 9 | Patient detail on lock screens and in WhatsApp | High | In HIPAA mode, push and staff WhatsApp alerts carry no name or text. Messages to patients leave out the service, treatment, tooth, medicines and diagnosis. | Medium: WhatsApp still carries names and times (see 15). |
| 10 | Copies left in browsers and shared links | Medium | Exports and PDFs are sent `no-store`; in HIPAA mode so are files, scans and voice notes. Unsaved typing is tied to its user and cleared at sign-out. In HIPAA mode the visit link expires 30 days after the visit, and a settled invoice link after 90 days. | Low |
| 11 | Backups stolen from storage | High | Backups are encrypted with AES-256-GCM under `BACKUP_ENCRYPTION_KEY` before upload. Ops alerts fire when a backup is plain, stale or unverified for 35 days. | Low, once the key is set. Until then, High. |
| 12 | WhatsApp session keys stolen from the database | High | Sealed with `APP_ENCRYPTION_KEY` (AES-256-GCM). | Low, once the key is set. |
| 13 | Loss of the database | Medium | Daily encrypted backups (14 daily, 12 monthly) in object storage, plus a restore tool with `--verify` and monthly verification. | Low: up to 24 hours of data could be lost. |
| 14 | Clinicti staff misuse support access | Medium | Support visits need a reason and are time-limited and audited. In HIPAA mode the owner is alerted at once. Admin accounts need an emailed code in production. | Low |
| 15 | Subprocessors without agreements (no BAAs) | Medium | Data minimised per vendor (see subprocessors.md); DPAs to be accepted; the AI receptionist is blocked in HIPAA mode. | Medium: accepted, and the reason Clinicti never claims HIPAA compliance. |
| 16 | Browser dictation sends audio to Google or Apple | Medium | Hidden in HIPAA mode. | Low with HIPAA mode. |
| 17 | Email delivery fails and nobody can sign in | Medium | HIPAA mode can only be switched on after the owner receives a code. An ops alert fires when email is unconfigured. Clinicti support can switch HIPAA mode off, audited and with a reason. | Low |
| 18 | Database traffic intercepted | Low | TLS to the database. The certificate is not yet verified (`rejectUnauthorized: false`), because the managed proxy's chain is not pinned. | Low. To do: move to Railway's private network, or verify with `PGSSL_CA`. |
| 19 | Vendor account takeover (Railway, Cloudflare, GitHub, Resend) | High | Two-factor sign-in on every vendor account. Keys rotated after the 2026-10-21 Railway incident. | Medium, until 2FA is confirmed on every account. |
| 20 | Phone numbers in logs | Low | Worker logs mask phone numbers (`maskPhone`). | Low |
| 21 | A member given the staff screen grants themselves more (found 2026-12-05) | High | Someone who is not the owner gives only what they hold, never full access, and cannot change, switch off or remove anyone who holds more. Enforced on the server for every save and invitation, and tested by `scripts/qa-staff-reach.ts`. Pay stays the owner's alone. | Low |

## Open actions

These sit with the owner of Clinicti and are tracked until done:

1. Set `APP_ENCRYPTION_KEY` (web and worker) and `BACKUP_ENCRYPTION_KEY` (worker) in production. Keep offline copies. Run `npx tsx scripts/seal-secrets.ts --prod`.
2. Put backups in a separate R2 bucket with its own keys (`BACKUP_S3_BUCKET`).
3. Turn on two-factor sign-in for Railway, Cloudflare, GitHub, Google, Resend and the Apple developer account.
4. Accept the data processing agreements of Railway, Cloudflare and Resend.
5. Run `npm run backup:verify` every month.
6. Move the database connection to Railway's private network, then close the public proxy or verify its certificate.
