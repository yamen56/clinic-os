# Encryption and keys

What Clinicti encrypts, how, and how the keys are kept. This follows HIPAA §164.312(a)(2)(iv) (encryption at rest) and §164.312(e) (transmission security).

## In transit

- **Browsers and phones to Clinicti:**
  - HTTPS only, with HSTS for two years including subdomains (`max-age=63072000; includeSubDomains`).
  - A Content-Security-Policy limits where pages load code from.
- **The services to the database:** TLS. The certificate is not yet verified. Planned: move to Railway's private network, or set `PGSSL_CA`.
- **The services to object storage (R2), email (Resend), push services and WhatsApp:** TLS.
- **Web to worker:** over Railway's network, authenticated with `INTERNAL_API_SECRET`.

## At rest

| What | How | Key |
|---|---|---|
| Database disk | The hosting provider's volume encryption | Railway's |
| Files in object storage | Cloudflare R2 encrypts every object at rest | Cloudflare's |
| Backups | AES-256-GCM before upload (`*.sql.gz.enc`) | `BACKUP_ENCRYPTION_KEY` |
| WhatsApp login keys (`whatsapp_auth_state`) | AES-256-GCM, `enc:v1:` prefix | `APP_ENCRYPTION_KEY` |
| Third-party credentials (JoFotara device secret, later Hakeem) | AES-256-GCM, `enc:v1:` prefix | `APP_ENCRYPTION_KEY` |
| Passwords and personal PINs | bcrypt (one-way) | none |
| Session tokens, trusted-device tokens, invite and reset tokens | SHA-256 (one-way); only the hash is stored | none |
| Emailed sign-in codes, booking codes | HMAC (one-way) | `INTERNAL_API_SECRET` |
| Patient links (visit, invoice print keys) | HMAC signatures | `INTERNAL_API_SECRET` |

Patient records in the database are not encrypted field by field. They are protected by:

- the volume encryption;
- row-level security;
- the access controls in [access-control.md](access-control.md);
- the encrypted backups.

## The keys

| Key | Where | What depends on it |
|---|---|---|
| `APP_ENCRYPTION_KEY` | Web **and** worker (the same value) | Opening WhatsApp sessions and third-party credentials. **Lose it and every clinic must re-link WhatsApp and re-enter its JoFotara secret.** |
| `BACKUP_ENCRYPTION_KEY` | Worker, and the machine that restores | Every encrypted backup. **Lose it and the backups are unreadable.** |
| `BACKUP_ENCRYPTION_KEY_PREVIOUS` | Worker, during a rotation | Archives sealed before the rotation |
| `INTERNAL_API_SECRET` | Web and worker | Web-to-worker calls, emailed codes, patient link signatures. Changing it signs every patient out of open links and voids codes in flight. |
| `DATABASE_URL`, `DATABASE_SUPER_URL`, `S3_*`, `RESEND_API_KEY`, `VAPID_*`, `ANTHROPIC_API_KEY` | As listed in FEATURES.md §29 | Their own service |

Rules:

1. **Generation.** At least 32 random bytes: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
2. **Where keys live.** In the Railway service variables and `.env.production.local` on the owner's machine. Never in the repository, which is public. Never in chat, email or tickets.
3. **Offline copies.** Keep two copies of `APP_ENCRYPTION_KEY` and `BACKUP_ENCRYPTION_KEY`, in separate places (for example, a password manager and a sealed paper copy), apart from the backups.
4. **Access.** Only the owner of Clinicti and named engineers. Every vendor account that can read them (Railway, GitHub, Cloudflare) has two-factor sign-in.
5. **Rotation.**
   - **`BACKUP_ENCRYPTION_KEY`:** set the new key, move the old one to `_PREVIOUS`, deploy the worker. New archives use the new key and old ones still open. Remove `_PREVIOUS` once every archive sealed with it has aged out (12 months for monthly archives).
   - **`APP_ENCRYPTION_KEY`:** has no previous-key slot yet. Rotating it means opening every sealed value with the old key and resealing with the new one, in a maintenance window, then deploying web and worker together.
   - **Others:** rotate at once if exposed, and after any incident at a provider that holds them. Rotate the database password in a quiet hour; it caused 6.5 minutes of downtime on 2026-10-28.
6. **After setting `APP_ENCRYPTION_KEY`** for the first time, seal what was stored before: `npx tsx scripts/seal-secrets.ts --prod` (try `--dry-run` first). WhatsApp keys are sealed by the worker on their own, 30 seconds after each clinic connects.
