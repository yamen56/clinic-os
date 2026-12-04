# Data retention

How long Clinicti keeps each kind of data, and how it is removed. The clinic, as controller, decides how long its patients' records are kept, within the law. Medical records in Jordan are usually kept for years; the clinic should confirm its own period with counsel. Clinicti keeps a clinic's data for as long as the clinic uses Clinicti, and removes it as below.

| Data | Kept | Then |
|---|---|---|
| Patient records (demographics, notes, visit records, charts, prescriptions, letters, documents, invoices) | While the clinic keeps them | Removed with the patient or the clinic |
| Note and visit-record versions | As long as the note or record | Cannot be removed on their own (append-only, 0134); they leave with the note, the record or the clinic |
| Patient files and scans | While the clinic keeps them | A deleted file waits **30 days** in the bin with its bytes, restorable by an owner. Then the worker deletes the bytes, then the row, and logs it. |
| Audit log | For the life of the clinic, including after a member or patient is removed | Removed only when the whole clinic is purged |
| Sign-in rows not tied to a clinic | Indefinitely | The user link is emptied when the account is deleted |
| Sessions | Up to 30 days, or 7 days unused (12 hours in HIPAA mode) | Swept by the worker |
| Trusted devices | 30 days | Removed at expiry and on password reset |
| Emailed sign-in codes | 10 minutes | Overwritten or cleared |
| Failed sign-in counters | 1 day | Pruned |
| Export renders (PDF jobs) | Up to 1 hour | Deleted after download or on the next export |
| Notifications | While unread or recent | Cleared as read or superseded |
| A clinic that is deleted | **60 days**, restorable by Clinicti support | Then purged: the database rows, then every file in storage, logged as `admin.clinic.purge.auto` |
| Backups | 14 daily and 12 monthly archives | Older archives are deleted on each backup run. A deleted patient or clinic remains inside older backups until they age out (up to 12 months). |

## Patients' requests

Under the PDPL a patient may ask to see, correct or erase their data. The clinic answers such requests.

- **To see:** the patient file's Export gives everything on one patient, as a file.
- **To correct:** edit the record. Notes and visit records keep what they said before, as a medical record must.
- **To erase:** where the law allows erasing a medical record, the clinic deletes the patient. Their data stays in backups until those age out, and in the audit log (by id, without the deleted record).

## Exports

Exports leave Clinicti's controls once downloaded. Each one is in the audit log, with who, what and how many rows. Whole-clinic exports ask for the password again. In HIPAA mode the owners are alerted.
