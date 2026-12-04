# Backup and recovery

How Clinicti keeps a recoverable copy of clinic data and proves it can be restored. This follows HIPAA §164.308(a)(7) (contingency plan) and §164.310(d)(2)(iv) (data backup and storage).

## Targets

| | Target |
|---|---|
| Recovery point (most data that can be lost) | 24 hours: one backup a day |
| Recovery time (back in service after losing the database) | 4 hours |
| Deleted patient file | Recoverable for 30 days from the bin, at once, by an owner |

## What is backed up

- **The database.** The worker takes a logical backup of every table once a day. The backup runs whenever the newest archive is more than about a day old, so a missed hour catches up on the next tick rather than skipping a day.
- **Encryption.** With `BACKUP_ENCRYPTION_KEY` set, each archive is compressed, then sealed with AES-256-GCM. The format is `COSBK1`, a key id, a random IV and the authentication tag, and the file is named `*.sql.gz.enc`. Without the key, a plain archive is still written (a backup is never skipped), and an operations alert says so.
- **Retention.** 14 daily archives and 12 monthly ones (`BACKUP_KEEP`, `BACKUP_KEEP_MONTHLY`).
- **Location.** Object storage (Cloudflare R2), apart from the database host. A backup is never written to the container's own disk.
- **Files.** Patient files, x-rays and documents live in R2. R2 stores them redundantly. A file deleted in the app stays in R2 for 30 days in the bin.
- **WhatsApp login keys** are in the database, sealed with `APP_ENCRYPTION_KEY`, so they are in the backups and stay sealed there.

## Checking that it works

- **Every month:** run `npm run backup:verify`. It downloads the newest archive, checks its tag (a changed byte fails), restores it into a scratch database, and compares the tables.
  - A pass is recorded (`_system/backup-checks/verified-*.json`).
  - An operations alert fires when no pass has been recorded for 35 days.
- **On every backup:** the operations alerts watch for an old newest backup, a failed engine, a plain archive, and backups sharing a bucket or credentials with the clinic files.
- `npm run qa:backup` tests encryption round trips, tampering, wrong keys and old archives.

## Restoring

1. **Decide:**
   - Choose the archive: `npm run backup:list` lists them.
   - Restore into a new database, never over the live one, unless the live one is gone.
2. **Run the restore** with `scripts/restore.ts`. It needs `BACKUP_ENCRYPTION_KEY` (or `BACKUP_ENCRYPTION_KEY_PREVIOUS` for archives sealed before a rotation). It checks the tag before decompressing anything.
3. **Point the services** at the restored database (`DATABASE_URL`, `DATABASE_SUPER_URL`) and deploy with `npm run deploy`.
4. **Check:**
   - `/api/health`;
   - signing in;
   - a patient file, with its files;
   - the Activity log for the restored period.
5. **Tell the clinics** what period was lost, if any, so they can re-enter it.

## Keys

Without `BACKUP_ENCRYPTION_KEY`, the encrypted backups are unreadable: the key is the backup. Keep it as described in [encryption-and-keys.md](encryption-and-keys.md), in at least two offline places, separate from the backups themselves.
