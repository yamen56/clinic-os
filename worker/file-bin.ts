import { withSystem } from "./db";
import { deleteFiles } from "../src/lib/storage";

/** How long a deleted patient file can be put back (0134). */
export const FILE_BIN_DAYS = 30;
let lastPurge = 0;

/**
 * Empties the bin of patient files deleted more than 30 days ago (0134): the
 * bytes from storage first, then the row, with a line in the audit log for
 * each, so the Activity log says when a file stopped being recoverable.
 *
 * Bytes before row: if storage refuses, the row stays and the next hour tries
 * again, rather than leaving bytes nothing points at. Hourly by its own clock,
 * at most 200 files a run.
 */
export async function purgeFileBin(opts: { force?: boolean } = {}): Promise<number> {
  if (!opts.force && Date.now() - lastPurge < 60 * 60_000) return 0;
  lastPurge = Date.now();
  const due = await withSystem(
    async (c) =>
      (
        await c.query<{ file_id: string; clinic_id: string; patient_id: string; file_name: string; paths: string[] }>(
          `select file_id, clinic_id, patient_id, file_name, paths
             from patient_files_bin
            where deleted_at < now() - make_interval(days => $1)
            order by deleted_at
            limit 200`,
          [FILE_BIN_DAYS]
        )
      ).rows
  );
  let purged = 0;
  for (const f of due) {
    try {
      if (f.paths.length) await deleteFiles(f.paths);
    } catch (e) {
      console.error(`[file-bin] storage refused ${f.file_id}:`, (e as Error).message);
      continue;
    }
    await withSystem(async (c) => {
      const gone = await c.query(`delete from patient_files_bin where file_id = $1`, [f.file_id]);
      if (!gone.rowCount) return;
      await c.query(
        `insert into audit_log (clinic_id, action, entity, entity_id, patient_id, detail)
         values ($1, 'patient.file.purge', 'patient_file', $2, $3, $4)`,
        [f.clinic_id, f.file_id, f.patient_id, JSON.stringify({ name: f.file_name, days: FILE_BIN_DAYS })]
      );
      purged++;
    });
  }
  if (purged) console.log(`[file-bin] removed ${purged} deleted file(s) for good`);
  return purged;
}
