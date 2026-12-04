import type { PoolClient } from "pg";

/**
 * The messages the platform sends by itself, outside the automation engine.
 *
 * A booking confirmation, a verification code, a signing link, a waitlist
 * offer, an invoice: all of these went out in wording that lived in seven
 * different source files, which meant the automations page — the page whose
 * whole promise is "this is what goes out on its own" — was telling the truth
 * about roughly half of it. A clinic that wanted its confirmation to read
 * differently had no way to ask, and no way to even know the message existed
 * until a patient quoted it back.
 *
 * So they live here, as templates with the same {{variable}} syntax the
 * automation builder already uses, and a clinic overrides any of them from the
 * automations page. The default is the fallback, not a copy handed out at
 * creation — see migration 0033 for why that matters.
 */

export type SystemMessageKey =
  | "booking_confirmed"
  | "booking_pending"
  | "running_late"
  | "booking_otp"
  | "waitlist_offer"
  | "document_sign_request"
  | "document_reminder"
  | "document_bundle"
  | "document_signed_copy"
  | "signing_otp"
  | "invoice_sent"
  | "invoice_receipt"
  | "receipt_sent"
  | "prescription_sent"
  | "letter_sent"
  | "visit_link"
  | "visit_moved"
  | "visit_cancelled"
  | "series_booked";

export type SystemMessageGroup = "booking" | "waitlist" | "documents" | "billing" | "patients";

export type SystemMessageDef = {
  key: SystemMessageKey;
  group: SystemMessageGroup;
  /**
   * Whether the clinic may switch it off.
   *
   * False where the surrounding flow stops working without it: a patient who is
   * never sent their verification code cannot finish booking, and an unsent
   * signing link is a document nobody can sign. Those stay editable — the
   * wording is the clinic's — but they cannot be silenced, because silencing
   * them looks from the clinic's side like the feature is simply broken.
   */
  canDisable: boolean;
  /** Offered as one-tap chips in the editor, in the order they read best. */
  vars: string[];
  ar: string;
  en: string;
};

export const SYSTEM_MESSAGES: SystemMessageDef[] = [
  {
    key: "booking_confirmed",
    group: "booking",
    canDisable: true,
    vars: [
      "patient.first_name",
      "patient.name",
      "clinic.name",
      "appointment.service",
      "appointment.doctor",
      "appointment.when",
      "clinic.address",
      "appointment.manage_link",
    ],
    /*
      The last line is the patient's own link to change or cancel (0115). It is
      empty when the clinic keeps patient changes off, and a line whose value
      comes back empty is dropped — so those clinics send what they always did.
    */
    ar: [
      "مرحباً {{patient.first_name}} 👋",
      "تم تأكيد موعدك في {{clinic.name}}:",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "🗓 {{appointment.when}}",
      "{{clinic.address}}",
      "",
      "لتغيير الموعد أو إلغائه: {{appointment.manage_link}}",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}} 👋",
      "Your appointment at {{clinic.name}} is confirmed:",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "🗓 {{appointment.when}}",
      "{{clinic.address}}",
      "",
      "To change or cancel it: {{appointment.manage_link}}",
    ].join("\n"),
  },
  {
    key: "booking_pending",
    group: "booking",
    canDisable: true,
    vars: ["patient.first_name", "patient.name", "clinic.name", "appointment.when", "appointment.service", "appointment.manage_link"],
    ar: [
      "مرحباً {{patient.first_name}}، استلمنا طلب حجزك في {{clinic.name}} ليوم {{appointment.when}}. سنؤكده لك قريباً.",
      "لتغيير الموعد أو إلغائه: {{appointment.manage_link}}",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}}, we received your booking request at {{clinic.name}} for {{appointment.when}}. We'll confirm it shortly.",
      "To change or cancel it: {{appointment.manage_link}}",
    ].join("\n"),
  },
  /*
    The patient's own link to one appointment (0115) — sent when reception
    taps "Send change/cancel link", and when a patient asks for it from the
    booking page. Always on: without it neither of those does anything.
  */
  {
    key: "visit_link",
    group: "booking",
    canDisable: false,
    vars: ["patient.first_name", "clinic.name", "appointment.service", "appointment.when", "link"],
    ar: [
      "مرحباً {{patient.first_name}} 👋",
      "موعدك في {{clinic.name}}:",
      "{{appointment.service}}",
      "🗓 {{appointment.when}}",
      "",
      "لتغيير الموعد أو إلغائه:",
      "{{link}}",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}} 👋",
      "Your appointment at {{clinic.name}}:",
      "{{appointment.service}}",
      "🗓 {{appointment.when}}",
      "",
      "To change or cancel it:",
      "{{link}}",
    ].join("\n"),
  },
  /*
    After the patient moved or cancelled from their link. Also the alarm: a
    link forwarded to somebody else cannot be used without the patient hearing.
  */
  {
    key: "visit_moved",
    group: "booking",
    canDisable: true,
    vars: ["patient.first_name", "clinic.name", "appointment.service", "appointment.doctor", "appointment.when", "link"],
    ar: [
      "تم تغيير موعدك في {{clinic.name}} ✅",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "🗓 {{appointment.when}}",
      "",
      "لتغييره مرة أخرى أو إلغائه: {{link}}",
      "ما طلبت هذا؟ ردّ على هذه الرسالة.",
    ].join("\n"),
    en: [
      "Your appointment at {{clinic.name}} has been moved ✅",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "🗓 {{appointment.when}}",
      "",
      "To change or cancel it again: {{link}}",
      "Didn't ask for this? Reply to this message.",
    ].join("\n"),
  },
  {
    key: "visit_cancelled",
    group: "booking",
    canDisable: true,
    vars: ["patient.first_name", "clinic.name", "appointment.when", "link"],
    ar: [
      "تم إلغاء موعدك في {{clinic.name}} ({{appointment.when}}).",
      "لحجز موعد جديد: {{link}}",
      "ما طلبت هذا؟ ردّ على هذه الرسالة.",
    ].join("\n"),
    en: [
      "Your appointment at {{clinic.name}} ({{appointment.when}}) has been cancelled.",
      "To book another time: {{link}}",
      "Didn't ask for this? Reply to this message.",
    ].join("\n"),
  },
  /*
    Repeating appointments (0126): every date of the series at once, when the
    desk books "every 4 weeks, 6 times". The clinic's own confirmation still
    answers the first visit; this is the list the patient keeps.
  */
  {
    key: "series_booked",
    group: "booking",
    canDisable: true,
    vars: ["patient.first_name", "patient.name", "clinic.name", "appointment.service", "appointment.doctor", "series.dates"],
    ar: [
      "مرحباً {{patient.first_name}} 👋",
      "مواعيدك في {{clinic.name}}:",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "",
      "{{series.dates}}",
      "",
      "لتغيير أي موعد منها ردّ على هذه الرسالة.",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}} 👋",
      "Your appointments at {{clinic.name}}:",
      "{{appointment.service}}",
      "{{appointment.doctor}}",
      "",
      "{{series.dates}}",
      "",
      "To change any of them, reply to this message.",
    ].join("\n"),
  },
  /*
    A patient before this one is running late (2026-11-02), and the desk chose
    to tell the people after them. Only a heads-up: their booking does not
    move, so it names their own time and roughly how long the wait may be.
  */
  {
    key: "running_late",
    group: "booking",
    canDisable: true,
    vars: ["patient.first_name", "patient.name", "clinic.name", "appointment.time", "appointment.doctor", "delay.minutes"],
    ar: [
      "مرحباً {{patient.first_name}} 👋",
      "معك {{clinic.name}}. حبينا ننبهك إنه ممكن يتأخر موعدك اليوم الساعة {{appointment.time}} حوالي {{delay.minutes}} دقيقة.",
      "نعتذر عن الانتظار وشكراً لتفهمك 🙏",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}} 👋",
      "This is {{clinic.name}}. A heads-up: your appointment today at {{appointment.time}} may start about {{delay.minutes}} minutes late.",
      "Sorry for the wait, and thank you for understanding 🙏",
    ].join("\n"),
  },
  {
    key: "booking_otp",
    group: "booking",
    canDisable: false,
    vars: ["code", "clinic.name"],
    ar: "{{code}} هو رمز التحقق الخاص بك من {{clinic.name}}.",
    en: "{{code}} is your {{clinic.name}} verification code.",
  },
  {
    key: "waitlist_offer",
    group: "waitlist",
    canDisable: true,
    vars: ["patient.first_name", "clinic.name", "appointment.when", "link"],
    ar: [
      "مرحباً {{patient.first_name}} 👋",
      "فضي موعد في {{clinic.name}}:",
      "📅 {{appointment.when}}",
      "",
      "إذا بناسبك احجزه من هنا قبل ما ينحجز:",
      "{{link}}",
    ].join("\n"),
    en: [
      "Hello {{patient.first_name}} 👋",
      "A slot has opened at {{clinic.name}}:",
      "📅 {{appointment.when}}",
      "",
      "If it suits you, book it here before someone else does:",
      "{{link}}",
    ].join("\n"),
  },
  {
    key: "document_sign_request",
    group: "documents",
    canDisable: false,
    vars: ["patient.first_name", "clinic.name", "document.title", "link"],
    ar: [
      "مرحباً {{patient.first_name}}، من {{clinic.name}}.",
      "لديك مستند بحاجة إلى توقيعك: {{document.title}}",
      "افتح الرابط لقراءته وتوقيعه — يستغرق أقل من دقيقة:",
      "{{link}}",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}}, this is {{clinic.name}}.",
      "You have a document to sign: {{document.title}}",
      "Open the link to read and sign it — it takes under a minute:",
      "{{link}}",
    ].join("\n"),
  },
  {
    key: "document_reminder",
    group: "documents",
    canDisable: true,
    vars: ["patient.first_name", "clinic.name", "document.title", "link"],
    ar: 'تذكير من {{clinic.name}}: ما زال المستند "{{document.title}}" بانتظار توقيعك.\n{{link}}',
    en: 'A reminder from {{clinic.name}}: "{{document.title}}" is still waiting for your signature.\n{{link}}',
  },
  {
    key: "document_bundle",
    group: "documents",
    canDisable: false,
    vars: ["patient.first_name", "clinic.name", "document.count", "document.list"],
    ar: [
      "مرحباً {{patient.first_name}}، من {{clinic.name}}.",
      "لديك {{document.count}} مستندات بحاجة إلى توقيعك. لكل واحد رابط خاص به:",
      "",
      "{{document.list}}",
    ].join("\n"),
    en: [
      "Hi {{patient.first_name}}, this is {{clinic.name}}.",
      "You have {{document.count}} documents waiting for your signature. Each has its own link:",
      "",
      "{{document.list}}",
    ].join("\n"),
  },
  {
    key: "document_signed_copy",
    group: "documents",
    canDisable: true,
    vars: ["clinic.name", "document.title"],
    ar: 'شكراً لك. هذه نسختك الموقّعة من "{{document.title}}" من {{clinic.name}}. احتفظ بها لسجلاتك.',
    en: 'Thank you. Here is your signed copy of "{{document.title}}" from {{clinic.name}}. Keep it for your records.',
  },
  {
    key: "signing_otp",
    group: "documents",
    canDisable: false,
    vars: ["code", "clinic.name"],
    ar: "{{code}} هو رمز تأكيد توقيعك.",
    en: "{{code}} is your signing verification code.",
  },
  {
    key: "invoice_sent",
    group: "billing",
    canDisable: false,
    vars: ["clinic.name", "invoice.number", "invoice.total", "invoice.link"],
    ar: "فاتورتك من {{clinic.name}}\nرقم {{invoice.number}} — الإجمالي {{invoice.total}}\n{{invoice.link}}",
    en: "Your invoice from {{clinic.name}}\n{{invoice.number}} — total {{invoice.total}}\n{{invoice.link}}",
  },
  {
    key: "invoice_receipt",
    group: "billing",
    canDisable: false,
    vars: ["clinic.name", "invoice.number", "invoice.paid", "invoice.link"],
    ar: "إيصال الدفع من {{clinic.name}}\nرقم {{invoice.number}} — مدفوع {{invoice.paid}}\n{{invoice.link}}",
    en: "Payment receipt from {{clinic.name}}\n{{invoice.number}} — paid {{invoice.paid}}\n{{invoice.link}}",
  },
  /*
    The receipt proper, which is a different message from `invoice_receipt`
    above: that one goes out when a *settled invoice* is re-sent, and the
    document attached to it is the invoice with a PAID stamp. This one carries
    the receipt — its own number, its own page — and names the invoice it
    settles rather than restating it.
  */
  {
    key: "receipt_sent",
    group: "billing",
    canDisable: false,
    vars: ["clinic.name", "receipt.number", "invoice.number", "receipt.total", "receipt.link"],
    ar: "إيصال من {{clinic.name}}\nرقم {{receipt.number}} عن الفاتورة {{invoice.number}}\nاستلمنا {{receipt.total}} — شكرًا لك.\n{{receipt.link}}",
    en: "Receipt from {{clinic.name}}\n{{receipt.number}} for invoice {{invoice.number}}\nWe received {{receipt.total}} — thank you.\n{{receipt.link}}",
  },
  /*
    The caption under a prescription's PDF.

    The medicines are written out in the message itself, not only in the file:
    a patient checking how often to take something opens the chat, not a PDF.
    The PDF is what the pharmacy is shown.

    The diagnosis is offered as a variable but left out of the default. A
    family's WhatsApp is often one phone passed around, and what a patient was
    diagnosed with is theirs to share; it is on the PDF, and a clinic that
    wants it in the message too can add it.

    Always on, since the send is the whole feature — a prescription with its
    caption switched off would arrive as an unexplained file.
  */
  {
    key: "prescription_sent",
    group: "patients",
    canDisable: false,
    vars: [
      "patient.first_name",
      "patient.name",
      "clinic.name",
      "doctor.name",
      "prescription.date",
      "prescription.medicines",
      "prescription.diagnosis",
    ],
    ar: "مرحباً {{patient.first_name}}،\nهذه وصفتك الطبية من {{clinic.name}}\n{{doctor.name}} — {{prescription.date}}\n\n{{prescription.medicines}}\n\nالملف المرفق هو الوصفة، يمكنك عرضه في الصيدلية.",
    en: "Hello {{patient.first_name}},\nHere is your prescription from {{clinic.name}}\n{{doctor.name}} — {{prescription.date}}\n\n{{prescription.medicines}}\n\nThe attached file is your prescription; you can show it at the pharmacy.",
  },
  /*
    The caption under a sick leave, a medical report or a referral (0123).

    It names the kind of letter and nothing of what is in it: the diagnosis is
    on the PDF, which the patient chooses to show, and not in a chat a family
    may share. Always on, like the prescription's — the send is the feature.
  */
  {
    key: "letter_sent",
    group: "patients",
    canDisable: false,
    vars: ["patient.first_name", "patient.name", "clinic.name", "doctor.name", "letter.title", "letter.date"],
    ar: "مرحباً {{patient.first_name}}،\nمرفق {{letter.title}} من {{clinic.name}}\n{{doctor.name}} — {{letter.date}}",
    en: "Hello {{patient.first_name}},\nAttached is your {{letter.title}} from {{clinic.name}}\n{{doctor.name}} — {{letter.date}}",
  },
];

export const SYSTEM_MESSAGE_KEYS: string[] = SYSTEM_MESSAGES.map((m) => m.key);

export function systemMessageDef(key: string): SystemMessageDef | undefined {
  return SYSTEM_MESSAGES.find((m) => m.key === key);
}

export type Lang = "ar" | "en";

/**
 * HIPAA mode (0132): what a WhatsApp message never names.
 *
 * The clinic has no agreement with WhatsApp's owner, so in HIPAA mode a
 * message says there is an appointment, a prescription or a next session,
 * and when, but never what it is for. Staff tasks and notes, which stay
 * inside the app, keep every word.
 */
export const WITHHELD_VARS: readonly string[] = [
  "appointment.service",
  "next_appointment.service",
  "prescription.medicines",
  "prescription.diagnosis",
  "treatment.name",
  "treatment.tooth",
];

/** The same values with the clinical ones emptied, so their lines drop out. */
export function withholdVars(vars: Record<string, string>): Record<string, string> {
  const out = { ...vars };
  for (const k of WITHHELD_VARS) if (k in out) out[k] = "";
  return out;
}

/**
 * Fills {{variables}} in, then drops the lines that were only ever variables.
 *
 * The second half is what makes an optional value safe to put in a template. A
 * booking with no doctor assigned, or a clinic with no address on file, would
 * otherwise leave a blank line in the middle of the message — the sort of small
 * wrongness a patient notices and the clinic gets blamed for. A line is removed
 * only when it held a token and rendered to nothing, so a deliberate blank line
 * between paragraphs survives.
 */
/*
  A line goes when every value it asked for came back empty and those values
  end it — whatever is left is a label or a lead-in with nothing after it.
  "📍 {{clinic.address}}" for a clinic with no address used to leave a lone
  "📍", and "Rate us on Google: {{clinic.review_link}}" without a review link
  sent the invitation with nothing to tap. An empty value in the middle of a
  sentence ("your tooth ({{treatment.tooth}}) still needs…") keeps the
  sentence, and a line with one value filled keeps what it has.
*/
export function renderSystemMessage(template: string, vars: Record<string, string>): string {
  return template
    .split("\n")
    .map((line) => {
      let tokens = 0;
      let filled = 0;
      let lastEnd = 0;
      const out = line.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m: string, path: string, at: number) => {
        tokens++;
        lastEnd = at + m.length;
        const v = vars[path] ?? "";
        if (v.trim()) filled++;
        return v;
      });
      // Only spaces, punctuation or emoji after the last value: the empty values ended the line.
      const trailing = !/[\p{L}\p{N}]/u.test(line.slice(lastEnd));
      if (tokens > 0 && filled === 0 && trailing) return null;
      // An empty value inside a sentence leaves "()" and a double space behind: "your tooth () still needs".
      return filled < tokens ? out.replace(/\s*\(\s*\)/g, "").replace(/(\S) {2,}(?=\S)/g, "$1 ") : out;
    })
    .filter((line): line is string => line !== null)
    .join("\n")
    // A dropped line between two paragraph breaks would leave a double gap.
    .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
    .trim();
}

export type SystemMessageState = { enabled: boolean; ar: string; en: string };

/** A clinic's full set: its overrides layered on the defaults. */
export async function loadSystemMessages(
  c: PoolClient,
  clinicId: string
): Promise<Record<string, SystemMessageState>> {
  const rows = await c.query(
    `select key, enabled, body_ar, body_en from clinic_system_messages where clinic_id = $1`,
    [clinicId]
  );
  const overrides = new Map<string, { enabled: boolean; body_ar: string; body_en: string }>(
    rows.rows.map((r) => [r.key as string, r])
  );
  const out: Record<string, SystemMessageState> = {};
  for (const def of SYSTEM_MESSAGES) {
    const o = overrides.get(def.key);
    out[def.key] = {
      enabled: o ? o.enabled : true,
      // An empty override body means "unchanged", so clearing the box in the
      // editor restores the default rather than sending an empty message.
      ar: o?.body_ar?.trim() ? o.body_ar : def.ar,
      en: o?.body_en?.trim() ? o.body_en : def.en,
    };
  }
  return out;
}

/**
 * The wording one clinic uses for one message, before any variables are filled.
 *
 * Separate from `systemMessage` for the fan-out cases — a waitlist offer going
 * to five people is one clinic's wording and five names, and reading the row
 * five times to discover that would be five queries to learn one thing.
 */
export async function systemMessageTemplate(
  c: PoolClient,
  clinicId: string,
  key: SystemMessageKey,
  lang: Lang
): Promise<{ enabled: boolean; template: string; redact: boolean }> {
  const def = systemMessageDef(key);
  if (!def) return { enabled: false, template: "", redact: false };

  // The clinic row always comes back; the override only when the clinic has one.
  const r = await c.query(
    `select coalesce(cl.hipaa_mode, false) as hipaa_mode, m.enabled, m.body_ar, m.body_en
       from clinics cl
       left join clinic_system_messages m on m.clinic_id = cl.id and m.key = $2
      where cl.id = $1`,
    [clinicId, key]
  );
  const row = r.rows[0];
  const redact = !!row?.hipaa_mode;
  if (row && def.canDisable && row.enabled === false) return { enabled: false, template: "", redact };

  const override = lang === "ar" ? row?.body_ar : row?.body_en;
  return {
    enabled: true,
    template: override && String(override).trim() ? String(override) : def[lang],
    redact,
  };
}

/**
 * One message, ready to send.
 *
 * Returns `enabled: false` rather than an empty body when a clinic has switched
 * it off, so the caller can skip the whole surrounding step instead of queueing
 * a blank WhatsApp message.
 */
export async function systemMessage(
  c: PoolClient,
  args: {
    clinicId: string;
    key: SystemMessageKey;
    lang: Lang;
    vars: Record<string, string>;
  }
): Promise<{ enabled: boolean; body: string }> {
  const t = await systemMessageTemplate(c, args.clinicId, args.key, args.lang);
  return t.enabled
    ? { enabled: true, body: renderSystemMessage(t.template, t.redact ? withholdVars(args.vars) : args.vars) }
    : { enabled: false, body: "" };
}
