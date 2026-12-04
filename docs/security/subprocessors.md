# Subprocessors

Every outside service that stores or handles clinic data on Clinicti's behalf: what it sees, where, and the agreement in place. Under the PDPL, Clinicti processes data for the clinic and these services process it for Clinicti. HIPAA would call each of them a business associate. None has signed a BAA, which is why Clinicti never claims HIPAA compliance (see [README.md](README.md)).

Review this list whenever a service is added, removed or starts receiving different data. Clinics should be told of a new subprocessor before it receives their data.

| Service | Used for | What it receives | Where | Agreement |
|---|---|---|---|---|
| **Railway** | Hosting the web app, the worker and the Postgres database | Everything: the database, and the services' memory and logs | Railway regions; the database service is "Postgres-EU" (confirm the region in the Railway dashboard) | Railway's terms and DPA: **to accept**. BAA only at $1,000/mo, not taken. |
| **Cloudflare R2** | Patient files, x-rays, scans, documents, voice notes, PDFs; the backups | Files as uploaded; backups sealed with our key | Cloudflare (jurisdiction per the bucket setting) | Cloudflare's DPA: **to accept**. BAA on Enterprise only, not taken. |
| **Resend** | Email: invites, password resets, sign-in codes, alerts to staff | Staff email addresses; the code or link. Sign-in code emails carry only the code. Alert emails name the clinic, not patients. | United States | Resend's DPA: **to accept**. No BAA offered. |
| **WhatsApp (Meta)**, through the clinic's own linked number | Reminders, confirmations, invoices, prescriptions and files sent to patients; the clinic's inbox | Patient phone numbers, names, appointment times, message text and attachments. In HIPAA mode no service, treatment, tooth, medicines or diagnosis. | Meta | The clinic's own WhatsApp account and Meta's terms. No BAA offered. The clinic chooses to connect it. |
| **Browser push services** (Google, Apple, Mozilla) | Notifications to staff phones and computers | Encrypted push payloads. In HIPAA mode a generic title only, no patient name or text. | Vendor's | Standard Web Push; payloads encrypted to the device |
| **Google** and **Apple** sign-in | Optional sign-in | The staff member's email and name, and that they signed in | Vendor's | Their sign-in terms. The clinic's staff choose to link them. |
| **Anthropic** | The AI receptionist, only if a clinic switches it on (off by default; cannot be switched on in HIPAA mode) | Incoming WhatsApp messages and the clinic's booking information while it answers | United States | Anthropic's commercial terms. No BAA in place. |
| **Browser dictation** (Google or Apple, through the browser) | Speaking a note instead of typing | The audio of what is dictated | Vendor's | None: run by the browser maker. Hidden in HIPAA mode. |
| **Jordan Income and Sales Tax Department (JoFotara)** | E-invoicing, for clinics that turn it on | Invoice details required by law | Jordan | Legal obligation of the clinic |

## Data minimisation by service

- **Email** carries no patient information: codes, links and counts only.
- **Push** in HIPAA mode carries "New notification" and nothing else; the content is read inside the app.
- **WhatsApp** in HIPAA mode carries what a patient needs to keep the appointment and pay: no clinical detail.
- **Backups** are encrypted before Cloudflare stores them, so R2 holds ciphertext it cannot read.
- **Logs** mask phone numbers.

## Transfers outside Jordan

The hosting and the email service are outside Jordan, so clinic data is transferred out of the country. The PDPL restricts transfers of sensitive data, which includes health data. Before relying on these transfers, a clinic should:

- have counsel confirm the lawful basis (for example, adequate safeguards in the providers' agreements, or patient consent in the clinic's notices);
- name the transfer in its privacy notice.

Clinicti's privacy notice at privacy.clinicti.app must list these services.
