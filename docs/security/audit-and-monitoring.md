# Audit and monitoring

How Clinicti records activity on patient information and who is told when something looks wrong. This follows HIPAA §164.312(b) (audit controls) and §164.308(a)(1)(ii)(D) (information system activity review).

## The audit log

Every change to clinic data, and every opening of a patient's record or file, writes a row to `audit_log`. Each row holds:

- when, to the microsecond;
- who did it, and the Clinicti agent when it happened during a support visit;
- the action, such as `patient.file.view`, `invoice.void` or `auth.login.failed`;
- the patient it concerns;
- the IP address and browser.

What is recorded:

| Kind | Examples |
|---|---|
| Sign-in | Sign-in, sign-out, wrong password, lockout, emailed code sent / entered / wrong, device trusted, password reset, lock and unlock, PIN changed |
| Opening | A patient file, a file or x-ray, a scan, a voice note, a prescription, a letter, an invoice PDF, a WhatsApp conversation |
| Changes | Appointments, notes, visit records, charts, files, documents, prescriptions, letters, imports |
| Money | Invoices, payments, refunds, expenses, doctor payouts, supplier bills, insurance claims |
| Leaving the clinic | Every export, and every invoice, receipt, prescription, letter or file sent on WhatsApp |
| Team and settings | Members added, changed or removed; HIPAA mode on or off; the lock-screen minutes; the AI receptionist; automations |
| Support | A Clinicti support visit opening and closing, and everything done during it |

Repeated reads are folded: opening the same file again within the hour is one row, not forty.

**The log cannot be edited.** A database trigger (migration 0131) refuses any update or delete from the application, including from the system role. The only exceptions:

- emptying the user link when an account is deleted;
- deleting a clinic's rows when the whole clinic is purged.

## The Activity log (for owners)

**Settings → Activity log** shows the audit log in plain words. It is behind the `settings.audit` capability, which every owner holds.

- Filter it by person, by kind, by patient and by dates. A patient's *Recent activity* card links to their whole trail, so "who opened my file?" has a direct answer.
- Export it to Excel, CSV or PDF. The export asks for the password again, and is itself a row in the log.
- Rows from a support visit read "Clinicti support" and name the agent.
- A deleted patient file can be restored from its row for 30 days.

## Alerts to the clinic's owners (HIPAA mode)

These are urgent notifications, which cannot be muted. Each says what happened and links to the clinic's Security page.

| Event | When |
|---|---|
| Full patient export | Someone other than the owner exports every patient |
| Support visit | Clinicti support opens the workspace, with the reason given |
| Lockout | A member's account is locked by wrong passwords (once per lockout) |
| Many patients opened | One person opens more than 100 patients' files within an hour (checked every 10 minutes, once a day per person) |

## Alerts to Clinicti (operations)

The worker checks the system every few minutes and emails `OPS_ALERT_EMAIL` when something needs a person:

- a backup that is stale, failed, unencrypted, or not test-restored in 35 days;
- backups in the same bucket or under the same credentials as the clinic files;
- email not configured, or the encryption key missing;
- jobs failing or stuck, or the outbound queue failing;
- WhatsApp disconnected for long;
- the web service unhealthy.

## Review

- **Owners:** read the Activity log at least monthly, and whenever an alert arrives. Look at sign-ins from unfamiliar addresses and devices, files opened by people with no reason to, and exports.
- **Clinicti:** read operations alerts the day they arrive. Every quarter, read the support-visit log across clinics to confirm every visit had a reason that matches what was done.
