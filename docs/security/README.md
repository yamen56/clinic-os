# Clinicti security

These documents describe how Clinicti protects patient information: the safeguards built into the product, and the policies Clinicti follows. Clinic owners, their advisers and anyone reviewing Clinicti for a clinic can read them. They also bind the people who build and run Clinicti.

Last reviewed: 2026-12-05. Review them at least once a year, and whenever a subprocessor, the hosting or the HIPAA mode changes.

## What we say, and what we never say

Clinicti is **built to HIPAA security standards**. The safeguards follow the HIPAA Security Rule (45 CFR Part 164, Subpart C): access control, audit controls, integrity, authentication, transmission security, and the administrative safeguards around them.

Clinicti is **not "HIPAA compliant"**, **not "HIPAA certified"**, and does not sign Business Associate Agreements (BAAs). Never write any of those, in the product, on the website, in sales messages or in a contract. The reasons:

- HIPAA is a United States law. It binds US healthcare providers and the vendors that hold their data. Clinicti's clinics are in Jordan and the region.
- No one certifies HIPAA compliance. A vendor claiming "certified" is misleading its buyer.
- Compliance for a US clinic would need a BAA with every vendor that touches patient data. Our hosting (Railway) signs one only on a $1,000-a-month commitment, our storage (Cloudflare R2) only on Enterprise plans, and our email (Resend) and WhatsApp do not sign one at all. See [subprocessors.md](subprocessors.md).

The law that does bind Clinicti and its clinics is **Jordan's Personal Data Protection Law (Law No. 24 of 2023, "PDPL")**. Most of these safeguards serve it directly. Where the PDPL needs something HIPAA does not, such as breach notice to the regulator, it is covered in [incident-response.md](incident-response.md).

Approved wording for the website and sales:

> Clinicti is built to HIPAA security standards: two-step sign-in, automatic screen lock, an audit trail of who opened each patient's file, encrypted backups, and patient detail kept off phones and WhatsApp. Turn on HIPAA mode in Settings → Security.

## The documents

| Document | What it covers |
|---|---|
| [risk-assessment.md](risk-assessment.md) | The risks we found, what we did about each, and what remains |
| [access-control.md](access-control.md) | Who can see what, sign-in, sessions, lock screen, staff leaving |
| [audit-and-monitoring.md](audit-and-monitoring.md) | The audit log, the Activity log, owner alerts, operations alerts |
| [incident-response.md](incident-response.md) | What to do when something goes wrong, including PDPL breach notice |
| [backup-and-recovery.md](backup-and-recovery.md) | Backups, restores, monthly verification, recovery targets |
| [encryption-and-keys.md](encryption-and-keys.md) | What is encrypted, with which keys, and how keys are kept and rotated |
| [subprocessors.md](subprocessors.md) | Every outside service that touches clinic data, and what it sees |
| [data-retention.md](data-retention.md) | How long each kind of data is kept, and how it is removed |
| [workforce-and-support-access.md](workforce-and-support-access.md) | Clinicti staff: their access, support visits, training, leaving |
| [hipaa-mode.md](hipaa-mode.md) | What HIPAA mode changes for a clinic that switches it on |

## Where it lives in the code

- Sign-in and sessions: `src/lib/auth.ts`, `src/lib/sign-in.ts`, `src/lib/mfa.ts`, `src/lib/auth-throttle.ts`
- The audit log: `src/lib/audit.ts`, migration `0131_audit_hardening.sql`; the Activity log: `src/lib/activity-log.ts`
- HIPAA mode: migration `0132_hipaa_mode.sql`, `src/app/c/[slug]/settings/security/`
- Lock screen: migration `0133_idle_lock.sql`, `src/components/idle-lock.tsx`
- Record integrity and the file bin: migration `0134_integrity.sql`, `worker/file-bin.ts`
- Backups: `src/lib/backup.ts`, `scripts/restore.ts`; secrets at rest: `src/lib/crypto-secret.ts`
- Clinic data isolation: Postgres row-level security on every clinic table, tested by `npm run test:rls`
