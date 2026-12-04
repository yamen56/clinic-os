# Incident response

What Clinicti does when patient information may have been exposed, altered or lost, or when the service fails. It follows HIPAA §164.308(a)(6) (security incident procedures) and the breach-notice duties of Jordan's PDPL.

> **The PDPL deadlines below must be confirmed by Jordanian counsel.** The law's implementing instructions set the exact periods and the form of notice. Until counsel has confirmed them, act as if notice to the regulator is due **within 72 hours** of learning of a breach, and to affected people **without undue delay**.

## What counts

- **Security incident:** an attempted or successful unauthorised access, use, disclosure, change or destruction of information, or interference with the system. Examples:
  - a lost or stolen device that was signed in;
  - a leaked credential or key;
  - a staff member reading records they have no reason to;
  - an alert for many patients opened;
  - a vendor reporting a breach;
  - malware;
  - a misdirected WhatsApp message carrying patient detail.
- **Breach:** an incident where personal data was, or may have been, exposed to someone not entitled to it, or lost.

## Roles

- **Incident lead:** the owner of Clinicti, until they name someone else in writing. They decide severity, notice and closure.
- **The clinic:** for a clinic's own patients, the clinic is the controller and Clinicti the processor. Clinicti tells the clinic. The clinic, advised by Clinicti, tells its patients.

## Steps

1. **Report.** Anyone who suspects an incident tells the incident lead at once: Clinicti staff, a clinic, a patient or a vendor. Write down the time it was noticed.
2. **Contain.** Stop it getting worse:
   - end the sessions involved (disable the member, or reset the password, which ends every session);
   - revoke and rotate any leaked key (see [encryption-and-keys.md](encryption-and-keys.md));
   - turn off the affected feature;
   - disconnect a WhatsApp number;
   - block an address.
3. **Preserve evidence.** Do not delete anything:
   - the audit log is append-only and keeps IP and browser;
   - export the relevant Activity log rows;
   - keep Railway and worker logs, and snapshot anything that will rotate out.
4. **Assess.** Answer each of these:
   - What data, which clinics, how many patients?
   - Was it actually seen or taken, or only exposed?
   - Was it encrypted?
   - Is it still happening?
5. **Notify** (for a breach):
   - **The clinic(s)** concerned: within 24 hours of confirming the breach. Say what happened, what data, what Clinicti has done, and what the clinic should do.
   - **The regulator:** the Personal Data Protection Unit under the PDPL, within the deadline counsel confirms. Until then, within 72 hours.
   - **Affected people:** without undue delay where the breach is likely to harm them. Normally the clinic sends this, with Clinicti's help.
   - **Vendors** where they are involved.
6. **Recover:**
   - restore from backup if data was altered or lost (see [backup-and-recovery.md](backup-and-recovery.md));
   - restore deleted files from the 30-day bin;
   - confirm the fix in production.
7. **Learn.** Within two weeks, write what happened, why, and what changed. Update [risk-assessment.md](risk-assessment.md).

## Records

Keep a record of every incident, breach or not, for at least six years. Store it outside the product, in the incident folder kept by the incident lead. Record:

- when it happened, was noticed and was contained;
- what was affected;
- the decisions and their reasons;
- who was told and when;
- the follow-up actions.

## Past incidents

- **2026-10-21, Railway platform breach.** Railway disclosed that an attacker had reached the systems that store customer environment variables and may have decrypted some. Railway said Clinicti's workspace matched the attacker's search pattern, but could not say whether its values were read. Every key and credential was rotated on 2026-10-28; changing the database password cost about 6.5 minutes of downtime. No sign was found that clinic data was accessed: GitHub and the database showed nothing unexpected.
