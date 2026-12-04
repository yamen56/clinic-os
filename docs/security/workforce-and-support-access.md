# Workforce and support access

The people who build, run and support Clinicti: what they can reach, and the rules they follow. This follows HIPAA §164.308(a)(3) (workforce security), (a)(4) (information access management) and (a)(5) (security awareness and training).

## Who has access to what

| Access | Who | Controls |
|---|---|---|
| Production hosting (Railway), storage (Cloudflare), the code (GitHub), email (Resend) | The owner of Clinicti, and engineers the owner names in writing | Personal accounts with two-factor sign-in. No shared logins. |
| Production secrets (`.env.production.local`) | The owner of Clinicti | Kept on the owner's machine, never committed (the repository is public), never sent in chat or email |
| Direct production database queries | The owner of Clinicti | Not run by tools or assistants. Schema changes go only through reviewed migrations (`npm run migrate:prod`, dry run first). |
| The admin area (`/admin`) | Clinicti staff with an admin account | Per-permission admin access, and an emailed code at every sign-in in production |
| A clinic's workspace | Clinicti support, only through a support visit | See below |

## Support visits

Clinicti support never opens a clinic's data by typing an address. Since migration 0067:

1. The agent chooses **Open workspace** on the clinic's admin page and writes the reason.
2. They get a session bound to that one clinic, which ends after 4 hours. The database's row-level security holds it to that clinic.
3. Everything done during the visit is in the clinic's audit log, marked as support and naming the agent.
4. The clinic's owners see every visit under **Settings → Activity log**, on its Support filter: the reason, the agent, the patient files opened and each action. (A separate Support visits tab was removed on 2026-12-05; its old address opens this filter.) In HIPAA mode they are alerted when the visit starts.

Rules for agents:

- Open a workspace only for the clinic's own request or to fix a fault affecting it. Write the real reason.
- Open only what the task needs. Do not browse patient files.
- Close the visit when done.
- Never copy patient data out of Clinicti: no screenshots of patient information in tickets or chats. Describe the problem without it.

## Joining and leaving

- **Joining:** the owner creates the person's accounts with the least access their work needs, and the person reads these documents.
- **Leaving:** on the last day, the owner:
  - removes the person's admin access and their access to Railway, Cloudflare, GitHub, Resend and any shared mailbox;
  - rotates any secret the person could read (see [encryption-and-keys.md](encryption-and-keys.md));
  - writes down the date.

## Training

Everyone with access, before starting and once a year:

- reads these documents;
- learns how to spot and report phishing and lost devices;
- knows how to report an incident at once (see [incident-response.md](incident-response.md));
- uses a password manager and two-factor sign-in.

## Devices

Any computer used for Clinicti work:

- has full-disk encryption and a screen lock;
- runs a supported, updated operating system;
- has no shared user account.

Production secrets are kept only on the owner's machine.

## Sanctions

Breaking these rules, such as browsing patient data without a reason or sharing credentials, ends the person's access. The person may also face action under their contract and the law.
