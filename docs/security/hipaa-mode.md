# HIPAA mode

A per-clinic switch under **Settings → Security** that adds the safeguards a person would notice. Clinics that hold sensitive records, or serve patients who expect HIPAA-grade handling, should turn it on. Safeguards nobody notices apply to every clinic whether or not it is on: the append-only audit log, record versions, the file bin, encrypted backups, clinic isolation, sessions ending when access ends, and no-store exports.

HIPAA mode does **not** make a clinic HIPAA compliant, and Clinicti does not sign Business Associate Agreements. The Security page says so in those words.

## What it changes

| Area | With HIPAA mode on |
|---|---|
| Signing in | Every sign-in to the clinic (password, Google or Apple) needs a 6-digit code emailed to the person. A device they choose to trust skips it for 30 days. |
| Unattended screens | Screens lock after 5, 10, 15 (default), 30 or 60 minutes without use. A personal PIN, the password or an emailed code opens them, with what was typed still on screen. Five wrong tries sign the person out. After 12 hours unused, they are signed out. |
| Lock-screen notifications | Push and staff WhatsApp alerts say only "New notification". No patient name, no message text, no picture. |
| WhatsApp to patients | Messages leave out the service or treatment, the tooth, the medicines and the diagnosis. The time, place and amounts stay. |
| Copies in the browser | Patient files, scans, voice notes and PDFs are sent `no-store`. |
| Patient links | The visit link stops working 30 days after the visit. A settled invoice or receipt link stops working 90 days after it was last paid. |
| Passwords | At least 12 characters, from the next time each is set. |
| Dictation and AI | Browser dictation is hidden. The AI receptionist is switched off and cannot be switched on. |
| Owner alerts | A full patient export, a Clinicti support visit, an account locked by wrong passwords, and one person opening more than 100 patients' files within an hour. |

## Turning it on

Only an owner can, or someone the owner gives `settings.security`.

1. Clinicti first emails the owner a code. Entering it proves that email reaches this clinic before everyone depends on it. In production, HIPAA mode cannot be turned on without working email.
2. From then on, each person enters an emailed code at their next sign-in to the clinic.
3. Choose the lock-screen minutes. Screens nobody touches, such as an imaging station or a wall calendar, lock too. Pick a longer time, or keep such screens on an account at a clinic without HIPAA mode.

Before turning it on, ask each member to set a personal PIN (their profile), so unlocking is quick.

## Turning it off

An owner turns it off by entering their password again. The change is audited and the other owners are told.

If the clinic cannot receive email at all, Clinicti support can turn it off from the admin area. A reason is required, and the change is audited.

## What it does not do

- It does not encrypt WhatsApp beyond WhatsApp's own encryption. Names and appointment times still go to patients on WhatsApp.
- It does not stop a member with access from reading records. It records each read, and alerts on unusual volume.
- It does not remove data from backups or exports already downloaded.
- It does not bring BAAs with Clinicti's vendors (see [subprocessors.md](subprocessors.md)).
