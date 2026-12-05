/**
 * RLS tenant-isolation proof.
 * Creates two clinics with a row in every clinic-scoped table (as superuser),
 * then connects as the app role and asserts each clinic context can never see
 * or write the other clinic's rows.
 */
import { Client, Pool, type PoolClient } from "pg";

const PG_PORT = Number(process.env.PG_PORT || 5544);
const SUPER_URL = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/clinicos`;
const APP_URL = `postgres://clinicos_app:clinicos_app@127.0.0.1:${PG_PORT}/clinicos`;

let pass = 0;
let fail = 0;
function ok(cond: boolean, label: string) {
  if (cond) pass++;
  else {
    fail++;
    console.error("FAIL:", label);
  }
}

type Fixture = {
  clinic: string;
  user: string;
  member: string;
  patient: string;
  service: string;
  appointment: string;
  conversation: string;
  invoice: string;
  automation: string;
  step: string;
  run: string;
};

async function buildFixture(su: Client, tag: string, seq: number): Promise<Fixture> {
  const q = async (sql: string, params: unknown[] = []) => (await su.query(sql, params)).rows[0];
  const clinic = (
    await q(`insert into clinics (name, slug) values ($1, $2) returning id`, [
      `RLS Test ${tag}`,
      `rls-test-${tag}`,
    ])
  ).id;
  const user = (
    await q(
      `insert into users (email, password_hash, full_name) values ($1, 'x', $2) returning id`,
      [`rls-${tag}@test.local`, `RLS ${tag}`]
    )
  ).id;
  const member = (
    await q(
      `insert into clinic_members (clinic_id, user_id, role, is_owner, permissions) values ($1, $2, 'other', true, '{"level":"full"}') returning id`,
      [clinic, user]
    )
  ).id;
  const patient = (
    await q(
      `insert into patients (clinic_id, full_name, phone_e164) values ($1, $2, $3) returning id`,
      [clinic, `Patient ${tag}`, `+96279000000${seq}`]
    )
  ).id;
  await q(`insert into custom_field_defs (clinic_id, key, label) values ($1, 'k', 'K') returning id`, [clinic]);
  // The two categories every clinic is seeded with, then a note under one and
  // the version row that note's history always has.
  await q(`select seed_note_categories($1)`, [clinic]);
  const noteCategory = (
    await q(`select id from note_categories where clinic_id = $1 and key = 'clinical'`, [clinic])
  ).id;
  const note = (
    await q(
      `insert into patient_notes (clinic_id, patient_id, category_id, body) values ($1, $2, $3, 'note') returning id`,
      [clinic, patient, noteCategory]
    )
  ).id;
  await q(
    `insert into patient_note_versions (clinic_id, note_id, body, category_id) values ($1, $2, 'note', $3) returning id`,
    [clinic, note, noteCategory]
  );
  await q(
    `insert into patient_files (clinic_id, patient_id, file_name, mime_type, storage_path) values ($1, $2, 'f.png', 'image/png', 'x') returning id`,
    [clinic, patient]
  );
  /*
    A section, and a service filed under it. Both tables need a row of their
    own here or the isolation assertion below is vacuous — "clinic A sees no
    clinic B rows" passes trivially when the table is empty, which is how
    `service_sections` went untested from 0047 until now.
  */
  const section = (
    await q(`insert into service_sections (clinic_id, name) values ($1, 'Dentistry') returning id`, [clinic])
  ).id;
  const service = (
    await q(`insert into services (clinic_id, name, section_id) values ($1, 'Cleaning', $2) returning id`, [
      clinic,
      section,
    ])
  ).id;
  await q(`insert into service_doctors (service_id, member_id, clinic_id) values ($1, $2, $3) returning service_id`, [service, member, clinic]);
  const appointment = (
    await q(
      `insert into appointments (clinic_id, patient_id, doctor_member_id, service_id, starts_at, ends_at)
       values ($1, $2, $3, $4, now(), now() + interval '30 min') returning id`,
      [clinic, patient, member, service]
    )
  ).id;
  const bookingLink = (
    await q(`insert into booking_links (clinic_id, slug) values ($1, $2) returning id`, [clinic, `rls-bl-${tag}`])
  ).id;
  await q(
    `insert into booking_questions (clinic_id, booking_link_id, label, field_type) values ($1, $2, 'Why are you coming in?', 'text') returning id`,
    [clinic, bookingLink]
  );
  /*
    Three tables that arrived after this fixture was written — insurers and the
    waitlist in 0024, import batches in 0025. The loop below discovers every
    clinic-scoped table from the catalogue, so they were being asserted on
    already; what was missing was a row to assert *about*, which turned the
    "sees its own rows" half of the proof into a failure nobody could act on and
    left the positive path for those three unproven.
  */
  await q(`insert into insurers (clinic_id, name) values ($1, $2) returning id`, [
    clinic,
    `Insurer ${tag}`,
  ]);
  await q(
    `insert into waitlist_entries (clinic_id, patient_id) values ($1, $2) returning id`,
    [clinic, patient]
  );
  await q(`insert into import_batches (clinic_id, filename) values ($1, $2) returning id`, [
    clinic,
    `rls-${tag}.csv`,
  ]);
  await q(
    `insert into booking_verifications (clinic_id, phone_e164, code, expires_at)
     values ($1, $2, '123456', now() + interval '10 minutes') returning id`,
    [clinic, `+96279000000${seq}`]
  );
  const conversation = (
    await q(
      `insert into conversations (clinic_id, patient_id, phone_e164) values ($1, $2, $3) returning id`,
      [clinic, patient, `+96279000000${seq}`]
    )
  ).id;
  await q(
    `insert into messages (clinic_id, conversation_id, direction, body) values ($1, $2, 'in', 'hi') returning id`,
    [clinic, conversation]
  );
  await q(`insert into quick_replies (clinic_id, title, body) values ($1, 't', 'b') returning id`, [clinic]);
  await q(`insert into clinic_tags (clinic_id, name) values ($1, $2) returning id`, [clinic, `rls-tag-${tag}`]);
  await q(`insert into whatsapp_sessions (clinic_id) values ($1) returning clinic_id`, [clinic]);
  await q(`insert into whatsapp_auth_state (clinic_id, key, value) values ($1, 'creds', '{}') returning clinic_id`, [clinic]);
  await q(
    `insert into wa_session_leases (clinic_id, owner_id) values ($1, $2) returning clinic_id`,
    [clinic, `rls-worker-${tag}`]
  );
  const invoice = (
    await q(
      `insert into invoices (clinic_id, patient_id, seq, number) values ($1, $2, 1, $3) returning id`,
      [clinic, patient, `RLS-${tag}-1`]
    )
  ).id;
  /*
    What the clinic spends. All three need a row of their own or the isolation
    assertion is vacuous — "clinic A sees no clinic B rows" passes trivially
    against an empty table, which is how invoice_line_doctors and
    service_sections went untested until somebody looked.
  */
  const expenseCategory = (
    await q(
      `insert into expense_categories (clinic_id, name) values ($1, 'Rent') returning id`,
      [clinic]
    )
  ).id;
  const expenseSchedule = (
    await q(
      `insert into expense_schedules (clinic_id, category_id, amount, day_of_month)
       values ($1, $2, 400, 1) returning id`,
      [clinic, expenseCategory]
    )
  ).id;
  await q(
    `insert into expenses (clinic_id, category_id, schedule_id, amount, spent_on)
     values ($1, $2, $3, 400, current_date) returning id`,
    [clinic, expenseCategory, expenseSchedule]
  );

  const invoiceItem = (
    await q(`insert into invoice_items (clinic_id, invoice_id, description) values ($1, $2, 'item') returning id`, [clinic, invoice])
  ).id;
  // Who earned the line, and at what rate — the doctor's share of this clinic's
  // money, which is exactly the kind of row that must never cross a tenant.
  await q(
    `insert into invoice_line_doctors (invoice_item_id, clinic_id, doctor_member_id, commission_percent)
     values ($1, $2, $3, 40) returning invoice_item_id`,
    [invoiceItem, clinic, member]
  );
  await q(
    `insert into invoice_einvoice_events (clinic_id, invoice_id, kind) values ($1, $2, 'queued') returning id`,
    [clinic, invoice]
  );
  await q(
    `insert into payments (clinic_id, invoice_id, patient_id, amount, method) values ($1, $2, $3, 10, 'cash') returning id`,
    [clinic, invoice, patient]
  );
  const automation = (
    await q(
      `insert into automations (clinic_id, name, trigger_type) values ($1, 'a', 'appointment_created') returning id`,
      [clinic]
    )
  ).id;
  const step = (
    await q(
      `insert into automation_steps (clinic_id, automation_id, step_type) values ($1, $2, 'stop') returning id`,
      [clinic, automation]
    )
  ).id;
  const run = (
    await q(
      `insert into automation_runs (clinic_id, automation_id, patient_id) values ($1, $2, $3) returning id`,
      [clinic, automation, patient]
    )
  ).id;
  await q(`insert into automation_run_logs (clinic_id, run_id, step_id, status) values ($1, $2, $3, 'ok') returning id`, [clinic, run, step]);
  // The trigger's edge into the step (migration 0079).
  await q(
    `insert into automation_edges (clinic_id, automation_id, from_step_id, handle, to_step_id) values ($1, $2, null, 'next', $3) returning id`,
    [clinic, automation, step]
  );
  /*
    An override, because the table is sparse by design: a clinic that has never
    reworded a built-in message has no row here at all, and the sweep below
    demands at least one per clinic. `clinic_staff_alerts` needs no fixture —
    the trigger on `clinics` has already given this one its four.
  */
  await q(
    `insert into clinic_system_messages (clinic_id, key, body_ar) values ($1, 'booking_confirmed', 'x') returning id`,
    [clinic]
  );
  /*
    Both sparse for the same reason as the row above: a clinic that does not file
    with JoFotara has no registration and no submission history, so neither table
    has a row until somebody opts in. The sweep below insists every clinic-scoped
    table can be read, so the fixture has to opt in.
  */
  await q(
    `insert into clinic_einvoice_settings (clinic_id, tax_number) values ($1, '12345678') returning clinic_id`,
    [clinic]
  );
  await q(`insert into tasks (clinic_id, title) values ($1, 'task') returning id`, [clinic]);
  await q(`insert into ai_agents (clinic_id) values ($1) returning clinic_id`, [clinic]);
  await q(`insert into ai_knowledge_items (clinic_id, title) values ($1, 'k') returning id`, [clinic]);
  await q(`insert into ai_conversation_state (conversation_id, clinic_id) values ($1, $2) returning conversation_id`, [conversation, clinic]);
  await q(`insert into ai_usage (clinic_id, day) values ($1, current_date) returning id`, [clinic]);
  await q(`insert into jobs (clinic_id, kind) values ($1, 'noop') returning id`, [clinic]);
  const campaign = (
    await q(
      `insert into campaigns (clinic_id, name, body) values ($1, 'c', 'hi') returning id`,
      [clinic]
    )
  ).id;
  await q(
    `insert into campaign_recipients (clinic_id, campaign_id, patient_id, phone_e164)
     values ($1, $2, $3, $4) returning id`,
    [clinic, campaign, patient, `+96279100000${seq}`]
  );
  await q(
    `insert into auth_tokens (user_id, clinic_id, purpose, token_hash, expires_at)
     values ($1, $2, 'invite', $3, now() + interval '1 day') returning id`,
    [user, clinic, `rls-token-${tag}`]
  );
  await q(`insert into audit_log (clinic_id, user_id, action) values ($1, $2, 'rls.test') returning id`, [clinic, user]);
  await q(`insert into notifications (clinic_id, user_id, kind, title) values ($1, $2, 'test', 'T') returning id`, [clinic, user]);
  await q(
    `insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 day') returning id`,
    [`rls-hash-${tag}`, user]
  );
  await q(
    `insert into push_subscriptions (user_id, endpoint, keys) values ($1, $2, '{}') returning id`,
    [user, `https://push.test/${tag}`]
  );
  // 0132: one person's trusted browsers are nobody else's business.
  await q(
    `insert into trusted_devices (user_id, token_hash, expires_at) values ($1, $2, now() + interval '30 days') returning id`,
    [user, `rls-device-${tag}`]
  );

  /*
    Document signing.

    A row in every one of these matters: the isolation half of this proof passes
    trivially on an empty table, so without fixtures the eleven signing tables
    would look isolated while actually being untested.
  */
  await q(`select seed_esign_defaults($1)`, [clinic]);
  const template = (
    await q(
      `insert into document_templates (clinic_id, name, body, body_ar, created_by)
       values ($1, 'RLS consent', '<p>{{patient.full_name}}</p>', '<p>{{patient.full_name}}</p>', $2)
       returning id`,
      [clinic, user]
    )
  ).id;
  await q(
    `insert into document_template_versions (clinic_id, template_id, version, name, body)
     values ($1, $2, 1, 'RLS consent', '<p>x</p>') returning id`,
    [clinic, template]
  );
  await q(
    `insert into service_documents (clinic_id, service_id, template_id) values ($1, $2, $3)
     returning service_id`,
    [clinic, service, template]
  );
  const document = (
    await q(
      `insert into documents (clinic_id, patient_id, template_id, title, language, content_snapshot, content_hash)
       values ($1, $2, $3, 'RLS consent', 'ar', '<article>x</article>', 'deadbeef') returning id`,
      [clinic, patient, template]
    )
  ).id;
  const signer = (
    await q(
      `insert into document_signers (clinic_id, document_id, role_key, display_name, phone_e164)
       values ($1, $2, 'patient', $3, $4) returning id`,
      [clinic, document, `Patient ${tag}`, `+96279000000${seq}`]
    )
  ).id;
  await q(
    `insert into document_fields (clinic_id, document_id, page_number, x, y, width, height, field_type)
     values ($1, $2, 1, 0.1, 0.1, 0.2, 0.05, 'signature') returning id`,
    [clinic, document]
  );
  await q(
    `insert into document_field_values (clinic_id, document_id, field_key, label, value)
     values ($1, $2, 'patient.full_name', 'Full name', $3) returning id`,
    [clinic, document, `Patient ${tag}`]
  );
  await q(
    `insert into document_events (clinic_id, document_id, signer_id, event_type, actor_kind)
     values ($1, $2, $3, 'created', 'staff') returning id`,
    [clinic, document, signer]
  );
  await q(
    `insert into signing_tokens (clinic_id, document_id, signer_id, token_hash, expires_at)
     values ($1, $2, $3, $4, now() + interval '7 days') returning id`,
    [clinic, document, signer, `rls-sign-${tag}`]
  );
  await q(
    `insert into signing_sessions (signer_id, clinic_id, document_id, last_step)
     values ($1, $2, $3, 1) returning signer_id`,
    [signer, clinic, document]
  );

  // Prescriptions (migration 0060): the record, the clinic's medicine list, a template.
  await q(
    `insert into prescriptions (clinic_id, patient_id, doctor_member_id, doctor_name, author_id, number, items)
     values ($1, $2, $3, 'Dr RLS', $4, $5, '[{"name":"Amoxicillin"}]') returning id`,
    [clinic, patient, member, user, seq]
  );
  // A doctor's days off (0124).
  await q(
    `insert into doctor_time_off (clinic_id, member_id, starts_on, ends_on, created_by)
     values ($1, $2, current_date, current_date + 1, $3) returning id`,
    [clinic, member, user]
  );
  // A rota day (HR, 0136).
  await q(
    `insert into rota_days (clinic_id, member_id, on_date, kind, ranges, created_by)
     values ($1, $2, current_date, 'work', '[["09:00","14:00"]]', $3) returning id`,
    [clinic, member, user]
  );
  // Attendance (HR, 0137): a network, a punch, a fix on it, a locked month.
  await q(`insert into clinic_networks (clinic_id, ip, label) values ($1, '203.0.113.' || floor(random() * 250)::int, 'Reception') returning id`, [clinic]);
  const punch = await q(
    `insert into attendance_punches (clinic_id, member_id, kind, way, confidence, reasons, created_by)
     values ($1, $2, 'in', 'phone', 'likely', '{in_fence}', $3) returning id`,
    [clinic, member, user]
  );
  await q(
    `insert into attendance_fixes (clinic_id, member_id, kind, punch_id, reason, asked_by)
     values ($1, $2, 'accept', $3, 'test', $4) returning id`,
    [clinic, member, punch.id, user]
  );
  await q(
    `insert into attendance_months (clinic_id, month, locked_by) values ($1, date_trunc('month', current_date - 40)::date, $2) returning clinic_id as id`,
    [clinic, user]
  );
  // The reception (HR, 0138): a paired screen, and a photo with that punch.
  await q(
    `insert into attendance_screens (clinic_id, name, secret, token_hash)
     values ($1, 'Reception', 'test-secret', md5(random()::text)) returning id`,
    [clinic]
  );
  await q(
    `insert into attendance_photos (punch_id, clinic_id, storage_path) values ($1, $2, 'test/attendance.jpg') returning punch_id as id`,
    [punch.id, clinic]
  );
  // A repeating series (0126) and a family (0127).
  await q(
    `insert into appointment_series (clinic_id, patient_id, every, unit, planned, created_by)
     values ($1, $2, 4, 'week', 6, $3) returning id`,
    [clinic, patient, user]
  );
  await q(
    `insert into patient_families (clinic_id, contact_patient_id, created_by)
     values ($1, $2, $3) returning id`,
    [clinic, patient, user]
  );
  // Medical letters (0123): a sick leave.
  await q(
    `insert into medical_letters (clinic_id, patient_id, kind, number, doctor_member_id, doctor_name, author_id,
                                  leave_from, leave_days)
     values ($1, $2, 'sick_leave', $5, $3, 'Dr RLS', $4, current_date, 2) returning id`,
    [clinic, patient, member, user, seq]
  );
  // A deleted file waiting in the bin (0134).
  await q(
    `insert into patient_files_bin (file_id, clinic_id, patient_id, file_name, row, deleted_by)
     values (gen_random_uuid(), $1, $2, 'xray.png', '{}'::jsonb, $3) returning file_id as id`,
    [clinic, patient, user]
  );
  await q(
    `insert into medications (clinic_id, name, use_count) values ($1, $2, 1) returning id`,
    [clinic, `Amoxicillin ${tag}`]
  );
  await q(
    `insert into prescription_templates (clinic_id, name, items) values ($1, $2, '[]') returning id`,
    [clinic, `Template ${tag}`]
  );

  // The dental chart (migration 0068): an entry and its history, a clinic
  // treatment and favourite, and a "Take x-ray" request.
  const mark = (
    await q(
      `insert into chart_marks (clinic_id, patient_id, site, treatment_key, label, label_ar, look, kind, status, recorded_by)
       values ($1, $2, '16', 'caries', 'Caries', 'تسوس', 'caries', 'finding', 'existing', $3) returning id`,
      [clinic, patient, user]
    )
  ).id;
  await q(`insert into chart_mark_events (clinic_id, mark_id, action, by_user) values ($1, $2, 'created', $3) returning id`, [clinic, mark, user]);
  await q(`insert into chart_treatments (clinic_id, category, name, scope, look) values ($1, 'restorative', $2, 'tooth', 'dot') returning id`, [clinic, `Treatment ${tag}`]);
  await q(`insert into chart_treatment_favorites (clinic_id, treatment_key) values ($1, 'rct') returning id`, [clinic]);
  await q(`insert into imaging_requests (clinic_id, patient_id, teeth) values ($1, $2, '{36}') returning id`, [clinic, patient]);

  // The treatment record (migration 0108): a visit's record, a version of it,
  // and a treatment that no chart draws.
  const vrec = (
    await q(`insert into visit_records (clinic_id, patient_id, diagnosis, recorded_by) values ($1, $2, 'Tonsillitis', $3) returning id`, [clinic, patient, user])
  ).id;
  await q(`insert into visit_record_versions (clinic_id, record_id, diagnosis, author_id) values ($1, $2, 'Tonsillitis', $3) returning id`, [clinic, vrec, user]);
  await q(
    `insert into chart_marks (clinic_id, patient_id, chart, site, treatment_key, label, label_ar, look, kind, status, recorded_by)
     values ($1, $2, 'general', 'body', 'general_other', 'Dressing', 'غيار', 'general', 'procedure', 'done', $3) returning id`,
    [clinic, patient, user]
  );

  // Treatment (migration 0073): a case, a root canal under it with a step
  // done, and the root canal booked into a visit.
  const tcase = (
    await q(`insert into treatment_cases (clinic_id, patient_id, complaint, created_by) values ($1, $2, 'Pain', $3) returning id`, [clinic, patient, user])
  ).id;
  const rct = (
    await q(
      `insert into chart_marks (clinic_id, patient_id, site, treatment_key, label, label_ar, look, kind, status, recorded_by, case_id)
       values ($1, $2, '36', 'rct', 'Root canal treatment', 'علاج عصب', 'rct', 'procedure', 'planned', $3, $4) returning id`,
      [clinic, patient, user, tcase]
    )
  ).id;
  await q(`insert into chart_mark_steps (clinic_id, mark_id, patient_id, step, recorded_by) values ($1, $2, $3, 'access', $4) returning id`, [clinic, rct, patient, user]);
  await q(`insert into appointment_items (clinic_id, appointment_id, mark_id, patient_id) values ($1, $2, $3, $4) returning id`, [clinic, appointment, rct, patient]);
  // Billing from the chart (migration 0074): the root canal on an invoice line.
  await q(`insert into invoice_item_marks (invoice_item_id, mark_id, clinic_id) values ($1, $2, $3) returning mark_id`, [invoiceItem, rct, clinic]);
  // Rooms (migration 0078): a room, and the service it hosts.
  const room = (await q(`insert into clinic_rooms (clinic_id, name) values ($1, 'Room 1') returning id`, [clinic])).id;
  await q(`insert into clinic_room_services (room_id, service_id, clinic_id) values ($1, $2, $3) returning room_id`, [room, service, clinic]);
  // Dental labs (migration 0082): a lab, its price for a crown, and work sent to it.
  const lab = (await q(`insert into dental_labs (clinic_id, name) values ($1, 'QA Lab') returning id`, [clinic])).id;
  await q(`insert into dental_lab_prices (clinic_id, lab_id, chart_key, cost) values ($1, $2, 'crown', 40) returning id`, [clinic, lab]);
  await q(`insert into lab_cases (clinic_id, patient_id, mark_id, lab_id, cost, sent_on) values ($1, $2, $3, $4, 40, current_date) returning id`, [clinic, patient, rct, lab]);
  // The face chart's products, stock and packages (migration 0085): a company
  // and its product, a delivery and what it put on hand, a toxin that used
  // some, and a package sold with one session done from it.
  const company = (await q(`insert into aesthetic_companies (clinic_id, name) values ($1, 'QA Pharma') returning id`, [clinic])).id;
  const product = (
    await q(`insert into aesthetic_products (clinic_id, company_id, name, treatments, unit, pack_size) values ($1, $2, 'Toxin 100u', '{aes_toxin}', 'u', 100) returning id`, [
      clinic,
      company,
    ])
  ).id;
  const batch = (
    await q(`insert into stock_batches (clinic_id, product_id, received_on, qty, unit_cost) values ($1, $2, current_date, 100, 1.1) returning id`, [clinic, product])
  ).id;
  await q(`insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost) values ($1, $2, $3, 'receive', 100, 1.1) returning id`, [clinic, product, batch]);
  // Stock for every clinic (migration 0135): what one of a service uses.
  await q(`insert into service_supplies (clinic_id, service_id, product_id, qty) values ($1, $2, $3, 2) returning id`, [clinic, service, product]);
  const faceMark = (
    await q(
      `insert into chart_marks (clinic_id, patient_id, chart, site, treatment_key, label, label_ar, look, kind, status, recorded_by, areas, quantity)
       values ($1, $2, 'aesthetic', 'face', 'aes_toxin', 'Botulinum toxin', 'بوتوكس', 'toxin', 'procedure', 'done', $3, '[{"zone":"forehead","units":10}]', 1) returning id`,
      [clinic, patient, user]
    )
  ).id;
  await q(`insert into chart_mark_products (clinic_id, mark_id, product_id, qty, cost) values ($1, $2, $3, 10, 11) returning id`, [clinic, faceMark, product]);
  const plan = (await q(`insert into package_plans (clinic_id, name, price) values ($1, 'Laser × 6', 150) returning id`, [clinic])).id;
  await q(`insert into package_plan_items (clinic_id, plan_id, treatment_key, sessions) values ($1, $2, 'aes_laser_hair', 6) returning id`, [clinic, plan]);
  const saleMark = (
    await q(
      `insert into chart_marks (clinic_id, patient_id, chart, site, treatment_key, label, label_ar, look, kind, status, recorded_by, fee)
       values ($1, $2, 'aesthetic', 'face', 'aes_package', 'Laser × 6', 'Laser × 6', 'package', 'procedure', 'done', $3, 150) returning id`,
      [clinic, patient, user]
    )
  ).id;
  const pkg = (
    await q(`insert into patient_packages (clinic_id, patient_id, plan_id, name, price, sale_mark_id) values ($1, $2, $3, 'Laser × 6', 150, $4) returning id`, [
      clinic,
      patient,
      plan,
      saleMark,
    ])
  ).id;
  await q(`insert into patient_package_items (clinic_id, patient_package_id, treatment_key, sessions, value) values ($1, $2, 'aes_laser_hair', 6, 150) returning id`, [clinic, pkg]);
  // Staff pay (migration 0086): a visit an on-call doctor is owed for.
  await q(`insert into on_call_visits (appointment_id, clinic_id, doctor_member_id, visit_at, fee) values ($1, $2, $3, now(), 25) returning appointment_id`, [
    appointment,
    clinic,
    member,
  ]);

  // Imaging devices (migration 0069): a registered machine and an image it
  // sent for nobody in particular. patient_numbers fills itself — the patient
  // above was given file number 1 by its trigger.
  const device = (
    await q(
      `insert into clinic_devices (clinic_id, name, kind, key_hash, key_hint) values ($1, $2, 'opg', $3, 'abcd') returning id`,
      [clinic, `OPG ${tag}`, `rls-${tag}-${seq}-${Date.now()}`]
    )
  ).id;
  await q(
    `insert into imaging_inbox (clinic_id, device_id, file_name, mime_type, storage_path) values ($1, $2, 'x.png', 'image/png', 'rls/x.png') returning id`,
    [clinic, device]
  );

  // Support visits (migration 0067): the agency inside the clinic.
  await q(
    `insert into support_visits (clinic_id, admin_user_id, admin_name, admin_email, reason, expires_at)
     values ($1, $2, 'RLS Admin', 'rls-admin@test.local', 'RLS fixture', now() + interval '1 hour') returning id`,
    [clinic, user]
  );

  // A doctor paid for a month (0091), and a device's name for a patient learned (0087).
  await q(
    `insert into doctor_payouts (clinic_id, doctor_member_id, period, amount, paid_on, created_by)
     values ($1, $2, date_trunc('month', now())::date, 100, current_date, $3) returning id`,
    [clinic, member, user]
  );
  await q(`insert into imaging_patient_links (clinic_id, patient_id, key, label) values ($1, $2, $3, 'RLS link') returning id`, [clinic, patient, `rls-${tag}`]);

  // Team chat (0093): the member joined the clinic's room on joining; one message in it.
  const teamRoom = (await q(`select id from team_threads where clinic_id = $1 and kind = 'clinic'`, [clinic])).id;
  const teamMsg = (await q(`insert into team_messages (clinic_id, thread_id, sender_id, body) values ($1, $2, $3, 'RLS fixture') returning id`, [clinic, teamRoom, user])).id;
  // And a reaction to it (0095).
  await q(`insert into team_reactions (message_id, thread_id, clinic_id, user_id, emoji) values ($1, $2, $3, $4, '👍') returning message_id`, [teamMsg, teamRoom, clinic, user]);

  // The clinic's own face treatment and a kind of it (0094).
  await q(
    `insert into aesthetic_treatments (clinic_id, key, name, family, priced_by, fits) values ($1, $2, 'RLS treatment', 'skin', 'session', '{forehead}') returning id`,
    [clinic, `aes_c_rls${tag}`]
  );
  await q(`insert into aesthetic_treatment_variants (clinic_id, treatment_key, name) values ($1, $2, 'RLS kind') returning id`, [clinic, `aes_c_rls${tag}`]);
  // A colour of its own for a treatment (0098).
  await q(`insert into aesthetic_treatment_looks (clinic_id, treatment_key, color) values ($1, 'aes_toxin', '#2563eb') returning treatment_key`, [clinic]);

  return { clinic, user, member, patient, service, appointment, conversation, invoice, automation, step, run };
}

async function withCtx<T>(
  pool: Pool,
  ctx: { userId?: string; clinicId?: string; role?: string; isAdmin?: boolean },
  fn: (c: PoolClient) => Promise<T>
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(
      `select set_config('app.user_id', $1, true), set_config('app.clinic_id', $2, true),
              set_config('app.role', $3, true), set_config('app.is_admin', $4, true)`,
      [ctx.userId ?? "", ctx.clinicId ?? "", ctx.role ?? "", ctx.isAdmin ? "true" : "false"]
    );
    const r = await fn(c);
    await c.query("rollback");
    return r;
  } finally {
    c.release();
  }
}

async function main() {
  const su = new Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean leftovers from previous runs
  await su.query(`delete from clinics where slug like 'rls-test-%'`);
  await su.query(`delete from users where email like 'rls-%@test.local'`);

  const A = await buildFixture(su, "a", 1);
  const B = await buildFixture(su, "b", 2);

  const clinicTables = (
    await su.query(`
      select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'clinic_id'
        and table_name not in ('_migrations')
      order by table_name`)
  ).rows.map((r) => r.table_name as string);
  console.log(`[rls] testing ${clinicTables.length} clinic-scoped tables`);

  /*
    Tables a clinic context is not supposed to read at all. auth_tokens is
    looked up for a signed-out visitor holding an invite link, so there is no
    clinic context to scope by and its policy is system-only. The isolation
    assertion below still applies — only "sees its own rows" is waived.
  */
  const systemOnly = new Set(["auth_tokens"]);

  const app = new Pool({ connectionString: APP_URL, max: 2 });

  for (const t of clinicTables) {
    // A's context must see zero B rows and at least one A row
    const seesB = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
      const r = await c.query(`select count(*)::int as n from ${t} where clinic_id = $1`, [B.clinic]);
      return r.rows[0].n as number;
    });
    ok(seesB === 0, `${t}: clinic A must not see clinic B rows (saw ${seesB})`);

    const seesOwn = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
      const r = await c.query(`select count(*)::int as n from ${t} where clinic_id = $1`, [A.clinic]);
      return r.rows[0].n as number;
    });
    if (systemOnly.has(t)) ok(seesOwn === 0, `${t}: clinic context must not read it at all`);
    else ok(seesOwn >= 1, `${t}: clinic A must see its own rows`);

    // No-context connection sees nothing at all
    const anon = await withCtx(app, {}, async (c) => {
      const r = await c.query(`select count(*)::int as n from ${t}`);
      return r.rows[0].n as number;
    });
    ok(anon === 0, `${t}: anonymous context must see zero rows (saw ${anon})`);
  }

  // Cross-tenant writes must be rejected
  const insertBlocked = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    try {
      await c.query(`insert into patients (clinic_id, full_name) values ($1, 'intruder')`, [B.clinic]);
      return false;
    } catch {
      return true;
    }
  });
  ok(insertBlocked, "insert into another clinic must be rejected");

  const moveBlocked = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    try {
      const r = await c.query(`update patients set clinic_id = $1 where clinic_id = $2`, [B.clinic, A.clinic]);
      return r.rowCount === 0;
    } catch {
      return true;
    }
  });
  ok(moveBlocked, "moving rows to another clinic must be rejected");

  // clinics table itself
  const clinicVisible = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const r = await c.query(`select count(*)::int as n from clinics where id = $1`, [B.clinic]);
    return r.rows[0].n as number;
  });
  ok(clinicVisible === 0, "clinic A must not see clinic B in clinics table");

  // users: A must not see B's staff
  const userVisible = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const r = await c.query(`select count(*)::int as n from users where id = $1`, [B.user]);
    return r.rows[0].n as number;
  });
  ok(userVisible === 0, "clinic A staff must not see clinic B staff");

  // sessions: only own
  const sessionLeak = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const r = await c.query(`select count(*)::int as n from sessions where user_id = $1`, [B.user]);
    return r.rows[0].n as number;
  });
  ok(sessionLeak === 0, "sessions of other users must be invisible");

  // notifications/push: only own
  const notifLeak = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const r = await c.query(`select count(*)::int as n from notifications where user_id = $1`, [B.user]);
    return r.rows[0].n as number;
  });
  ok(notifLeak === 0, "notifications of other users must be invisible");

  // trusted devices (0132): only own
  const devices = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const r = await c.query(
      `select count(*) filter (where user_id = $1)::int as own, count(*) filter (where user_id = $2)::int as other
         from trusted_devices`,
      [A.user, B.user]
    );
    return r.rows[0] as { own: number; other: number };
  });
  ok(devices.own === 1, "a person sees their own trusted devices");
  ok(devices.other === 0, "trusted devices of other users must be invisible");

  // admin context sees everything
  const adminSees = await withCtx(app, { isAdmin: true }, async (c) => {
    const r = await c.query(`select count(*)::int as n from patients where clinic_id in ($1, $2)`, [A.clinic, B.clinic]);
    return r.rows[0].n as number;
  });
  ok(adminSees === 2, "admin context must see both clinics");

  // announcements: readable, not writable from clinic ctx
  const annBlocked = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    try {
      await c.query(`insert into announcements (title) values ('x')`);
      return false;
    } catch {
      return true;
    }
  });
  ok(annBlocked, "clinic context must not write announcements");

  /*
    Support visits: the clinic reads its own record of the agency, and cannot
    rewrite it. A record the clinic could delete would be worth no more than one
    the agency could.
  */
  const visitTamper = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    const del = await c.query(`delete from support_visits where clinic_id = $1`, [A.clinic]);
    const upd = await c.query(`update support_visits set reason = 'nothing to see' where clinic_id = $1`, [A.clinic]);
    let inserted = true;
    try {
      await c.query(
        `insert into support_visits (clinic_id, admin_name, admin_email, reason, expires_at)
         values ($1, 'x', 'x', 'forged', now())`,
        [A.clinic]
      );
    } catch {
      inserted = false;
    }
    return (del.rowCount ?? 0) + (upd.rowCount ?? 0) + (inserted ? 1 : 0);
  });
  ok(visitTamper === 0, `clinic context must not delete, edit or forge support visits (${visitTamper} got through)`);

  /*
    A support visit is bounded by its clinic in the database, not only in
    requireClinic (2026-12-04). inClinic used to set app.is_admin for any
    super admin, so inside "Open workspace" one query missing its clinic_id
    filter would have read every clinic. Exercised through the real inClinic.
  */
  const { inClinic } = await import("../src/lib/clinic-api");
  const supportAccess = {
    session: { user: { id: A.user, isSuperAdmin: true } },
    clinicId: A.clinic,
    role: "other",
  } as unknown as Parameters<typeof inClinic>[0];
  const visitLeak = await inClinic(supportAccess, async (c) => {
    const r = await c.query(`select count(*)::int as n from patients where clinic_id = $1`, [B.clinic]);
    return r.rows[0].n as number;
  });
  ok(visitLeak === 0, `a support visit must not see another clinic's patients (saw ${visitLeak})`);

  /*
    The audit log is append-only (0131): a clinic cannot edit or trim what it
    is shown about itself.
  */
  const auditTamper = await withCtx(app, { userId: A.user, clinicId: A.clinic, role: "owner" }, async (c) => {
    let got = 0;
    for (const sql of [
      `update audit_log set action = 'nothing' where clinic_id = $1`,
      `delete from audit_log where clinic_id = $1`,
    ]) {
      try {
        await c.query("savepoint t");
        const r = await c.query(sql, [A.clinic]);
        got += r.rowCount ?? 0;
        await c.query("release savepoint t");
      } catch {
        await c.query("rollback to savepoint t");
      }
    }
    return got;
  });
  ok(auditTamper === 0, `clinic context must not edit or delete audit_log (${auditTamper} rows changed)`);

  /*
    Every table has row-level security on it, and a policy.

    The tests above prove isolation for the tables somebody remembered to
    write a test for. This proves the cheaper property that no table was
    *forgotten*, which is the failure this codebase has actually had — twice.
    `auth_attempts` shipped without a policy in 0029 and was fixed in 0032;
    `ops_alerts` and `ops_state` shipped without one in 0042 and were fixed in
    0043. Both times the reasoning was the same — no clinic_id, so no tenant
    to isolate — and both times it missed that a table with no policy is a
    table the app role can empty.

    A table added next month gets this check on the day it is added, rather
    than whenever somebody next happens to read the directory.
  */
  const uncovered = (
    await su.query(
      `select c.relname,
              c.relrowsecurity as rls,
              (select count(*) from pg_policies p
                where p.schemaname = 'public' and p.tablename = c.relname) as policies
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          -- Deliberately exempt: read by the backup and by scripts/doctor.ts,
          -- holds nothing worth protecting, and enabling RLS on it would risk
          -- those paths for no gain. See the note at the end of 0043.
          and c.relname <> '_migrations'
        order by c.relname`
    )
  ).rows.filter((r: { rls: boolean; policies: string }) => !r.rls || Number(r.policies) === 0);

  for (const t of uncovered as { relname: string; rls: boolean }[]) {
    console.error(
      `  ${t.relname}: ` + (!t.rls ? "row-level security is not enabled" : "has no policy")
    );
  }
  ok(
    uncovered.length === 0,
    `every table must have RLS and a policy (${uncovered.length} without)`
  );

  // Cleanup
  await su.query(`delete from clinics where slug like 'rls-test-%'`);
  await su.query(`delete from users where email like 'rls-%@test.local'`);
  await su.end();
  await app.end();

  console.log(`rls tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
