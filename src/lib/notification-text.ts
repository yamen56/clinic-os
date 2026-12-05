import { DateTime } from "luxon";

/**
 * The words of the notifications the platform writes on its own — reminders,
 * summaries, the instant appointment alerts.
 *
 * In the recipient's language rather than always Arabic. They were hard-coded
 * Arabic in the worker, so a doctor who reads the app in English was reminded
 * about their next patient in a language they had chosen not to read it in.
 * `users.locale` is 'ar' unless somebody chose otherwise, so for most people
 * nothing reads differently.
 *
 * Kept apart from the UI dictionaries on purpose: the worker needs a handful of
 * sentences, not the whole application's vocabulary.
 */

export type NLocale = "ar" | "en";

export const asLocale = (v: unknown): NLocale => (v === "en" ? "en" : "ar");

const LUXON_LOCALE: Record<NLocale, string> = { ar: "ar-JO-u-nu-latn", en: "en-GB" };

/** A time of day, as it reads on a lock screen. */
export function clock(at: Date | string, tz: string, locale: NLocale): string {
  return DateTime.fromJSDate(new Date(at)).setZone(tz).setLocale(LUXON_LOCALE[locale]).toFormat("h:mm a");
}

/** A day and a time, for an appointment that is not necessarily today. */
export function when(at: Date | string, tz: string, locale: NLocale): string {
  return DateTime.fromJSDate(new Date(at))
    .setZone(tz)
    .setLocale(LUXON_LOCALE[locale])
    .toFormat("cccc d LLLL, h:mm a");
}

const ar = {
  reminderOwn: (t: string) => `موعدك القادم ${t}`,
  reminderOther: (t: string) => `موعد قادم ${t}`,
  appts: (n: number) => `${n} ${n === 1 ? "موعد" : "مواعيد"}`,
  dayOwn: (n: string) => `جدول اليوم: ${n}`,
  dayClinic: (n: string) => `مواعيد العيادة اليوم: ${n}`,
  tomorrowOwn: (n: string) => `جدول الغد: ${n}`,
  tomorrowClinic: (n: string) => `مواعيد العيادة غداً: ${n}`,
  firstAt: (t: string) => `أول موعد الساعة ${t}`,
  unconfirmedTitle: (n: number) => `${n} ${n === 1 ? "موعد غداً لم يُؤكَّد" : "مواعيد غداً لم تُؤكَّد"} بعد`,
  unconfirmedBody: "تواصل مع المرضى لتأكيدها قبل نهاية اليوم.",
  dayEndTitle: "ملخص اليوم",
  dayEndBody: (done: number, noShow: number) => `${done} موعد مكتمل · ${noShow} لم يحضر`,
  weekTitle: "ملخص الأسبوع",
  weekBody: (done: number, noShow: number, cancelled: number, fresh: number) =>
    `${done} مكتمل · ${noShow} لم يحضر · ${cancelled} ملغى · ${fresh} مريض جديد`,
  unreadTitle: (n: number) => `${n} رسالة غير مقروءة`,
  unreadBody: "محادثات بانتظار الرد",
  bookedOwn: (p: string) => `موعد جديد معك: ${p}`,
  bookedOther: (p: string) => `موعد جديد: ${p}`,
  cancelledTitle: (p: string) => `أُلغي موعد: ${p}`,
  movedTitle: (p: string) => `تغيّر موعد: ${p}`,
  // The patient did it from their own link (0115).
  cancelledByPatientTitle: (p: string) => `ألغى موعده أونلاين: ${p}`,
  movedByPatientTitle: (p: string) => `غيّر موعده أونلاين: ${p}`,
  cancelReasons: {
    cant_make_it: "لا يستطيع الحضور",
    feel_better: "يشعر بتحسّن",
    booked_elsewhere: "حجز في مكان آخر",
    other: "سبب آخر",
  } as Record<string, string>,
  movedBody: (now: string, was: string) => `${now} (كان ${was})`,
  awayTitle: (p: string) => `لم يعد موعد ${p} معك`,
  awayBody: (w: string, doctor: string) => `${w} · نُقل إلى ${doctor}`,
  unassigned: "بدون طبيب",
  testTitle: "إشعار تجريبي",
  testBody: "إن وصلك هذا فالإشعارات تعمل على هذا الجهاز.",
  heldTitle: (n: number) => `${n} إشعارات جديدة`,
  heldBody: "وصلت أثناء ساعات الهدوء.",
  // HIPAA mode (0132): the lock screen says only that something came, never what.
  privateTitle: "إشعار جديد",
  privateBody: "افتحه في التطبيق لقراءته.",
  privateWhatsApp: (clinic: string) => `${clinic ? `${clinic}: ` : ""}لديك إشعار جديد. افتح التطبيق لقراءته.`,
  aiBooked: (p: string) => `حجز جديد من المساعد الذكي: ${p}`,
  handoffTitle: (doctor: string, p: string) => `${doctor} أنهى زيارة ${p}`,
  handoffNext: (days: number) => {
    const span =
      days % 7 === 0 && days < 56
        ? days === 7 ? "أسبوع" : days === 14 ? "أسبوعين" : `${days / 7} أسابيع`
        : days === 182 ? "6 أشهر"
        : days % 30 === 0 ? (days === 30 ? "شهر" : `${days / 30} أشهر`)
        : `${days} يوماً`;
    return `احجز الموعد القادم بعد ${span}`;
  },
  handoffDone: "لا يحتاج موعداً آخر",
  handoffBooked: (when: string) => `حُجز الموعد القادم: ${when}`,
  payoutTitle: (month: string, amount: string) => `دُفع لك عن ${month}: ${amount}`,
  payoutMethods: { cash: "نقداً", cliq: "كليك", transfer: "تحويل بنكي", cheque: "شيك" } as Record<string, string>,
  hoursTitle: (doctor: string) => `تغيّرت ساعات دوام ${doctor}`,
  hoursClash: (n: number) => `مواعيد محجوزة خارج الساعات الجديدة: ${n}`,
  hoursNoClash: "لا مواعيد محجوزة خارج الساعات الجديدة",
  timeOffTitle: (doctor: string) => `${doctor} في إجازة`,
  timeOffBody: (range: string, n: number) =>
    n ? `${range} — مواعيد محجوزة في هذه الأيام: ${n}` : `${range} — لا مواعيد محجوزة في هذه الأيام`,
  rotaTitle: (day: string) => `تغيّر جدول دوامك ليوم ${day}`,
  rotaOff: "عطلة",
  rotaWeekTitle: "تغيّر أسبوع دوامك المعتاد",
  rotaOnCall: (hours: string) => `مناوب ${hours}`,
  attNudgeIn: (time: string) => `لم تسجّل دخولك بعد — دوامك بدأ ${time}`,
  attNudgeOut: (time: string) => `ما زلت مسجّل الدخول؟ دوامك انتهى ${time}`,
  attNudgeBody: "سجّل من صفحة شؤون الموظفين.",
  attAutoOut: "سُجّل خروجك تلقائياً",
  attAutoOutBody: "بقيت مسجّل الدخول بعد نهاية دوامك. سيراجع المسؤول اليوم.",
  attCheckIn: (name: string) => `دخول ${name} يحتاج مراجعة`,
  attCheckOut: (name: string) => `خروج ${name} يحتاج مراجعة`,
  attCheckBody: "سُجّل من خارج العيادة أو من هاتف شخص آخر.",
  attFixAsked: (name: string) => `${name} يطلب تصحيح الحضور`,
  attFixApproved: "تمت الموافقة على تصحيح الحضور",
  attFixRejected: "رُفض طلب تصحيح الحضور",
  attDayLine: (late: number, absent: number, look: number) => `الحضور: ${late} متأخر · ${absent} غائب · ${look} للمراجعة`,
  stockTitle: (n: number) => `المخزون: ${n} أمور تحتاج انتباهك`,
  stockLow: (name: string, left: string) => `${name} على وشك النفاد: بقي ${left}`,
  stockOut: (name: string) => `نفد ${name}`,
  stockExpiring: (name: string, lot: string | null, date: string) => `${name}${lot ? ` (${lot})` : ""} تنتهي صلاحيته ${date}`,
  stockExpired: (name: string, lot: string | null, left: string) => `${name}${lot ? ` (${lot})` : ""} منتهي الصلاحية وما زال منه ${left}`,
  stockMore: (n: number) => `و${n} غيرها`,
};

const en: typeof ar = {
  reminderOwn: (t) => `Your next appointment at ${t}`,
  reminderOther: (t) => `Upcoming appointment at ${t}`,
  appts: (n) => `${n} ${n === 1 ? "appointment" : "appointments"}`,
  dayOwn: (n) => `Today: ${n}`,
  dayClinic: (n) => `Clinic today: ${n}`,
  tomorrowOwn: (n) => `Tomorrow: ${n}`,
  tomorrowClinic: (n) => `Clinic tomorrow: ${n}`,
  firstAt: (t) => `First one at ${t}`,
  unconfirmedTitle: (n) =>
    `${n} ${n === 1 ? "appointment tomorrow isn't" : "appointments tomorrow aren't"} confirmed yet`,
  unconfirmedBody: "Reach the patients to confirm before the day ends.",
  dayEndTitle: "End of day",
  dayEndBody: (done, noShow) => `${done} completed · ${noShow} no-show`,
  weekTitle: "Your week",
  weekBody: (done, noShow, cancelled, fresh) =>
    `${done} completed · ${noShow} no-show · ${cancelled} cancelled · ${fresh} new ${fresh === 1 ? "patient" : "patients"}`,
  unreadTitle: (n) => `${n} unread ${n === 1 ? "message" : "messages"}`,
  unreadBody: "Conversations waiting for a reply",
  bookedOwn: (p) => `New appointment with you: ${p}`,
  bookedOther: (p) => `New appointment: ${p}`,
  cancelledTitle: (p) => `Cancelled: ${p}`,
  movedTitle: (p) => `Moved: ${p}`,
  cancelledByPatientTitle: (p) => `Cancelled online by the patient: ${p}`,
  movedByPatientTitle: (p) => `Moved online by the patient: ${p}`,
  cancelReasons: {
    cant_make_it: "can't make it",
    feel_better: "feeling better",
    booked_elsewhere: "booked elsewhere",
    other: "another reason",
  },
  movedBody: (now, was) => `${now} (was ${was})`,
  awayTitle: (p) => `${p} is no longer with you`,
  awayBody: (w, doctor) => `${w} · moved to ${doctor}`,
  unassigned: "no doctor",
  testTitle: "Test notification",
  testBody: "If you can see this, notifications work on this device.",
  heldTitle: (n) => `${n} new notifications`,
  heldBody: "They arrived during your quiet hours.",
  privateTitle: "New notification",
  privateBody: "Open the app to read it.",
  privateWhatsApp: (clinic) => `${clinic ? `${clinic}: ` : ""}You have a new notification. Open the app to read it.`,
  aiBooked: (p) => `New booking by the AI receptionist: ${p}`,
  handoffTitle: (doctor, p) => `${doctor} finished with ${p}`,
  handoffNext: (days) => `Book the next visit in ${days % 7 === 0 && days < 56 ? `${days / 7} ${days === 7 ? "week" : "weeks"}` : days === 182 ? "6 months" : days % 30 === 0 ? `${days / 30} ${days === 30 ? "month" : "months"}` : `${days} days`}`,
  handoffDone: "No further visit needed",
  handoffBooked: (when) => `Next visit booked: ${when}`,
  payoutTitle: (month, amount) => `Paid for ${month}: ${amount}`,
  payoutMethods: { cash: "Cash", cliq: "CliQ", transfer: "Bank transfer", cheque: "Cheque" },
  hoursTitle: (doctor) => `${doctor}'s working hours changed`,
  hoursClash: (n) => `Booked visits outside the new hours: ${n}`,
  hoursNoClash: "No booked visits fall outside the new hours",
  timeOffTitle: (doctor) => `${doctor} is off`,
  timeOffBody: (range, n) => (n ? `${range} — booked visits on those days: ${n}` : `${range} — no visits booked on those days`),
  rotaTitle: (day) => `Your rota changed for ${day}`,
  rotaOff: "Off",
  rotaWeekTitle: "Your usual week changed",
  rotaOnCall: (hours) => `On call ${hours}`,
  attNudgeIn: (time) => `You have not clocked in — your hours started at ${time}`,
  attNudgeOut: (time) => `Still clocked in? Your hours ended at ${time}`,
  attNudgeBody: "Clock in or out from the HR page.",
  attAutoOut: "You were clocked out automatically",
  attAutoOutBody: "You were still clocked in after your hours ended. Your manager will look at the day.",
  attCheckIn: (name) => `${name}'s clock-in needs a look`,
  attCheckOut: (name) => `${name}'s clock-out needs a look`,
  attCheckBody: "Made from outside the clinic, or from somebody else's phone.",
  attFixAsked: (name) => `${name} asked for an attendance correction`,
  attFixApproved: "Your attendance correction was approved",
  attFixRejected: "Your attendance correction was turned down",
  attDayLine: (late, absent, look) => `Attendance: ${late} late · ${absent} absent · ${look} to look at`,
  stockTitle: (n) => `Stock: ${n} things need attention`,
  stockLow: (name, left) => `${name} is running low: ${left} left`,
  stockOut: (name) => `${name} has run out`,
  stockExpiring: (name, lot, date) => `${name}${lot ? ` ${lot}` : ""} expires ${date}`,
  stockExpired: (name, lot, left) => `${name}${lot ? ` ${lot}` : ""} has expired, ${left} still on the shelf`,
  stockMore: (n) => `and ${n} more`,
};

export const NT: Record<NLocale, typeof ar> = { ar, en };
