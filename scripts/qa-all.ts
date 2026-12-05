/**
 * Runs every QA suite in order and reports a summary.
 * Requires the stack to be running (`npm run dev:all`).
 */
import { spawn } from "node:child_process";

const SUITES = [
  // First, so the browser suites time the app and not the dev compiler.
  ["warm-up: compile the routes", "scripts/qa-warm.ts"],
  ["unit: phone normalization", "scripts/test-phone.ts"],
  ["unit: RLS tenant isolation", "scripts/test-rls.ts"],
  ["unit: Arabic-insensitive search", "scripts/test-search.ts"],
  ["unit: readable ink on a clinic colour", "scripts/test-contrast.ts"],
  ["unit: text sized in rem, so it follows the density", "scripts/qa-no-px-text.ts"],
  ["density: compact on a tablet or desktop, full size on a phone and a patient's page", "scripts/qa-density.ts"],
  ["phones: country codes and RTL display", "scripts/qa-phone-ui.ts"],
  ["numbers: a price you can actually delete", "scripts/qa-number-fields.ts"],
  ["unit: surviving a database blip", "scripts/qa-db-resilience.ts"],
  ["unit: rate limits that survive a second replica", "scripts/qa-rate-limit-shared.ts"],
  ["unit: an error that reaches somebody", "scripts/qa-error-capture.ts"],
  ["unit: paging past the first hundred patients", "scripts/qa-patient-paging.ts"],
  ["phase 1: foundation, auth, tenancy", "scripts/qa-phase1.ts"],
  ["vocabulary: one workspace, different words", "scripts/qa-vocabulary.ts"],
  ["dashboard: analytics, shortcuts, and what each member may see", "scripts/qa-dashboard.ts"],
  ["phase 2: patients", "scripts/qa-phase2.ts"],
  ["patients: exporting the record", "scripts/qa-patient-export.ts"],
  ["patients: the list as a spreadsheet", "scripts/qa-patient-excel.ts"],
  ["exports: Excel, CSV and PDF from every Export button", "scripts/qa-exports.ts"],
  ["patients: the list as a table — who owes, who is next, who may see which", "scripts/qa-patient-list.ts"],
  ["patients: prescriptions, written and sent on WhatsApp", "scripts/qa-prescriptions.ts"],
  ["patients: the national number an insurer matches on", "scripts/qa-national-id.ts"],
  ["insurance: terms, lapsed cover, claims, the monthly statement", "scripts/qa-insurance-desk.ts"],
  ["adding somebody back after removing them", "scripts/qa-readd.ts"],
  ["phase 3: calendar", "scripts/qa-phase3.ts"],
  ["appointments: rooms, patients today, the arrival chime, walk-ins, the waitlist tab", "scripts/qa-appointments-flow.ts"],
  ["phase 4: public booking", "scripts/qa-phase4.ts"],
  ["phase 5: WhatsApp inbox", "scripts/qa-phase5.ts"],
  ["phase 6: invoicing", "scripts/qa-phase6.ts"],
  ["tax & e-invoicing: per-line tax, JoFotara, credit notes", "scripts/qa-einvoicing.ts"],
  ["invoices & patients: a title, filing one at a time, muting somebody", "scripts/qa-invoice-title-opt-outs.ts"],
  ["phase 7: automations", "scripts/qa-phase7.ts"],
  ["automations: built-in messages, team alerts, specialty packs", "scripts/qa-automation-coverage.ts"],
  ["automations: the canvas, replies, early stops, editing while running", "scripts/qa-automations-v2.ts"],
  ["phase 8: AI receptionist", "scripts/qa-phase8.ts"],
  ["phase 9: PWA & notifications", "scripts/qa-phase9.ts"],
  ["notifications: on time, by role, and in the app", "scripts/qa-notifications.ts"],
  ["phase 10: admin & demo data", "scripts/qa-phase10.ts"],
  ["support visits: the agency inside a clinic, on the record", "scripts/qa-support-visits.ts"],
  ["campaigns: bulk send & drip rails", "scripts/qa-campaigns.ts"],
  ["campaigns: a photo or video, through to the WhatsApp message", "scripts/qa-campaign-media.ts"],
  ["concurrency: one slot, one appointment", "scripts/qa-booking-race.ts"],
  ["booking: the clinic's own questions", "scripts/qa-booking-intake.ts"],
  ["booking: settings and the public page, in a browser", "scripts/qa-booking-ui.ts"],
  ["booking: a link that is about one service", "scripts/qa-booking-single-service.ts"],
  ["booking: a service booked online only at set times", "scripts/qa-service-online-times.ts"],
  ["booking: a link's services, skip and several, editor to page", "scripts/qa-booking-link-services.ts"],
  ["services: a service kept to its own hours, page and desk", "scripts/qa-service-hours.ts"],
  ["hours: a doctor cannot open the clinic", "scripts/qa-doctor-hours-bound.ts"],
  ["hours: a doctor keeps their own", "scripts/qa-my-hours.ts"],
  ["stock: what can be deleted, and what cannot", "scripts/qa-stock-delete.ts"],
  ["stock: who is told, and where it shows", "scripts/qa-stock-alerts.ts"],
  ["stock: every kind of clinic, and the work takes its supplies", "scripts/qa-stock-everywhere.ts"],
  ["team chat: private, live, everybody on the staff", "scripts/qa-team-chat.ts"],
  ["team chat: replies, reactions, mentions, typing, seen, the pop-up", "scripts/qa-team-chat-more.ts"],
  ["face chart: the clinic's own treatments and their kinds", "scripts/qa-face-custom.ts"],
  ["inbox: read on the clinic's phone is read here", "scripts/qa-wa-read-sync.ts"],
  ["notes: versions, categories, voice", "scripts/qa-notes.ts"],
  ["notes: the tab and the merged booking step", "scripts/qa-notes-ui.ts"],
  ["notes: filed against a visit", "scripts/qa-notes-visits.ts"],
  ["signing: integrity, tokens, orchestration", "scripts/qa-esign.ts"],
  ["signing: both journeys in the browser", "scripts/qa-esign-browser.ts"],
  ["documents: tabs, signed copies, imports", "scripts/qa-documents.ts"],
  ["payments: part-paid invoices", "scripts/qa-payments.ts"],
  ["earnings: what the clinic owes the doctor", "scripts/qa-doctor-earnings.ts"],
  ["receipts: proof of payment, once it is paid", "scripts/qa-receipts.ts"],
  ["expenses: what the clinic spends, and what it kept", "scripts/qa-expenses.ts"],
  ["finance: one money section, and who sees what in it", "scripts/qa-finance.ts"],
  ["reports: every area, its figures, and who may read which", "scripts/qa-reports.ts"],
  // Shipped with 0047 and never registered, so it has never run in CI.
  ["sections: the part of the clinic a service belongs to", "scripts/qa-service-sections.ts"],
  ["photos: staff pictures & who may set them", "scripts/qa-photos.ts"],
  ["branding: the clinic logo where it belongs", "scripts/qa-clinic-logo.ts"],
  ["tablet: iPad layouts", "scripts/qa-tablet.ts"],
  ["phone: nothing scrolls sideways", "scripts/qa-mobile-width.ts"],
  ["account & tags: the profile page and the tag catalogue", "scripts/qa-profile-tags.ts"],
  ["autosave: what Saved says is what you find when you come back", "scripts/qa-autosave.ts"],
  ["import & digest: reading their file, sending one summary", "scripts/qa-import-digest.ts"],
  ["import: the shapes a real patient list arrives in", "scripts/qa-import-variants.ts"],
  ["waitlist & insurance: filling cancellations, splitting the bill", "scripts/qa-waitlist-insurance.ts"],
  ["whatsapp: messaging a patient first", "scripts/qa-first-message.ts"],
  ["whatsapp: sending, unreachable numbers, receipts", "scripts/qa-whatsapp-delivery.ts"],
  ["whatsapp: LID chats and the sending window", "scripts/qa-whatsapp-lid.ts"],
  ["whatsapp: 500 messages a day", "scripts/qa-whatsapp-volume.ts"],
  ["pdf: browser released when idle", "scripts/qa-pdf-idle.ts"],
  ["backup: dump and restore", "scripts/qa-backup.ts"],
  ["access: what each member can reach", "scripts/qa-access.ts"],
  ["staff reach: a delegated manager gives only what they hold", "scripts/qa-staff-reach.ts"],
  ["agency: modules, limited admins, deleting a clinic", "scripts/qa-agency-control.ts"],
  ["load: can one caller take the platform down", "scripts/qa-dos.ts"],
  ["ops: does anybody find out when it breaks", "scripts/qa-ops-alert.ts"],
  ["sessions: idle timeout and the password again", "scripts/qa-session-hardening.ts"],
  ["hardening: audit log, sessions, sign-in trail, codes", "scripts/qa-hardening.ts"],
  ["HIPAA mode: emailed sign-in code, trusted devices, the switch", "scripts/qa-mfa.ts"],
  ["HIPAA mode: the lock screen, PIN unlock, 12-hour sign-out", "scripts/qa-idle-lock.ts"],
  ["HIPAA mode: private push and WhatsApp, no-store files, expiring links, owner alerts", "scripts/qa-hipaa-mode.ts"],
  ["the Activity log: who opened what, by kind, person and patient; its export", "scripts/qa-activity-log.ts"],
  ["integrity: note and visit-record history append-only, the deleted-file bin", "scripts/qa-integrity.ts"],
  // Both shipped without being registered, so neither had ever run in CI.
  ["sign-in: Google, and every way it says no", "scripts/qa-google-signin.ts"],
  ["sign-in: Apple, and every way it says no", "scripts/qa-apple-signin.ts"],
  ["whatsapp: a new number warms up", "scripts/qa-whatsapp-warmup.ts"],
  ["image: the worker can find everything it imports", "scripts/qa-worker-image.ts"],
  ["whatsapp: session keys survive storage", "scripts/qa-wa-auth-state.ts"],
  ["whatsapp: two workers never share a socket", "scripts/qa-wa-leases.ts"],
  ["whatsapp: drops come back by reason, quietly", "scripts/qa-wa-reconnect.ts"],
  ["charts: every clinic in its own colour", "scripts/qa-brand-chart.ts"],
  ["requests: one click, one render; a bad link is not found", "scripts/qa-requests.ts"],
] as const;

function run(script: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["tsx", script], { shell: true, env: process.env });
    let out = "";
    child.stdout?.on("data", (b) => (out += b.toString()));
    child.stderr?.on("data", (b) => (out += b.toString()));
    child.on("exit", (code) => resolve({ ok: code === 0, out }));
  });
}

async function main() {
  const results: { name: string; ok: boolean; out: string }[] = [];
  for (const [name, script] of SUITES) {
    process.stdout.write(`\n▶ ${name}\n`);
    const r = await run(script);
    const lines = r.out
      .split("\n")
      .filter((l) => l.startsWith("✓") || l.includes("PASSED") || l.includes("FAILED") || l.includes("passed,"));
    for (const l of lines) process.stdout.write(`  ${l.trim()}\n`);
    if (!r.ok && lines.length === 0) process.stdout.write(r.out.split("\n").slice(-8).join("\n"));
    results.push({ name, ok: r.ok, out: r.out });
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\n" + "─".repeat(56));
  for (const r of results) console.log(`${r.ok ? "  PASS" : "  FAIL"}  ${r.name}`);
  console.log("─".repeat(56));
  console.log(`  ${results.length - failed.length}/${results.length} suites passed\n`);
  process.exit(failed.length ? 1 : 0);
}

main();
