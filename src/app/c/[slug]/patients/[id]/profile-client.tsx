"use client";

import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useI18n } from "@/lib/i18n/client";
import { useAutosave } from "@/lib/use-autosave";
import { fmtDate, fmtDateOnly, fmtDateTime, fmtMoney, fmtRelative, fmtTime } from "@/lib/dates";
import { inkOn } from "@/lib/contrast";
import { formatPhone } from "@/lib/phone";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { buttonClass } from "@/components/ui/button-class";
import { Input, Field, Select, Textarea, Toggle } from "@/components/ui/input";
import { PhoneInput } from "@/components/ui/phone-input";
import type { CountryCode } from "@/lib/phone";
import { Badge, type StatusKey } from "@/components/ui/badge";
import { Avatar, EmptyState, Spinner, Tabs } from "@/components/ui/misc";
import { SaveIndicator } from "@/components/ui/save-indicator";
import { useToast } from "@/components/ui/toast";
import { Modal, ConfirmDialog } from "@/components/ui/modal";
import {
  addTagAction,
  removeTagAction,
  addNoteAction,
  noteHistoryAction,
  setNoteAppointmentAction,
  saveNoteCategoryAction,
  deleteNoteCategoryAction,
  setPatientStatusAction,
  mergePatientsAction,
  openConversationAction,
} from "../actions";
import { sendAllPendingAction } from "../../documents/actions";
import { VoiceRecorder } from "@/components/voice-recorder";
import { VoiceNote } from "@/components/voice-note";
import { DOC_STATUS_BADGE } from "@/components/esign/status";
import { DownloadSignedPdf } from "@/components/esign/download-signed";
import { NewDocumentModal, type PickableTemplate } from "@/components/esign/new-document-modal";
import type { DocumentListRow } from "@/lib/esign/queries";
import type { PrescriptionRow } from "@/lib/prescriptions";
import type { DentalTabData } from "./dental-chart-tab";
import { DentalProvider, useOptionalDentalStore } from "@/components/charts/dental/store";
import { ReadyToBill } from "@/components/charts/dental/ready-to-bill";
import { FaceProvider, type FaceTabData } from "@/components/charts/face/store";
import { FaceReadyToBill } from "@/components/charts/face/ready-to-bill";
import { TreatmentProvider, useOptionalTreatmentStore, type TreatmentTabData } from "@/components/treatment/store";
import { TreatmentCard } from "@/components/treatment/treatment-card";
import { TreatmentReadyToBill } from "@/components/treatment/ready-to-bill";
import { VisitRecordSheetHost } from "@/components/treatment/visit-record-sheet";
import { TakePayment } from "@/components/take-payment";
import { DentalMedicalCard } from "@/components/charts/dental/medical-card";
import { DateTime } from "luxon";
import { VisitBanner, type VisitNow } from "./visit-banner";
import { AppointmentRow, type RowAppointment } from "./appointment-row";
import { CancelledVisits } from "./cancelled-visits";
import { MedicalCard } from "@/components/medical-card";
import { medicalAlerts, readHistory, type MedicalHistory } from "@/lib/medical-history";
import { FilesTab, type FilesHub } from "./files-tab";
import { OnFile, OtherNoteCard, SOURCE_ICON, useOtherNotes, type OtherSource } from "./notes-feed";
import type { FeedItem } from "@/lib/note-feed";
import { PrescriptionsTab } from "./prescriptions-tab";
import { PrescriptionComposer, useComposerData, type RxDraft } from "./prescription-composer";
import { LettersTab } from "./letters-tab";
import { LetterComposer, type LetterDraft } from "./letter-composer";
import type { LetterRow } from "@/lib/medical-letters";
import { InsuranceCard, type InsurerOption, type PatientClaim } from "./insurance-card";
import { FamilyCard } from "./family-card";
import { COVER_ICON, COVER_LEAD, COVER_QUIET } from "@/components/ui/cover-action";
import { ReferralPicker } from "@/components/referral-picker";
import { ageOn, type Family } from "@/lib/families";
import { coverState } from "@/lib/insurance";
import { addedByLabel, type AddedBy } from "@/lib/added-by";
import { foldActivity } from "@/lib/patient-activity";
import {
  MessageCircle,
  Phone as PhoneIcon,
  CalendarPlus,
  ReceiptText,
  FileSignature,
  Send,
  X,
  Plus,
  Trash2,
  Merge,
  Archive,
  MoreVertical,
  StickyNote,
  History,
  Filter,
  Pencil,
  Download,
  BellOff,
  Settings2,
  Pill,
  ShieldCheck,
  ShieldAlert,
  ExternalLink,
  ArrowLeft,
} from "lucide-react";

/*
  The dental chart is a few hundred kilobytes of drawing and catalog that only
  a dental clinic's files use, so it is fetched when its tab is, not shipped
  with every patient file.
*/
const DentalChartTab = dynamic(() => import("./dental-chart-tab").then((m) => m.DentalChartTab), {
  ssr: false,
  loading: () => <Spinner />,
});
// The face chart likewise: its picture and catalog only when its tab opens.
const FaceChartTab = dynamic(() => import("./face-chart-tab").then((m) => m.FaceChartTab), {
  ssr: false,
  loading: () => <Spinner />,
});

/*
  What the doctor must not miss before touching the patient: allergies, blood
  thinners, bisphosphonates, pregnancy. In the header, in the clinic's own
  language, for every clinic. A dental clinic's chart holds the history live,
  so its copy wins; any other clinic reads the file's own.
*/
function MedicalAlerts({ history, onDark = false }: { history: MedicalHistory; onDark?: boolean }) {
  const { locale } = useI18n();
  const store = useOptionalDentalStore();
  return (
    <>
      {medicalAlerts(store ? store.medical : history, locale).map((a) =>
        onDark ? (
          <span key={a} className="inline-flex items-center gap-1 rounded-full bg-danger px-2.5 py-1 text-xs font-semibold text-white shadow-sm" data-cover-alert>
            <ShieldAlert className="h-3.5 w-3.5" />
            {a}
          </span>
        ) : (
          <Badge key={a} status="danger">
            <ShieldAlert className="h-3 w-3" />
            {a}
          </Badge>
        )
      )}
    </>
  );
}

/* The allergies a prescription is checked against, from the same place as the card's. */
function WithAllergies({ history, children }: { history: MedicalHistory; children: (allergies: string) => React.ReactNode }) {
  const store = useOptionalDentalStore();
  return <>{children((store ? store.medical : history).allergies)}</>;
}

/* The medical history card: the dental chart's live copy when there is one, the file's own otherwise. */
function PatientMedical({ tz, history, onSave }: { tz: string; history: MedicalHistory; onSave: (h: MedicalHistory) => Promise<boolean> }) {
  const store = useOptionalDentalStore();
  if (store) return <DentalMedicalCard tz={tz} />;
  return <MedicalCard tz={tz} value={history} onSave={onSave} />;
}

/*
  The chart's store, for a clinic that has the chart: held above the tabs so
  the Treatment tab and the Dental chart tab draw the same entries, and so an
  entry survives the tab being closed and opened again. Everything else in
  the file renders exactly as it would without it.
*/
function MaybeDental({
  slug,
  patientId,
  dental,
  files,
  renderedAt,
  children,
}: {
  slug: string;
  patientId: string;
  dental: DentalTabData | null | undefined;
  files: PatientFileRow[];
  renderedAt: number;
  children: React.ReactNode;
}) {
  if (!dental) return <>{children}</>;
  return (
    <DentalProvider slug={slug} patientId={patientId} data={dental} files={files} renderedAt={renderedAt}>
      {children}
    </DentalProvider>
  );
}

/* The treatment record's store, for every clinic — above the tabs, for the same reasons. */
function MaybeTreatment({
  treatment,
  children,
  ...rest
}: Omit<React.ComponentProps<typeof TreatmentProvider>, "data"> & { treatment: TreatmentTabData | null | undefined }) {
  if (!treatment) return <>{children}</>;
  return (
    <TreatmentProvider data={treatment} {...rest}>
      {children}
    </TreatmentProvider>
  );
}

/*
  The way back to a visit's record from the chart it sent the reader to: the
  record's sheet has a button to the tooth chart, and the chart had no button
  back — the doctor recorded the filling and then had to find the visit again.
*/
function BackToRecord({ tab }: { tab: string }) {
  const { t } = useI18n();
  const store = useOptionalTreatmentStore();
  if (!store?.returnTo || tab === "overview") return null;
  const { appointmentId } = store.returnTo;
  return (
    <div className="mt-3" data-back-to-record>
      <button
        type="button"
        onClick={() => {
          store.goTab("overview");
          store.openSheet(appointmentId);
        }}
        className="inline-flex min-h-11 touch-manipulation items-center gap-1.5 rounded-full border border-line-strong bg-surface px-4 text-[0.875rem] font-semibold text-ink-900 hover:bg-sunken"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
        {t.treatment.backToRecord}
      </button>
    </div>
  );
}

/* The face chart's store, for a clinic that has it — above the tabs, for the same reasons. */
function MaybeFace({
  slug,
  patientId,
  face,
  renderedAt,
  children,
}: {
  slug: string;
  patientId: string;
  face: FaceTabData | null | undefined;
  renderedAt: number;
  children: React.ReactNode;
}) {
  if (!face) return <>{children}</>;
  return (
    <FaceProvider slug={slug} patientId={patientId} data={face} renderedAt={renderedAt}>
      {children}
    </FaceProvider>
  );
}

export type NoteRow = {
  id: string;
  body: string;
  category_id: string | null;
  created_at: string;
  edited_at: string | null;
  author: string | null;
  edited_by_name: string | null;
  audio_path: string | null;
  audio_mime: string | null;
  audio_seconds: number | null;
  /** 1 means written once and never changed. */
  version_count: number;
  /** The visit this note is about, when it is about one. */
  appointment_id: string | null;
  appointment_starts_at: string | null;
  appointment_service: string | null;
  appointment_service_ar: string | null;
};

/** A visit a note can be filed against. */
export type NoteVisit = {
  id: string;
  starts_at: string;
  status: string;
  service_name: string | null;
  service_name_ar: string | null;
  doctor_name: string | null;
};

export type NoteCategoryRow = {
  id: string;
  key: string | null;
  name: string;
  name_ar: string | null;
  color: string;
  is_system: boolean;
  active: boolean;
  sort: number;
};

type Patient = {
  id: string;
  full_name: string;
  phone_e164: string | null;
  secondary_phone_e164: string | null;
  extra_phones: string[];
  birth_date: string | null;
  gender: string | null;
  tags: string[];
  source: string;
  status: string;
  notes_summary: string;
  /** Muted from every automation and campaign. Staff can still message them. */
  automation_opt_out: boolean;
  custom_fields: Record<string, unknown>;
  insurer_id: string | null;
  insurance_no: string;
  /** Where they came from (0128), and who referred them. */
  referral_source: string | null;
  referral_note: string | null;
  insurance_valid_until: string | null;
  /** The same date as text, yyyy-MM-dd — what every comparison and input uses. */
  cover_until: string | null;
  created_at: string;
  /** The clinic's number for them: on paper folders, and the Patient ID an x-ray machine is given. */
  file_no: number | null;
  /** Who typed them in or imported them; null for WhatsApp, the booking link and the AI. */
  added_by: AddedBy | null;
  /** Conditions, allergies and medicines, as stored — read through readHistory. */
  medical_history: unknown;
};

export type PatientFileRow = {
  id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  kind: string;
  created_at: string;
  teeth?: string[];
  /** What a dental picture shows — panoramic, bitewing… (lib/imaging/kinds FILE_VIEWS). */
  view?: string | null;
  /** The picture this is an edited copy of. */
  edited_from?: string | null;
  /** The visit it was added at, from the visit's record (0109). */
  appointment_id?: string | null;
  /** The machine that sent it, when one did. */
  device_name?: string | null;
  /** A DICOM study kept with its originals; what the row shows is the preview. */
  dicom?: { modality: string | null; instances: number } | null;
};

/**
 * One of the clinic's own field definitions. `source_column` names a real column
 * on `patients` — those already have their own input above, so this form only
 * renders the ones that live in `custom_fields`.
 */
type FieldDef = {
  id: string;
  key: string;
  label: string;
  label_ar: string | null;
  field_type: string;
  options: string[];
  is_required: boolean;
  storage_key: string | null;
  source_column: string | null;
};

const storageKeyOf = (d: FieldDef) => d.storage_key ?? d.key.replace(/^patient\./, "");

/*
  The header's action buttons, on a phone: full-width cells of a two-column
  grid whose labels may wrap to a second line and fill the row's height.

  They wrap because they may have to: at 320px an English "Book appointment"
  and its icon come close to half the screen, and a clinic's own vocabulary can
  make any of them longer. From a tablet up they are ordinary one-line buttons
  in a wrapping row.
*/


export function PatientProfile(props: {
  slug: string;
  tz: string;
  currency: string;
  balanceDue: number;
  /** The family the patient comes with (0127), or null. */
  family: Family | null;
  patient: Patient;
  notes: NoteRow[];
  /** Notes written elsewhere in the file, for the Notes tab. */
  noteFeed?: FeedItem[];
  noteCategories: NoteCategoryRow[];
  files: PatientFileRow[];
  appointments: (RowAppointment & { service_ids?: string[] } & Partial<VisitNow>)[];
  invoices: ({
    id: string;
    number: string;
    title: string;
    first_item: string | null;
    item_count: number;
    status: string;
    total: string;
    amount_paid: string;
    created_at: string;
    /** The visit it was raised for, when it was. */
    appointment_id?: string | null;
  } & PatientClaim)[];
  conversation: { id: string; msgs: { id: string; direction: string; sender_kind: string; body: string; msg_type: string; created_at: string }[] | null } | null;
  defs: FieldDef[];
  activity: { action: string; created_at: string; detail: Record<string, unknown>; actor: string | null }[];
  documents: DocumentListRow[];
  docTemplates: PickableTemplate[];
  canSendDocuments: boolean;
  /** The plan sends signing links (lib/plans `esign_remote`). */
  canSendDocLinks?: boolean;
  /*
    The sections this member may open, so the file offers no way into one they
    cannot. A tab, a button or a figure that leads somewhere forbidden is worse
    than no tab at all: it reads as a fault in the product rather than as a
    decision somebody made, and the person hits a redirect with no explanation.

    The server has already withheld the rows behind each of these — see the note
    on `caps` in page.tsx. This half is only about what the screen shows.
  */
  caps: {
    conversations: boolean;
    calendar: boolean;
    documents: boolean;
    invoices: boolean;
    exportPatient: boolean;
    /** Add or delete a note category — the clinic's list, not this patient's. */
    manageCategories: boolean;
    /** Write, send and repeat prescriptions. Reading them needs only the file. */
    prescriptions: boolean;
    /** Fold a duplicate file into this one. */
    merge: boolean;
    /**
     * The insurance card, the insurer in the header, the claims on this file.
     * Without it the page is handed no insurers, which hides all three.
     */
    insurance: boolean;
    /** "See all" on Recent activity, to the Activity log filtered to this patient (settings.audit). */
    activityLog: boolean;
  };
  prescriptions: PrescriptionRow[];
  /** Sick leaves, reports and referrals (0123), newest first. */
  letters: LetterRow[];
  /** The tab to open on, from `?tab=` — a notification's link, usually. */
  initialTab?: string;
  /** The clinic's country, so a new number defaults to the right dialling code. */
  country: CountryCode;
  /** The clinic's tag vocabulary — suggestions, and the colour each tag wears. */
  clinicTags: { name: string; color: string }[];
  /** Active insurance companies, with the clinic's terms. Empty for a clinic that only takes cash. */
  insurers: InsurerOption[];
  /** The clinic's today, yyyy-MM-dd — what "has this cover expired" is measured against. */
  today: string;
  /**
   * The dental chart, for a dental clinic or a medical centre with a dental
   * department: the saved chart, the doctors an entry can be performed by, and
   * whether this member may record on it. Null hides the tab.
   */
  dental?: DentalTabData | null;
  /** The face chart, for an aesthetic clinic (the `aesthetic` module). Null hides the tab. */
  face?: FaceTabData | null;
  /** The treatment record, for every clinic (0108): what each visit was, and what was done at it. */
  treatment?: TreatmentTabData | null;
  /** The Files hub: the clinic's machines, requests waiting, results that look like this patient's. */
  filesHub?: FilesHub | null;
  /** When the server rendered this page — the chart store re-reads a page restored from history. */
  renderedAt: number;
}) {
  const { slug, tz, currency, caps } = props;
  const { t, locale } = useI18n();
  const router = useRouter();
  const { toast } = useToast();
  const [p, setP] = useState(props.patient);
  const [chosenTab, setTab] = useState(props.initialTab || "overview");

  /*
    Prescriptions are held here rather than read from props, so a new one or a
    resend shows the moment the action answers instead of after a reload. The
    props still win whenever the server sends a fresher list — the delivery
    watch refreshes it as a message goes from sending to read.
  */
  const [rxRows, setRxRows] = useState(props.prescriptions);
  useEffect(() => setRxRows(props.prescriptions), [props.prescriptions]);
  const upsertRx = (row: PrescriptionRow) =>
    setRxRows((prev) =>
      prev.some((r) => r.id === row.id) ? prev.map((r) => (r.id === row.id ? row : r)) : [row, ...prev]
    );
  const rxData = useComposerData(slug, props.patient.id, caps.prescriptions);
  // Letters are held the way prescriptions are, and their composer uses the same doctors.
  const [letterRows, setLetterRows] = useState(props.letters);
  useEffect(() => setLetterRows(props.letters), [props.letters]);
  const upsertLetter = (row: LetterRow) =>
    setLetterRows((prev) =>
      prev.some((r) => r.id === row.id) ? prev.map((r) => (r.id === row.id ? row : r)) : [row, ...prev]
    );
  const [letterComposer, setLetterComposer] = useState<{ draft: LetterDraft | null } | null>(null);
  const onLetterSaved = (row: LetterRow, warning: string | undefined, sent: boolean) => {
    upsertLetter(row);
    setLetterComposer(null);
    setTab("letters");
    const T = t.letters;
    if (warning === "no_phone") toast(T.savedNoPhone, "error");
    else if (warning === "wa_disconnected") toast(T.savedNotSent, "error");
    else if (warning) toast(T.pdfFailed, "error");
    else toast(sent ? T.sent : T.saved);
  };
  /*
    `from`: the visit's record the prescription was started from. It is then
    filed under that visit, and closing or sending it comes back to the record
    rather than leaving the doctor on the Prescriptions tab mid-visit.
  */
  const [composer, setComposer] = useState<{ draft: RxDraft | null; from?: { appointmentId: string | null } } | null>(null);
  const openComposer = (draft: RxDraft | null = null) => setComposer({ draft });
  // The visit's record sheet: which visit it is open on. Held here so the prescription can open over it and return.
  const [recordSheet, setRecordSheet] = useState<{ appointmentId: string | null } | undefined>(undefined);
  // The visit the Treatment card asked to see in full, in the Appointments tab.
  const [focusAppt, setFocusAppt] = useState<string | null>(null);
  const showAppointment = (id: string) => {
    setFocusAppt(id);
    setTab("appointments");
  };
  const prescribeFromRecord = (appointmentId: string | null, diagnosis: string) => {
    setRecordSheet(undefined);
    setComposer({ draft: diagnosis.trim() ? { diagnosis: diagnosis.trim() } : null, from: { appointmentId } });
  };
  const closeComposer = () => {
    const from = composer?.from;
    setComposer(null);
    if (from) setRecordSheet(from);
  };
  const onRxSaved = (row: PrescriptionRow, warning: string | undefined, sent: boolean) => {
    upsertRx(row);
    const from = composer?.from;
    setComposer(null);
    if (from) setRecordSheet(from);
    else setTab("prescriptions");
    const T = t.prescriptions;
    if (warning === "no_phone") toast(T.savedNoPhone, "error");
    else if (warning === "wa_disconnected") toast(T.savedNotSent, "error");
    else if (warning) toast(T.pdfFailed, "error");
    else toast(sent ? T.sent : T.saved);
  };
  const [menuOpen, setMenuOpen] = useState(false);
  /** The details form, on a phone: folded to what it holds until asked for (2026-11-28). */
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);

  const { patch, state } = useAutosave({
    url: `/api/c/${slug}/patients/${p.id}`,
    entityKey: `patient:${p.id}`,
    // Each custom field is sent on its own; two edited inside the debounce must
    // both arrive, not the second replacing the first.
    mergeKeys: ["custom_fields"],
    // The rest of the file saved; say which value did not, and why.
    onRejected: (rejected) => {
      for (const r of Object.values(rejected)) {
        if (r.error === "phone_taken") {
          const other = r.other as { full_name?: string } | undefined;
          toast(`${t.patients.phoneTaken}${other?.full_name ? ` — ${other.full_name}` : ""}`, "error");
        } else if (r.error === "invalid_phone") {
          toast(t.common.invalidPhone, "error");
        } else if (r.error === "invalid_national_id") {
          toast(t.patients.nationalIdInvalid, "error");
        } else if (r.error === "national_id_taken") {
          const other = r.other as { full_name?: string } | undefined;
          toast(`${t.patients.nationalIdTaken}${other?.full_name ? ` — ${other.full_name}` : ""}`, "error");
        } else {
          toast(t.common.genericError, "error");
        }
      }
    },
  });

  const set = (fields: Partial<Patient>) => {
    setP((prev) => ({ ...prev, ...fields }));
    patch(fields as Record<string, unknown>);
  };
  const setCustom = (key: string, value: unknown) => {
    setP((prev) => ({ ...prev, custom_fields: { ...prev.custom_fields, [key]: value } }));
    patch({ custom_fields: { [key]: value } });
  };

  /*
    The medical history, for a clinic without the dental chart: saved whole and
    at once rather than through the autosave, because its editor closes only on
    a save that landed. The server stamps who changed it, and its answer is
    what the card and the header show.
  */
  const medical = readHistory(p.medical_history);
  const saveMedical = async (h: MedicalHistory): Promise<boolean> => {
    try {
      const res = await fetch(`/api/c/${slug}/patients/${p.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ patch: { medical_history: h } }),
      });
      const j = (await res.json().catch(() => null)) as { patient?: { medical_history?: unknown } } | null;
      if (!res.ok || !j?.patient) throw new Error(`http_${res.status}`);
      setP((prev) => ({ ...prev, medical_history: j.patient!.medical_history }));
      return true;
    } catch {
      toast(t.common.genericError, "error");
      return false;
    }
  };

  /*
    The clinic can rename any field, including the built-in ones, so the labels
    on this form come from the definitions rather than from the dictionary. The
    dictionary is the fallback for a clinic that has not touched them.
  */
  const defLabel = (key: string, fallback: string) => {
    const d = props.defs.find((x) => x.key === key);
    if (!d) return fallback;
    return locale === "ar" ? d.label_ar || d.label : d.label;
  };
  // Fields backed by a real column already have their own input above, and the
  // national number has its own place beside the date of birth.
  const nationalIdDef = props.defs.find((d) => d.key === "patient.national_id") ?? null;
  const extraDefs = props.defs.filter((d) => !d.source_column && d !== nationalIdDef);
  const insurerName = props.insurers.find((i) => i.id === p.insurer_id)?.name ?? null;
  const cover = coverState(p.insurer_id, p.cover_until, props.today);

  const waLink = p.phone_e164 ? `https://wa.me/${p.phone_e164.replace("+", "")}` : null;

  /*
    Messaging from inside the platform, as opposed to the wa.me link beside it.
    The difference is not cosmetic: a message sent here is queued through the
    sending rails — the daily cap, the quiet-hours window, the delivery receipt —
    and every colleague can see it on the thread afterwards. One sent from the
    phone is invisible to all of that.

    The thread need not exist yet; the action creates it. That is the whole point
    of the button.
  */
  const [opening, startOpening] = useTransition();
  /** The family member a patient with no number of their own is reached through (0127). */
  const familyContact = props.family?.members.find((m) => m.isContact && m.phone && m.id !== p.id) ?? null;
  const openThread = () => {
    // No number of their own: their family contact's thread, if they have one.
    if (!p.phone_e164 && !familyContact) return toast(t.patients.messageNoPhone, "error");
    startOpening(async () => {
      const r = await openConversationAction(slug, p.id);
      if (r.id) router.push(`/c/${slug}/conversations?open=${r.id}`);
      else toast(r.error === "no_phone" ? t.patients.messageNoPhone : t.patients.messageFailed, "error");
    });
  };
  /*
    The visit going on now: today, arrived and not yet finished. While there is
    one, the file says so over its tabs, and what is written in it is filed
    under that visit — a note, a prescription.
  */
  const visitNow =
    (props.appointments.find(
      (a) =>
        ["scheduled", "confirmed", "pending_approval"].includes(a.status) &&
        !!(a.arrived_at || a.seated_at) &&
        DateTime.fromISO(a.starts_at).setZone(tz).toISODate() === props.today
    ) as (VisitNow & { id: string }) | undefined) ?? null;
  const upcoming = props.appointments.find(
    (a) => new Date(a.starts_at) > new Date() && !["cancelled", "no_show"].includes(a.status)
  );

  /*
    Overview, Notes and Files are the patient record itself and have no section
    of their own to be denied. The other four are windows onto sections that a
    member may not hold, so each one asks first. `filter(Boolean)` rather than
    four ternaries inside the array, so the order above still reads as the order
    on screen.
  */
  const tabs = [
    { key: "overview", label: t.patients.tabs.overview },
    { key: "notes", label: t.patients.tabs.notes, count: props.notes.length },
    /* Beside Notes: a prescription is written at the same moment, by the same
       person. Shown to anyone who can read the file once there is something
       in it, and to anyone who may write one before there is. */
    (caps.prescriptions || rxRows.length > 0) && {
      key: "prescriptions",
      label: t.patients.tabs.prescriptions,
      count: rxRows.length,
    },
    // Beside them: the sick leave, report or referral written at the same moment.
    (caps.prescriptions || letterRows.length > 0) && {
      key: "letters",
      label: t.patients.tabs.letters,
      count: letterRows.length,
    },
    // The doctor's side of the file, beside the prescriptions: the tooth chart, for a dental clinic.
    props.dental && { key: "dental", label: t.dental.tab },
    // And the face, for an aesthetic clinic.
    props.face && { key: "face", label: t.face.tab },
    caps.calendar && {
      key: "appointments",
      label: t.patients.tabs.appointments,
      count: props.appointments.length,
    },
    { key: "files", label: t.patients.tabs.files, count: props.files.length },
    // Between Files and Invoices, as specified: a signed form belongs with the
    // patient's other paperwork, not filed away under billing.
    caps.documents && {
      key: "documents",
      label: t.patients.tabs.documents,
      count: props.documents.length,
    },
    caps.invoices && {
      key: "invoices",
      label: t.patients.tabs.invoices,
      count: props.invoices.length,
    },
    caps.conversations && { key: "conversation", label: t.patients.tabs.conversation },
  ].filter(Boolean) as { key: string; label: string; count?: number }[];
  // `?tab=` is only a request: a tab this member cannot see opens the overview.
  const tab = tabs.some((x) => x.key === chosenTab) ? chosenTab : "overview";

  /*
    The cover's actions, in the order this member reaches for them: for a
    doctor the prescription first, for the desk the booking. The first is the
    one solid tile; the rest are quiet, so the cover has one thing to press.
  */
  const coverActions: { key: string; render: (cls: string) => React.ReactNode }[] = [];
  const icon = COVER_ICON;
  if (caps.prescriptions) {
    // Hovering starts loading the medicine list, in case the press beats the idle prefetch.
    coverActions.push({
      key: "rx",
      render: (cls) => (
        <button type="button" className={cls} onClick={() => openComposer()} onPointerEnter={() => void rxData.load()}>
          <Pill className={icon} />
          {t.prescriptions.quickAction}
        </button>
      ),
    });
  }
  if (caps.calendar) {
    coverActions.push({
      key: "book",
      render: (cls) => (
        <Link href={`/c/${slug}/calendar?patient=${p.id}`} className={cls}>
          <CalendarPlus className={icon} />
          {t.patients.bookAppointment}
        </Link>
      ),
    });
  }
  if (caps.prescriptions) {
    coverActions.push({
      key: "letter",
      render: (cls) => (
        <button type="button" className={cls} onClick={() => setLetterComposer({ draft: null })} onPointerEnter={() => void rxData.load()} data-letter-new>
          <FileSignature className={icon} />
          {t.letters.quickAction}
        </button>
      ),
    });
  }
  // Sending through the platform is the Conversations section; the tel: link is not, and stays.
  if ((p.phone_e164 || familyContact) && caps.conversations) {
    coverActions.push({
      key: "message",
      render: (cls) => (
        <button type="button" className={cls} onClick={openThread} disabled={opening} data-header-message>
          <MessageCircle className={icon} />
          {t.patients.message}
        </button>
      ),
    });
  }
  /* The patient's own WhatsApp, for someone with no inbox to send from; beside Message it read as a second WhatsApp button (11-08), so it is in ⋯ then. */
  if (waLink && !caps.conversations) {
    coverActions.push({
      key: "wa",
      render: (cls) => (
        <a href={waLink} target="_blank" rel="noreferrer" className={cls}>
          <ExternalLink className={icon} />
          {t.patients.whatsappOpen}
        </a>
      ),
    });
  }
  if (p.phone_e164) {
    coverActions.push({
      key: "call",
      render: (cls) => (
        <a href={`tel:${p.phone_e164}`} className={cls}>
          <PhoneIcon className={icon} />
          {t.patients.call}
        </a>
      ),
    });
  }
  if (caps.invoices) {
    coverActions.push({
      key: "invoice",
      render: (cls) => (
        <Link href={`/c/${slug}/invoices/new?patient=${p.id}`} className={cls}>
          <ReceiptText className={icon} />
          {t.patients.createInvoice}
        </Link>
      ),
    });
  }
  const age = ageOn(p.birth_date ? String(p.birth_date).slice(0, 10) : null, props.today);

  return (
    <MaybeDental slug={slug} patientId={p.id} dental={props.dental} files={props.files} renderedAt={props.renderedAt}>
    <MaybeFace slug={slug} patientId={p.id} face={props.face} renderedAt={props.renderedAt}>
    <MaybeTreatment
      slug={slug}
      patientId={p.id}
      tz={tz}
      treatment={props.treatment}
      visits={props.appointments}
      feed={props.noteFeed ?? []}
      prescriptions={rxRows}
      files={props.files}
      sheet={recordSheet}
      onSheet={setRecordSheet}
      onPrescribe={caps.prescriptions ? prescribeFromRecord : undefined}
      onVisitStarted={() => router.refresh()}
      onShowAppointment={caps.calendar ? showAppointment : undefined}
      renderedAt={props.renderedAt}
      onTab={setTab}
    >
      {/*
        The patient's cover (2026-11-28). Yamen: the file on a phone "is not
        looking the best, and the colours are not coordinated, especially in
        the light view" — six buttons in two styles under a plain header, the
        same grey as the page behind them. Now who this is and what can be done
        for them sit on the navy the front page's welcome wears, and the record
        below stays on white cards: one dark thing, then the paper. The actions
        are one style, the first of them solid for what this member came to do.
      */}
      <section
        className="cover-art relative isolate mb-5 rounded-card px-4 pb-4 pt-4 text-white ring-1 ring-white/5 sm:px-6 sm:pb-5 sm:pt-5"
        data-patient-cover
      >
        <div className="flex items-start gap-3.5 pe-10 sm:gap-4">
          {/* White on the navy, not the list's grey disc; a lead keeps its amber. */}
          <Avatar
            name={p.full_name}
            size={56}
            color={p.status === "lead" ? "var(--color-st-pending-soft)" : "rgb(255 255 255 / 0.12)"}
            ink={p.status === "lead" ? "var(--color-st-pending)" : "#ffffff"}
          />
          <div className="min-w-0 flex-1">
            <input
              className="w-full min-w-0 rounded-md border border-transparent bg-transparent font-display text-[1.375rem] font-bold leading-tight tracking-tight text-white outline-none transition-colors hover:border-white/20 focus:border-white/40 focus:bg-white/10 sm:text-[1.625rem]"
              value={p.full_name}
              onChange={(e) => set({ full_name: e.target.value })}
              aria-label={t.patients.fullName}
            />
            {/* Who, in two short lines: the file and the age, then how they are reached. */}
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[0.8125rem] text-white/70 empty:hidden [&>*+*]:before:me-2 [&>*+*]:before:text-white/35 [&>*+*]:before:content-['·']">
              {p.file_no != null && (
                <span className="font-semibold text-white tnum" data-file-no={p.file_no}>
                  {t.devices.fileNo.replace("{n}", String(p.file_no))}
                </span>
              )}
              {age !== null && <span className="tnum">{t.family.age.replace("{n}", String(age))}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 text-[0.8125rem] text-white/70 empty:hidden">
              {p.phone_e164 && <span className="num tnum">{formatPhone(p.phone_e164)}</span>}
              {/* No number of their own: whose number they are reached on (0127). */}
              {!p.phone_e164 && familyContact && (
                <span data-header-reach>{t.family.viaContact.replace("{name}", familyContact.name)}</span>
              )}
              {p.secondary_phone_e164 && <span className="num tnum text-white/55">{formatPhone(p.secondary_phone_e164)}</span>}
              {p.extra_phones?.map((ph) => (
                <span key={ph} className="num tnum text-white/55">{formatPhone(ph)}</span>
              ))}
            </div>
            {/*
              What must be known before anything is done — the allergy, in solid
              red — then who covers them and how the clinic treats them. Light
              chips on the navy, like labels on a folder.
            */}
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 empty:hidden" data-cover-flags>
              <MedicalAlerts history={medical} onDark />
              <SaveIndicator state={state} tone="dark" />
              {insurerName && (
                <Badge status={cover === "expired" ? "danger" : cover === "expiring" ? "pending" : "brand"}>
                  {cover === "expired" || cover === "expiring" ? <ShieldAlert className="h-3 w-3" /> : <ShieldCheck className="h-3 w-3" />}
                  {insurerName}
                  {cover === "expired" ? ` · ${t.insurers.card.expiredShort}` : ""}
                </Badge>
              )}
              {p.status === "lead" && <Badge status="pending">{t.patients.statusLead}</Badge>}
              {p.status === "archived" && <Badge status="cancelled">{t.patients.statusArchived}</Badge>}
              {/* Said here, so whoever wonders why this patient got no reminder sees it at once. */}
              {p.automation_opt_out && (
                <Badge status="neutral">
                  <BellOff className="h-3 w-3" />
                  {t.patients.automations.muted}
                </Badge>
              )}
            </div>
            <TagsRow
              slug={slug}
              patientId={p.id}
              tags={p.tags}
              known={props.clinicTags}
              onChange={(tags) => setP((prev) => ({ ...prev, tags }))}
              onDark
            />
          </div>
        </div>

        {/*
          Tiles on a phone, three to a row (two when there are four), each an
          icon over its name and a thumb tall; a row of pills from a tablet up.
        */}
        <div
          className={`mt-4 grid gap-2 sm:flex sm:flex-wrap sm:items-center ${coverActions.length === 4 || coverActions.length === 2 ? "grid-cols-2" : "grid-cols-3"}`}
          data-cover-actions={coverActions.length}
        >
          {coverActions.map((x, i) => (
            <Fragment key={x.key}>{x.render(i === 0 ? COVER_LEAD : COVER_QUIET)}</Fragment>
          ))}
        </div>
        {/* The ⋯ menu, in the cover's corner: a child of the cover, not of the row of actions. */}
        <div className="absolute end-2 top-2 sm:end-3 sm:top-3">
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label={t.common.actions}
              className="grid h-10 w-10 touch-manipulation place-items-center rounded-full text-white/80 transition-colors hover:bg-white/10 hover:text-white"
            >
              <MoreVertical className="h-4.5 w-4.5" />
            </button>
            {menuOpen && (
              <div className="absolute end-0 top-10 z-30 w-52 rounded-card border border-line bg-surface p-1.5 text-ink-900 shadow-pop animate-fade-up" data-cover-menu>
                {waLink && caps.conversations && (
                  <a
                    href={waLink}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm hover:bg-ink-900/4"
                    data-menu-wa
                  >
                    <ExternalLink className="h-4 w-4 text-ink-400" />
                    {t.patients.whatsappOpen}
                  </a>
                )}
                {caps.merge && (
                  <button
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm hover:bg-ink-900/4"
                    onClick={() => {
                      setMenuOpen(false);
                      setMergeOpen(true);
                    }}
                  >
                    <Merge className="h-4 w-4 text-ink-400" />
                    {t.patients.merge.button}
                  </button>
                )}
                {/*
                  A plain link, not a fetch. The PDF is built by the worker and
                  streamed back with a Content-Disposition; letting the browser
                  own the download means it lands in the downloads folder like
                  every other file, and a slow render shows the browser's own
                  progress rather than a button that looks stuck.
                */}
                {caps.exportPatient && (
                  <a
                    href={`/api/c/${slug}/patients/${p.id}/export`}
                    onClick={() => setMenuOpen(false)}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm hover:bg-ink-900/4"
                  >
                    <Download className="h-4 w-4 text-ink-400" />
                    {t.patients.exportFile}
                  </a>
                )}
                <button
                  className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-danger hover:bg-danger-soft"
                  onClick={() => {
                    setMenuOpen(false);
                    setArchiveOpen(true);
                  }}
                >
                  <Archive className="h-4 w-4" />
                  {p.status === "archived" ? t.patients.restore : t.patients.archive}
                </button>
              </div>
            )}
          </div>
      </section>

      {visitNow && (
        <VisitBanner key={visitNow.id} slug={slug} tz={tz} patientId={p.id} visit={visitNow} patientName={p.full_name} canFlow={caps.calendar} />
      )}
      <Tabs tabs={tabs} active={tab} onChange={setTab} />
      <BackToRecord tab={tab} />

      <div className="mt-5">
        {/*
          Two columns on a desktop; one on a phone, in the order the file is
          read rather than the order it is typed. The columns used to stack
          whole, so a doctor at the chair scrolled past the entire edit form
          before reaching the medical history, and reception scrolled past it
          to find what the patient owes and when they are next in. Below lg the
          columns dissolve (`contents`) and each card takes its place by
          `order`: medical, the pinned summary, money, next visit, then the
          details to edit, then the rest.
        */}
        {tab === "overview" && (
          /*
            A container (2026-12-02): three columns when the file itself has the
            room, not when the screen does — the side menu open on a 1024px screen
            left the side column 229px and its cards ran off the page. Nothing in
            the overview draws a fixed layer of its own (its sheets and dialogs
            are portalled), so the container's layout containment is safe here.
          */
          <div className="@container">
          <div className="grid gap-4 @4xl:grid-cols-3" data-overview>
            <div className="grid gap-4 @max-4xl:contents @4xl:col-span-2">
              {/* What has been done, visit by visit, and the way in to record today's: first (Yamen, 2026-11-15). */}
              <TreatmentCard className="@max-4xl:order-1" currentVisitId={visitNow?.id ?? null} />
              {/* The medical history, for every clinic; its alerts head the file, above the tabs, whatever is first here. */}
              <div className="@max-4xl:order-1">
                <PatientMedical tz={tz} history={medical} onSave={saveMedical} />
              </div>
              <Card className="p-4 @max-4xl:order-5 sm:p-5" data-details={detailsOpen ? "open" : "folded"}>
                <div className="mb-3 flex items-center justify-between gap-2 sm:mb-4">
                  <h3 className="text-[0.9375rem] font-semibold">{t.patients.overview.details}</h3>
                  {/* On a phone the form folds behind this: the doctor reads the file far more than they edit it. */}
                  <Button variant="ghost" size="sm" className="sm:hidden" onClick={() => setDetailsOpen((v) => !v)} aria-expanded={detailsOpen} data-details-toggle>
                    {detailsOpen ? t.common.done : t.patients.overview.editDetails}
                  </Button>
                </div>
                {/*
                  Folded, on a phone: what the form holds, read — not seven empty
                  boxes to scroll past (2026-11-28). The form is a tap away.
                */}
                {!detailsOpen && (
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:hidden" data-details-summary>
                    {[
                      [defLabel("patient.phone", t.patients.phone), p.phone_e164 ? <span className="num tnum">{formatPhone(p.phone_e164)}</span> : null],
                      [defLabel("patient.birth_date", t.patients.birthDate), p.birth_date ? `${fmtDateOnly(String(p.birth_date).slice(0, 10), locale)}${age !== null ? ` · ${t.family.age.replace("{n}", String(age))}` : ""}` : null],
                      [defLabel("patient.gender", t.patients.gender), p.gender === "male" ? t.patients.male : p.gender === "female" ? t.patients.female : null],
                      ...(nationalIdDef
                        ? [[locale === "ar" ? nationalIdDef.label_ar || nationalIdDef.label : nationalIdDef.label, String(p.custom_fields?.[storageKeyOf(nationalIdDef)] ?? "") || null] as const]
                        : []),
                      [t.referral.label, p.referral_source ? [(t.referral.sources as Record<string, string>)[p.referral_source], p.referral_note].filter(Boolean).join(" · ") : null],
                    ].map(([label, value], i) => (
                      <div key={i} className="min-w-0">
                        <dt className="text-[0.75rem] font-medium text-ink-500">{label}</dt>
                        <dd className={`mt-0.5 truncate ${value ? "font-medium text-ink-900" : "text-ink-400"}`}>{value ?? "—"}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <div className={detailsOpen ? "" : "max-sm:hidden"}>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label={defLabel("patient.phone", t.patients.phone)}>
                    <PhoneInput
                      value={p.phone_e164}
                      defaultCountry={props.country}
                      onChange={(v) => patch({ phone_e164: v })}
                    />
                  </Field>
                  <Field label={t.patients.secondaryPhone}>
                    <PhoneInput
                      value={p.secondary_phone_e164}
                      defaultCountry={props.country}
                      onChange={(v) => patch({ secondary_phone_e164: v })}
                    />
                  </Field>
                  <Field label={defLabel("patient.birth_date", t.patients.birthDate)}>
                    <Input
                      type="date"
                      defaultValue={p.birth_date?.slice(0, 10) ?? ""}
                      onChange={(e) => patch({ birth_date: e.target.value })}
                    />
                  </Field>
                  <Field label={defLabel("patient.gender", t.patients.gender)}>
                    <Select
                      value={p.gender ?? ""}
                      onChange={(e) => set({ gender: e.target.value || null })}
                    >
                      <option value="">—</option>
                      <option value="male">{t.patients.male}</option>
                      <option value="female">{t.patients.female}</option>
                    </Select>
                  </Field>
                  {/*
                    The national number, beside the other things that identify
                    the person rather than among the clinic's extra fields: it is
                    what an insurer, and Hakeem, match them on. Still the clinic's
                    own field definition — renamed or hidden in settings, it is
                    renamed or hidden here — and saved where it always was; the
                    server checks it (see the patient route).
                  */}
                  {nationalIdDef && (
                    <Field label={locale === "ar" ? nationalIdDef.label_ar || nationalIdDef.label : nationalIdDef.label}>
                      <Input
                        dir="ltr"
                        inputMode="numeric"
                        defaultValue={String(p.custom_fields?.[storageKeyOf(nationalIdDef)] ?? "")}
                        onChange={(e) => setCustom(storageKeyOf(nationalIdDef), e.target.value)}
                      />
                    </Field>
                  )}
                  {/* Where they came from (0128) — counted on the Patients report. */}
                  <ReferralPicker
                    source={p.referral_source}
                    note={p.referral_note}
                    onSource={(v) => set({ referral_source: v })}
                    onNote={(v) => patch({ referral_note: v })}
                  />
                </div>
                {extraDefs.length > 0 && (
                  <>
                    <h4 className="mb-3 mt-6 text-[0.8125rem] font-semibold text-ink-500">
                      {t.patients.overview.customFields}
                    </h4>
                    <div className="grid gap-4 sm:grid-cols-2">
                      {extraDefs.map((d) => {
                        const label = locale === "ar" ? d.label_ar || d.label : d.label;
                        const sk = storageKeyOf(d);
                        const val = p.custom_fields?.[sk];
                        if (d.field_type === "select") {
                          return (
                            <Field key={d.id} label={label} required={d.is_required}>
                              <Select
                                value={String(val ?? "")}
                                onChange={(e) => setCustom(sk, e.target.value)}
                              >
                                <option value="">—</option>
                                {(d.options ?? []).map((o) => (
                                  <option key={o} value={o}>
                                    {o}
                                  </option>
                                ))}
                              </Select>
                            </Field>
                          );
                        }
                        if (d.field_type === "checkbox") {
                          return (
                            <Field key={d.id} label={label} required={d.is_required}>
                              <Select
                                value={val === true ? "yes" : val === false ? "no" : ""}
                                onChange={(e) =>
                                  setCustom(sk, e.target.value === "" ? null : e.target.value === "yes")
                                }
                              >
                                <option value="">—</option>
                                <option value="yes">{t.common.yes}</option>
                                <option value="no">{t.common.no}</option>
                              </Select>
                            </Field>
                          );
                        }
                        if (d.field_type === "longtext") {
                          return (
                            <Field key={d.id} label={label} required={d.is_required}>
                              <Textarea
                                defaultValue={String(val ?? "")}
                                className="min-h-20"
                                onChange={(e) => setCustom(sk, e.target.value)}
                              />
                            </Field>
                          );
                        }
                        return (
                          <Field key={d.id} label={label} required={d.is_required}>
                            <Input
                              type={
                                d.field_type === "number"
                                  ? "number"
                                  : d.field_type === "date"
                                    ? "date"
                                    : d.field_type === "email"
                                      ? "email"
                                      : "text"
                              }
                              dir={d.field_type === "phone" || d.field_type === "email" ? "ltr" : undefined}
                              defaultValue={String(val ?? "")}
                              onChange={(e) => setCustom(sk, e.target.value)}
                            />
                          </Field>
                        );
                      })}
                    </div>
                  </>
                )}
                </div>
                {/*
                  Who opened this file, by name and job — the doctor or the
                  receptionist — rather than "staff". The source is still what
                  it says for a patient no person typed in: WhatsApp, the
                  booking link, the AI receptionist.

                  Here at the foot of the details, not under the patient's
                  name: the header is what the desk reads every time the file
                  opens, and who typed the patient in is not part of that
                  (Yamen, 2026-10-13).
                */}
                <p className="mt-4 border-t border-line pt-3 text-[0.75rem] text-ink-500 sm:mt-5" data-added-by={p.added_by ? "person" : p.source}>
                  {p.added_by
                    ? (p.source === "import" ? t.patients.importedBy : t.patients.addedBy).replace("{name}", addedByLabel(p.added_by, t))
                    : (t.patients.sources as Record<string, string>)[p.source] ?? p.source}{" "}
                  · {fmtDate(p.created_at, tz, locale)}
                </p>
              </Card>
              {/*
                Insurance has a card of its own. Hidden entirely until the clinic
                has added a company — a self-paying practice should not be asked
                about insurance on every file.
              */}
              {props.insurers.length > 0 && (
                <div className="@max-4xl:order-6">
                <InsuranceCard
                  slug={slug}
                  patientId={p.id}
                  currency={currency}
                  today={props.today}
                  insurerId={p.insurer_id}
                  insuranceNo={p.insurance_no}
                  coverUntil={p.cover_until}
                  insurers={props.insurers}
                  cardFiles={props.files.filter((f) => f.kind === "insurance_card")}
                  claims={caps.insurance && caps.invoices ? props.invoices.filter((i) => i.claim_status && i.claim_status !== "none") : null}
                  onInsurer={(id) => set({ insurer_id: id })}
                  onPolicy={(v) => patch({ insurance_no: v })}
                  onValidUntil={(v) => {
                    setP((prev) => ({ ...prev, cover_until: v || null }));
                    patch({ insurance_valid_until: v });
                  }}
                />
                </div>
              )}
              <Card className="p-4 @max-4xl:order-2 sm:p-5">
                <h3 className="mb-3 text-[0.9375rem] font-semibold text-ink-900">{t.patients.overview.summary}</h3>
                <Textarea
                  defaultValue={p.notes_summary}
                  placeholder={t.patients.overview.summaryPlaceholder}
                  className="min-h-20 sm:min-h-28"
                  onChange={(e) => patch({ notes_summary: e.target.value })}
                />
              </Card>
            </div>
            <div className="grid content-start gap-4 @max-4xl:contents">
              {/*
                One switch covering every automation and every campaign.

                In the sidebar rather than among the fields on the left, because
                it is not a fact about the patient — it is an instruction about
                how the clinic behaves towards them, and it belongs beside the
                other things this column says about their standing.

                The switch reads "messages are on", not "muted", so it sits
                coloured for the overwhelming majority of patients and turning it
                off is what greys it out. Stored the other way round —
                `automation_opt_out` — because the *row* has to default to
                sending, and a column that defaults to false is the only way to
                get that from a plain `add column`. So the inversion lives here,
                on the one control, rather than in the schema and every query
                that reads it.
              */}
              <Card className="p-4 @max-4xl:order-7 sm:p-5">
                <div className="flex items-start gap-3">
                  <Toggle
                    checked={!p.automation_opt_out}
                    label={t.patients.automations.title}
                    onChange={(v) => set({ automation_opt_out: !v })}
                  />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[0.9375rem] font-semibold text-ink-900">
                      {t.patients.automations.title}
                    </h3>
                    <p className="mt-1 text-[0.8125rem] text-ink-500">
                      {p.automation_opt_out
                        ? t.patients.automations.offHint
                        : t.patients.automations.onHint}
                    </p>
                  </div>
                </div>
              </Card>
              {/*
                What they owe and when they are next in, one card with a line
                each (2026-11-28) — they were two boxes saying one short thing
                apiece. What is owed is an Invoices figure, and the whole
                reason a clinic withholds that section is so that it is not on
                screen: without it the line is left out, never drawn as zero.
              */}
              {(caps.invoices || caps.calendar) && (
                <Card className="@max-4xl:order-3">
                  <div className="divide-y divide-line" data-glance>
                    {caps.invoices && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3.5 sm:px-5" data-glance-balance>
                        <div className="min-w-0 flex-1">
                          <h3 className="text-[0.75rem] font-semibold text-ink-500">{t.patients.overview.balanceDue}</h3>
                          <div className={`mt-0.5 text-xl font-bold tnum ${props.balanceDue > 0 ? "text-st-pending" : "text-ink-900"}`}>
                            {fmtMoney(props.balanceDue, currency, locale)}
                          </div>
                        </div>
                        {/* Paid off over the visits: what the patient hands over goes on the oldest invoices first. */}
                        {/* Always mounted: it hides itself at nothing owed, and stays to offer the receipt of what it settled. */}
                        <div className="empty:hidden">
                          <TakePayment slug={slug} patientId={p.id} balance={props.balanceDue} currency={currency} tz={tz} />
                        </div>
                      </div>
                    )}
                    {caps.calendar && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3.5 sm:px-5" data-glance-next>
                        <div className="min-w-0 flex-1">
                          <h3 className="text-[0.75rem] font-semibold text-ink-500">{t.patients.overview.upcoming}</h3>
                          {upcoming ? (
                            <div className="mt-0.5">
                              <div className="text-sm font-semibold text-ink-900">
                                {(locale === "ar" ? upcoming.service_name_ar : null) || upcoming.service_name || "—"}
                              </div>
                              <div className="text-[0.8125rem] text-ink-500">
                                {fmtDateTime(upcoming.starts_at, tz, locale)}
                                {upcoming.doctor_name ? ` · ${upcoming.doctor_name}` : ""}
                              </div>
                            </div>
                          ) : (
                            <p className="mt-0.5 text-sm text-ink-500">{t.patients.overview.noUpcoming}</p>
                          )}
                        </div>
                        {/* Nothing booked is the moment to book — here, where it is noticed. */}
                        {!upcoming && (
                          <Link href={`/c/${slug}/calendar?patient=${p.id}`} className={buttonClass({ variant: "soft", size: "sm" })} data-upcoming-book>
                            <CalendarPlus className="h-4 w-4" />
                            {t.patients.bookAppointment}
                          </Link>
                        )}
                      </div>
                    )}
                  </div>
                </Card>
              )}
              {/* Who they come with (0127): booked, reached and paid for together. */}
              <FamilyCard
                className="@max-4xl:order-4"
                slug={slug}
                patientId={p.id}
                patientName={p.full_name}
                family={props.family}
                tz={tz}
                today={props.today}
                currency={currency}
                canBook={caps.calendar}
                canPay={caps.invoices}
              />
              <Card className="p-4 @max-4xl:order-8 sm:p-5">
                <div className="mb-2.5 flex items-baseline justify-between gap-3">
                  <h3 className="text-[0.9375rem] font-semibold text-ink-900">
                    {t.patients.overview.recentActivity}
                  </h3>
                  {caps.activityLog && (
                    <Link
                      href={`/c/${slug}/settings/activity?patient=${p.id}`}
                      className="shrink-0 text-[0.8125rem] font-medium text-brand-700 underline-offset-2 hover:underline"
                      data-activity-see-all
                    >
                      {t.activityLog.seeAll}
                    </Link>
                  )}
                </div>
                {props.activity.length === 0 ? (
                  <p className="text-sm text-ink-400">{t.patients.overview.noActivity}</p>
                ) : (
                  <ul className="grid gap-2.5 text-[0.8125rem]" data-activity>
                    {foldActivity(props.activity, 8).map((a, i) => (
                      <li key={i} className="flex justify-between gap-3">
                        <span className="min-w-0">
                          <span className="block truncate text-ink-700">
                            {t.patients.overview.activity[a.key]}
                            {a.count > 1 && (
                              <span className="ms-1.5 text-ink-400 tnum">{t.patients.overview.activity.times.replace("{n}", String(a.count))}</span>
                            )}
                          </span>
                          {a.actor && <span className="block truncate text-[0.75rem] text-ink-400">{a.actor}</span>}
                        </span>
                        <span className="shrink-0 text-[0.75rem] text-ink-400" suppressHydrationWarning>
                          {fmtRelative(a.at, locale)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          </div>
          </div>
        )}

        {tab === "notes" && (
          <NotesTab
            slug={slug}
            patientId={p.id}
            currentVisitId={visitNow?.id ?? null}
            notes={props.notes}
            categories={props.noteCategories}
            /*
              The appointments already loaded for the tab beside this one. A
              note is filed against a visit the patient actually has, so the
              same list serves both.
            */
            visits={props.appointments}
            tz={tz}
            canManageCategories={caps.manageCategories}
            feed={props.noteFeed ?? []}
            summary={p.notes_summary}
            tabKeys={tabs.map((x) => x.key)}
            onTab={setTab}
          />
        )}
        {tab === "prescriptions" && (
          <PrescriptionsTab
            slug={slug}
            rows={rxRows}
            tz={tz}
            canWrite={caps.prescriptions}
            hasPhone={!!p.phone_e164}
            onNew={() => openComposer()}
            onRepeat={(r) =>
              openComposer({
                locale: r.locale,
                diagnosis: r.diagnosis,
                items: r.items,
                doctorMemberId: r.doctor_member_id,
              })
            }
            onUpdated={upsertRx}
          />
        )}
        {tab === "letters" && (
          <LettersTab
            slug={slug}
            rows={letterRows}
            tz={tz}
            canWrite={caps.prescriptions}
            hasPhone={!!p.phone_e164}
            onNew={() => setLetterComposer({ draft: null })}
            onAgain={(r) =>
              setLetterComposer({
                draft: {
                  kind: r.kind,
                  locale: r.locale,
                  diagnosis: r.diagnosis,
                  body: r.body,
                  addressee: r.addressee,
                  leaveDays: r.leave_days,
                  urgent: r.urgent,
                  doctorMemberId: r.doctor_member_id,
                },
              })
            }
            onUpdated={upsertLetter}
          />
        )}
        {tab === "dental" && props.dental && (
          <DentalChartTab slug={slug} patientId={p.id} tz={tz} birthDate={p.birth_date} data={props.dental} />
        )}
        {tab === "face" && props.face && <FaceChartTab tz={tz} today={props.today} />}
        {tab === "appointments" && (
          <Card>
            {props.appointments.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  icon={<CalendarPlus />}
                  title={t.patients.overview.noUpcoming}
                  action={
                    <Link href={`/c/${slug}/calendar?patient=${p.id}`} className={buttonClass()}>{t.patients.bookAppointment}</Link>
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {(() => {
                  const row = (a: RowAppointment) => (
                  <AppointmentRow
                    key={a.id}
                    slug={slug}
                    patientId={p.id}
                    patientName={p.full_name}
                    appointment={a}
                    notes={props.notes.filter((n) => n.appointment_id === a.id)}
                    categories={props.noteCategories}
                    invoices={props.invoices.filter((i) => i.appointment_id === a.id && i.status !== "void")}
                    // The patient's next booked visit after this one: the earliest still to come that starts later.
                    nextBookedAt={
                      props.appointments
                        .filter((b) => b.id !== a.id && Date.parse(b.starts_at) > Date.parse(a.starts_at) && ["pending_approval", "scheduled", "confirmed"].includes(b.status))
                        .map((b) => b.starts_at)
                        .sort()[0] ?? null
                    }
                    currency={currency}
                    tz={tz}
                    canInvoice={caps.invoices}
                    focused={focusAppt === a.id}
                    onOpenChart={() => setTab("dental")}
                    onTab={setTab}
                  />
                  );
                  // Cancelled visits fold under the rest, where the ones nothing hangs on can be cleared (2026-11-20).
                  return (
                    <>
                      {props.appointments.filter((a) => a.status !== "cancelled").map(row)}
                      <CancelledVisits
                        slug={slug}
                        patientId={p.id}
                        rows={props.appointments.filter((a) => a.status === "cancelled")}
                        canDelete={caps.calendar}
                        renderRow={row}
                      />
                    </>
                  );
                })()}
              </ul>
            )}
          </Card>
        )}
        {tab === "files" && (
          <FilesTab
            slug={slug}
            patientId={p.id}
            patientName={p.full_name}
            fileNo={p.file_no}
            files={props.files}
            tz={tz}
            hub={props.filesHub ?? null}
            dental={props.dental ? { canPin: props.dental.canWrite } : null}
          />
        )}
        {tab === "documents" && (
          <DocumentsTab
            slug={slug}
            patientId={p.id}
            tz={tz}
            documents={props.documents}
            templates={props.docTemplates}
            canSend={props.canSendDocuments}
            canSendLinks={props.canSendDocLinks !== false}
          />
        )}
        {tab === "invoices" && <ReadyToBill tz={tz} />}
        {tab === "invoices" && <FaceReadyToBill />}
        {tab === "invoices" && <TreatmentReadyToBill />}
        {tab === "invoices" && (
          <Card>
            {props.invoices.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  icon={<ReceiptText />}
                  title={t.common.none}
                  action={
                    <Link href={`/c/${slug}/invoices/new?patient=${p.id}`} className={buttonClass()}>{t.patients.createInvoice}</Link>
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {props.invoices.map((inv) => {
                  const partial = inv.status === "partially_paid";
                  const left = Number(inv.total) - Number(inv.amount_paid);
                  /*
                    What the invoice is for, not only its number: a column of
                    INV-0041, INV-0042 told reception nothing about which was
                    the crown. The title the clinic gave it, else its first
                    line and how many follow; the number moves underneath.
                  */
                  const name =
                    inv.title?.trim() ||
                    (inv.first_item
                      ? inv.item_count > 1
                        ? t.invoices.firstLineAndMore.replace("{name}", inv.first_item).replace("{n}", String(inv.item_count - 1))
                        : inv.first_item
                      : null);
                  return (
                    <li key={inv.id}>
                      <Link
                        href={`/c/${slug}/invoices/${inv.id}`}
                        className="flex items-center gap-3 px-4 py-3 hover:bg-sunken sm:gap-4 sm:px-5"
                      >
                        <span className="min-w-0 flex-1" data-invoice-name={inv.id}>
                          <span className="block truncate text-sm font-medium" dir="auto">
                            {name ?? <span dir="ltr">{inv.number}</span>}
                          </span>
                          <span className="block truncate text-[0.75rem] text-ink-400">
                            {name && <span dir="ltr" className="tnum">{inv.number}</span>}
                            {name && " · "}
                            {fmtDate(inv.created_at, tz, locale)}
                          </span>
                        </span>
                        {/* On a partly paid invoice the total alone is the least
                            useful number — what was paid and what is left are
                            what anyone opening this file wants. */}
                        <span className="shrink-0 text-end">
                          <span className="block text-sm tnum">
                            {fmtMoney(
                              partial ? Number(inv.amount_paid) : Number(inv.total),
                              currency,
                              locale
                            )}
                          </span>
                          {partial && (
                            <span className="block text-[0.75rem] text-ink-400 tnum">
                              {t.invoices.ofTotal.replace(
                                "{total}",
                                fmtMoney(Number(inv.total), currency, locale)
                              )}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 text-end">
                          <Badge
                            status={
                              inv.status === "paid"
                                ? "confirmed"
                                : inv.status === "void"
                                  ? "cancelled"
                                  : inv.status === "draft"
                                    ? "neutral"
                                    : "pending"
                            }
                          >
                            {(t.invoices.statuses as Record<string, string>)[inv.status] ?? inv.status}
                          </Badge>
                          {partial && (
                            <span className="mt-0.5 block text-[0.75rem] font-medium text-st-pending tnum">
                              {t.invoices.leftToPay.replace(
                                "{amount}",
                                fmtMoney(left, currency, locale)
                              )}
                            </span>
                          )}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
        {tab === "conversation" && (
          <Card className="p-5">
            {!props.conversation?.msgs?.length ? (
              /* The empty state is exactly where someone wants to start a
                 conversation, so it offers to rather than just reporting none. */
              <EmptyState
                icon={<MessageCircle />}
                title={t.common.none}
                action={
                  p.phone_e164 ? (
                    <Button variant="soft" size="sm" onClick={openThread} disabled={opening}>
                      <MessageCircle className="h-4 w-4" />
                      {t.patients.message}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <>
                {/*
                  flex, not grid.

                  These bubbles carried `self-end` / `self-start` inside a
                  `grid`, where those properties align on the block axis and do
                  nothing horizontally — so every message, inbound and outbound,
                  stacked against the same edge and the thread read as one
                  person talking. In a flex column they align on the cross axis,
                  which is the axis that was meant all along.

                  Same shape as the inbox, deliberately: the two are the same
                  conversation, and a patient file that draws it differently
                  makes staff read it twice.
                */}
                <div className="flex flex-col gap-1.5">
                  {[...props.conversation.msgs].reverse().map((m) => {
                    const out = m.direction === "out";
                    const label =
                      out && m.sender_kind !== "patient"
                        ? (t.conversations.sentBy as Record<string, string>)[m.sender_kind] ??
                          m.sender_kind
                        : "";
                    return (
                      <div key={m.id} className={`flex ${out ? "justify-end" : "justify-start"}`}>
                        <div
                          className={`max-w-[80%] rounded-2xl px-3 py-2 text-sm shadow-sm ${
                            out
                              ? m.sender_kind === "ai"
                                ? "rounded-be-md bg-brand-100 text-brand-900"
                                : "rounded-be-md bg-brand-600 text-on-brand"
                              : "rounded-bs-md border border-line bg-surface"
                          }`}
                        >
                          {/* A WhatsApp message keeps its line breaks, and a long
                              unbroken string must wrap rather than widen the card. */}
                          <div className="whitespace-pre-wrap break-words">
                            {m.body || `[${m.msg_type}]`}
                          </div>
                          <div
                            /* The meta line sits on a solid brand bubble for an
                               outbound message, where ink-400 is unreadable. */
                            className={`mt-0.5 text-[length:max(11px,0.6875rem)] ${
                              out && m.sender_kind !== "ai" ? "text-white/70" : "text-ink-400"
                            }`}
                          >
                            {label ? `${label} · ` : ""}
                            {fmtDateTime(m.created_at, tz, locale)}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-4">
                  <Link href={`/c/${slug}/conversations?open=${props.conversation.id}`} className={buttonClass({ variant: "soft", size: "sm" })}>
                    <MessageCircle className="h-4 w-4" />
                    {t.nav.conversations}
                  </Link>
                </div>
              </>
            )}
          </Card>
        )}
      </div>

      {composer && (
        <WithAllergies history={medical}>
          {(allergies) => (
            <PrescriptionComposer
              slug={slug}
              patient={{ id: p.id, full_name: p.full_name, phone_e164: p.phone_e164 }}
              tz={tz}
              draft={composer.draft}
              data={rxData.data}
              setData={rxData.setData}
              reload={rxData.load}
              onClose={closeComposer}
              onSaved={onRxSaved}
              allergies={allergies}
              // Written from a visit's record: that visit's. Otherwise the one in progress, if there is one.
              appointmentId={composer.from ? composer.from.appointmentId : (visitNow?.id ?? null)}
            />
          )}
        </WithAllergies>
      )}
      {letterComposer && (
        <LetterComposer
          slug={slug}
          patient={{ id: p.id, full_name: p.full_name, phone_e164: p.phone_e164 }}
          today={props.today}
          draft={letterComposer.draft}
          data={rxData.data}
          reload={rxData.load}
          onClose={() => setLetterComposer(null)}
          onSaved={onLetterSaved}
          appointmentId={visitNow?.id ?? null}
        />
      )}
      <MergeModal
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        slug={slug}
        keepId={p.id}
        keepName={p.full_name}
      />
      <ConfirmDialog
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        title={p.status === "archived" ? t.patients.restore : t.patients.archive}
        body={p.status === "archived" ? undefined : t.common.confirmDeleteBody}
        confirmLabel={p.status === "archived" ? t.patients.restore : t.patients.archive}
        cancelLabel={t.common.cancel}
        danger={p.status !== "archived"}
        onConfirm={async () => {
          const next = p.status === "archived" ? "active" : "archived";
          await setPatientStatusAction(slug, p.id, next);
          setP((prev) => ({ ...prev, status: next }));
          setArchiveOpen(false);
          toast(next === "archived" ? t.patients.archived : t.common.saved);
        }}
      />
      {/* The one sheet a visit's record is written in, wherever in the file it was asked for. */}
      <VisitRecordSheetHost />
    </MaybeTreatment>
    </MaybeFace>
    </MaybeDental>
  );
}

function TagsRow({
  slug,
  patientId,
  tags,
  known,
  onChange,
  onDark = false,
}: {
  slug: string;
  patientId: string;
  tags: string[];
  /** The clinic's catalogue: what to suggest, and what colour each tag wears. */
  known: { name: string; color: string }[];
  onChange: (tags: string[]) => void;
  /** On the cover's navy: the add button in white ink. */
  onDark?: boolean;
}) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [val, setVal] = useState("");
  const colorOf = (tag: string) => known.find((k) => k.name === tag)?.color;

  const commit = async () => {
    const tag = val.trim().replace(/\s+/g, " ");
    setAdding(false);
    setVal("");
    if (!tag || tags.includes(tag)) return;
    onChange([...tags, tag]);
    await addTagAction(slug, patientId, tag);
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {tags.map((tag) => {
        const color = colorOf(tag);
        return (
          <span
            key={tag}
            /*
              A tag from the catalogue wears its own colour; one typed here a
              moment ago has not been read back yet, so it keeps the brand pill
              until the next load rather than flashing an arbitrary colour.
            */
            className={`group inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium max-md:gap-1.5 max-md:py-1 ${
              color ? "text-white" : "bg-brand-50 text-brand-700"
            }`}
            style={color ? { background: color } : undefined}
          >
            {tag}
            <button
              aria-label={`${t.common.delete} ${tag}`}
              onClick={async () => {
                onChange(tags.filter((x) => x !== tag));
                await removeTagAction(slug, patientId, tag);
              }}
              /* A wider hit area than the 12px cross, and visible without a hover: a
                 phone has none, and at 40% it was all but invisible there. */
              className="relative opacity-40 transition-opacity before:absolute before:-inset-2 before:content-[''] hover:opacity-100 max-md:opacity-75"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        );
      })}
      {adding ? (
        <>
          <input
            autoFocus
            list={`tags-${patientId}`}
            className="h-6 w-28 rounded-full border border-brand-300 bg-surface px-2.5 text-xs text-ink-900 outline-none max-md:h-8 max-md:w-40 max-md:text-base"
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") {
                setAdding(false);
                setVal("");
              }
            }}
          />
          {/* Suggest what the clinic already uses — the cheapest way to stop a
              third spelling of the same label entering the vocabulary. */}
          <datalist id={`tags-${patientId}`}>
            {known
              .filter((k) => !tags.includes(k.name))
              .map((k) => (
                <option key={k.name} value={k.name} />
              ))}
          </datalist>
        </>
      ) : (
        <button
          onClick={() => setAdding(true)}
          className={`inline-flex touch-manipulation items-center gap-1 rounded-full border border-dashed px-2.5 py-0.5 text-xs transition-colors max-md:py-1.5 ${
            onDark ? "border-white/30 text-white/75 hover:border-white/60 hover:text-white" : "border-line-strong text-ink-400 hover:border-brand-400 hover:text-brand-700"
          }`}
        >
          <Plus className="h-3 w-3" />
          {t.patients.addTag}
        </button>
      )}
    </div>
  );
}

/**
 * The notes tab.
 *
 * Three rules the UI has to carry, all of them about a note being a clinical
 * record rather than a scratchpad:
 *
 *  - **There is no delete.** A note is corrected, never removed. The edit is
 *    autosaved as before, but every version is kept and the original stays one
 *    tap away, so correcting a note is safe and losing one is not possible.
 *  - **Categories are the clinic's**, not two names we picked. They filter the
 *    list, and a new one can be made from here — the moment you need a category
 *    is the moment you are writing a note that does not fit the ones you have.
 *  - **A note can be spoken.** Fifteen seconds of dictation between patients
 *    beats two minutes of typing that never happens.
 */
/**
 * Which visit a note is about.
 *
 * Most notes are about the patient rather than a particular appointment, so
 * "not about a visit" is the default and stays the first option — a picker that
 * forced a choice would get whatever is nearest the top attached to everything.
 *
 * Shown only when the patient has visits at all: on a file with none this is a
 * control whose every option is the empty one.
 */
function VisitPicker({
  visits,
  value,
  onChange,
  tz,
  locale,
  labels,
}: {
  visits: NoteVisit[];
  value: string | null;
  onChange: (id: string | null) => void;
  tz: string;
  locale: string;
  labels: { about: string; none: string };
}) {
  if (!visits.length) return null;
  return (
    <label className="flex min-w-0 items-center gap-1.5">
      <CalendarPlus className="h-3.5 w-3.5 shrink-0 text-ink-400" />
      <span className="shrink-0 text-[0.75rem] text-ink-500">{labels.about}</span>
      <Select
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className="!h-8 max-w-64 !text-[0.8125rem]"
      >
        <option value="">{labels.none}</option>
        {visits.map((v) => (
          <option key={v.id} value={v.id}>
            {visitLabel(v, tz, locale)}
          </option>
        ))}
      </Select>
    </label>
  );
}

/** "14 Mar 2026 · Cleaning" — the date first, because that is how staff ask. */
/**
 * How a visit is named wherever a note points at one.
 *
 * Date, time and service, in that order. The date alone was ambiguous the
 * moment a patient came twice in a day — which is ordinary for a cleaning
 * followed by a filling — and the time is what staff say out loud when they
 * mean a particular appointment.
 */
function visitLabel(v: NoteVisit, tz: string, locale: string): string {
  const svc = (locale === "ar" ? v.service_name_ar : null) || v.service_name;
  const when = `${fmtDate(v.starts_at, tz, locale)} · ${fmtTime(v.starts_at, tz, locale)}`;
  return `${when}${svc ? ` · ${svc}` : ""}`;
}

function NotesTab({
  slug,
  patientId,
  currentVisitId,
  notes,
  categories,
  visits,
  tz,
  canManageCategories,
  feed,
  summary,
  tabKeys,
  onTab,
}: {
  slug: string;
  patientId: string;
  notes: NoteRow[];
  categories: NoteCategoryRow[];
  visits: NoteVisit[];
  tz: string;
  /** Whether this member may change the clinic's list, not just file against it. */
  canManageCategories: boolean;
  /** Notes written elsewhere in the file: visits, invoices, prescriptions… */
  feed: FeedItem[];
  /** The Overview's summary: a note kept on the file. */
  summary: string;
  /** The tabs this member has, so a note points only at one that exists. */
  tabKeys: string[];
  onTab: (key: string) => void;
  /** The visit going on now: a note written during it is filed under it unless changed. */
  currentVisitId?: string | null;
}) {
  const { t, locale } = useI18n();
  const router = useRouter();
  const { toast } = useToast();
  const [draft, setDraft] = useState("");
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);
  const [catName, setCatName] = useState("");
  const [visitId, setVisitId] = useState<string | null>(currentVisitId ?? null);
  const [manageCats, setManageCats] = useState(false);
  const [deleteCat, setDeleteCat] = useState<NoteCategoryRow | null>(null);

  const active = categories.filter((c) => c.active);
  const [categoryId, setCategoryId] = useState<string | null>(
    active.find((c) => c.key === "clinical")?.id ?? active[0]?.id ?? null
  );
  const catName_ = (c: NoteCategoryRow) => (locale === "ar" ? c.name_ar || c.name : c.name);
  const byId = new Map(categories.map((c) => [c.id, c]));

  /*
    Every note about the patient, in one list: the ones written here, and the
    ones written elsewhere in the file — each saying where it came from. The
    filter is a category ("cat:…") of the notes written here, or a place
    ("src:…"), "here" being this tab.
  */
  const others = useOtherNotes({ slug, feed, tabKeys, onTab });
  const catOf = filter?.startsWith("cat:") ? filter.slice(4) : null;
  const srcOf = filter?.startsWith("src:") ? filter.slice(4) : null;
  const shown = catOf ? notes.filter((n) => n.category_id === catOf) : srcOf && srcOf !== "here" ? [] : notes;
  const shownOthers = catOf || srcOf === "here" ? [] : srcOf ? others.filter((o) => o.source === srcOf) : others;
  const rows = [
    ...shown.map((n) => ({ key: n.id, at: n.created_at, note: n })),
    ...shownOthers.map((o) => ({ key: o.key, at: o.at, other: o })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const countFor = (id: string) => notes.filter((n) => n.category_id === id).length;
  const sourceCounts = new Map<OtherSource, number>();
  for (const o of others) sourceCounts.set(o.source, (sourceCounts.get(o.source) ?? 0) + 1);
  const total = notes.length + others.length;

  /** A typed note. Server action, so it rides a transition like everything else. */
  const submit = () =>
    start(async () => {
      if (!draft.trim()) return;
      await addNoteAction(slug, patientId, draft.trim(), categoryId, visitId);
      setDraft("");
      router.refresh();
    });

  /**
   * A recording, filed the moment the recorder stops.
   *
   * Deliberately outside `startTransition`. Voice goes over multipart, so it is
   * a plain fetch rather than a server action, and running a second-long upload
   * inside a transition had the `router.refresh()` at the end of it aborted —
   * the note was created (the POST returned 200 with its id) and the list never
   * repainted, which reads as a recording that vanished. `busy` drives the
   * pending state instead, which is what it was already there for.
   *
   * The clip is an argument rather than state: the setState from the stop event
   * has not landed by the time this runs, so reading it back would file a note
   * with no audio on it.
   *
   * A note cannot be deleted, only corrected, so a clip that was never meant to
   * exist would sit in the patient's record forever. Under a second is a mis-tap
   * rather than a note, and is thrown away.
   */
  const onRecorded = async (rec: { blob: Blob; seconds: number } | null) => {
    if (!rec) return;
    if (rec.seconds < 1) return toast(t.patients.notes.voiceTooShort, "error");

    setBusy(true);
    try {
      const fd = new FormData();
      const ext = (rec.blob.type.split("/")[1] ?? "webm").split(";")[0];
      fd.append("audio", rec.blob, `voice.${ext}`);
      fd.append("patientId", patientId);
      fd.append("seconds", String(rec.seconds));
      fd.append("body", draft.trim());
      if (categoryId) fd.append("categoryId", categoryId);
      if (visitId) fd.append("appointmentId", visitId);
      const res = await fetch(`/api/c/${slug}/notes/voice`, { method: "POST", body: fd });
      if (!res.ok) return toast(t.common.genericError, "error");
      // The preview is gone, so this toast is the only confirmation that the
      // recording became a note.
      toast(t.patients.notes.voiceSaved);
      setDraft("");
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const addCategory = () =>
    start(async () => {
      const name = catName.trim();
      if (!name) return;
      const r = await saveNoteCategoryAction(slug, { name });
      if (r.error || !r.id) {
        toast(t.common.genericError, "error");
        return;
      }
      // The panel stays open: a clinic setting its list up adds several in a
      // row, and closing after each one would make that four round trips.
      setCategoryId(r.id);
      setCatName("");
    });

  const removeCategory = (cat: NoteCategoryRow) =>
    start(async () => {
      const r = await deleteNoteCategoryAction(slug, cat.id);
      if (r.error) {
        toast(t.common.genericError, "error");
        return;
      }
      // The composer may have been pointing at the category that just went.
      setCategoryId((cur) => (cur === cat.id ? null : cur));
      setFilter((cur) => (cur === `cat:${cat.id}` ? null : cur));
      setDeleteCat(null);
      toast(t.patients.notes.categoryDeleted);
    });

  return (
    <div className="grid gap-4">
      {/* ------------------------------------------------------- composer */}
      <Card className="p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <StickyNote className="h-4 w-4 shrink-0 text-ink-400" />
          <div className="flex flex-wrap gap-1 rounded-full bg-sunken p-0.5">
            {active.map((c) => (
              <button
                key={c.id}
                onClick={() => setCategoryId(c.id)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  categoryId === c.id ? "bg-segment shadow-card" : "text-ink-500"
                }`}
                style={categoryId === c.id ? { color: c.color } : undefined}
              >
                {catName_(c)}
              </button>
            ))}
            {/*
              One control, not two. Adding and deleting are the same job —
              editing the clinic's list — so they live together behind this,
              rather than as a `+` here and a delete somewhere else.

              The list is not everyone's to change; see `patients.categories`
              in lib/permissions.ts. Without it the chips still pick a category,
              they just cannot reshape the list. Shown even with no categories
              yet, because that is when adding the first one matters most.
            */}
            {canManageCategories && (
              <button
                onClick={() => setManageCats(true)}
                aria-label={t.patients.notes.manageCategories}
                className="rounded-full px-2 py-1 text-xs text-ink-400 transition-colors hover:text-ink-700"
              >
                <Settings2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t.patients.notes.placeholder}
        />
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <VisitPicker
            visits={visits}
            value={visitId}
            onChange={setVisitId}
            tz={tz}
            locale={locale}
            labels={{ about: t.patients.notes.aboutVisit, none: t.patients.notes.noVisit }}
          />
          <span className="flex-1" />
          <VoiceRecorder
            immediate
            onReady={onRecorded}
            disabled={pending || busy}
            labels={{
              record: t.patients.notes.record,
              stop: t.patients.notes.stopRecording,
              discard: t.common.delete,
              denied: t.patients.notes.micDenied,
              unsupported: t.patients.notes.micUnsupported,
              noMic: t.patients.notes.micNone,
              insecure: t.patients.notes.micInsecure,
              retry: t.patients.notes.micRetry,
            }}
          />
          <Button
            size="sm"
            disabled={!draft.trim() || pending || busy}
            loading={pending || busy}
            onClick={submit}
          >
            {t.patients.notes.add}
          </Button>
        </div>
      </Card>

      {/* --------------------------------------------------------- filter */}
      {(notes.length > 0 && categories.length > 1) || others.length > 0 ? (
        <div className="-mt-1 flex flex-wrap items-center gap-1.5" data-notes-filter>
          <Filter className="h-3.5 w-3.5 shrink-0 text-ink-400" />
          <button
            onClick={() => setFilter(null)}
            className={`rounded-full border px-3 py-1 text-[0.75rem] font-medium transition-colors ${
              filter === null ? "border-ink-900 bg-ink-900 text-surface" : "border-line-strong text-ink-500"
            }`}
          >
            {t.common.all} <span className="tnum opacity-70">{total}</span>
          </button>
          {/* The notes written here, as one chip, when others are listed beside them. */}
          {others.length > 0 && notes.length > 0 && (
            <button
              onClick={() => setFilter(filter === "src:here" ? null : "src:here")}
              className={`rounded-full border px-3 py-1 text-[0.75rem] font-medium transition-colors ${
                filter === "src:here" ? "border-ink-900 bg-ink-900 text-surface" : "border-line-strong text-ink-500"
              }`}
              data-notes-source="here"
            >
              {t.patients.notes.sources.here} <span className="tnum opacity-70">{notes.length}</span>
            </button>
          )}
          {categories
            // A retired category still gets a chip while notes sit under it —
            // otherwise those notes are unreachable from the filter bar.
            .filter((c) => c.active || countFor(c.id) > 0)
            .map((c) => {
              const n = countFor(c.id);
              if (!n || categories.length < 2) return null;
              const on = filter === `cat:${c.id}`;
              return (
                <button
                  key={c.id}
                  onClick={() => setFilter(on ? null : `cat:${c.id}`)}
                  className="rounded-full border px-3 py-1 text-[0.75rem] font-medium transition-colors"
                  style={
                    on
                      ? { background: c.color, borderColor: c.color, color: inkOn(c.color) }
                      : { borderColor: "var(--color-line-strong)", color: c.color }
                  }
                >
                  {catName_(c)} <span className="tnum opacity-70">{n}</span>
                </button>
              );
            })}
          {/* The places other notes came from: a visit, an invoice, the chart… */}
          {[...sourceCounts.entries()].map(([s, n]) => {
            const Icon = SOURCE_ICON[s];
            const on = filter === `src:${s}`;
            return (
              <button
                key={s}
                onClick={() => setFilter(on ? null : `src:${s}`)}
                className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[0.75rem] font-medium transition-colors ${
                  on ? "border-brand-600 bg-brand-600 text-on-brand" : "border-line-strong text-ink-500"
                }`}
                data-notes-source={s}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.patients.notes.sources[s]} <span className="tnum opacity-70">{n}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Kept on the file rather than written on a day: above the list, whatever the filter. */}
      <OnFile summary={summary} onSummary={() => onTab("overview")} />

      {/* ---------------------------------------------------------- list */}
      {rows.length === 0 ? (
        <EmptyState
          icon={<StickyNote />}
          title={total ? t.patients.notes.noneInFilter : t.patients.notes.empty}
          body={total ? undefined : t.patients.notes.emptyBody}
        />
      ) : (
        rows.map((r) =>
          "note" in r && r.note ? (
            <NoteItem
              key={r.key}
              slug={slug}
              note={r.note}
              category={r.note.category_id ? byId.get(r.note.category_id) ?? null : null}
              categories={active}
              visits={visits}
              tz={tz}
              locale={locale}
            />
          ) : "other" in r && r.other ? (
            <OtherNoteCard key={r.key} o={r.other} tz={tz} />
          ) : null
        )
      )}

      {/* --------------------------------------------- manage the category list */}
      <Modal
        open={manageCats}
        onClose={() => setManageCats(false)}
        title={t.patients.notes.manageCategories}
      >
        {categories.length > 0 && (
          <ul className="divide-y divide-line">
            {categories.map((c) => (
              <li key={c.id} className="flex items-center gap-3 py-2.5">
                <span
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ background: c.color }}
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{catName_(c)}</span>
                {!c.active && <Badge status="cancelled">{t.common.inactive}</Badge>}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t.common.delete}
                  onClick={() => setDeleteCat(c)}
                >
                  <Trash2 className="h-4 w-4 text-danger" />
                </Button>
              </li>
            ))}
          </ul>
        )}

        {/*
          Adding sits under the list it adds to, so the whole list is one
          screen: what exists, what can go, and what can be added next. Enter
          submits, because this is a single field and reaching for the button
          is the slower way to do the obvious thing.
        */}
        <div className="mt-3 flex items-center gap-2 border-t border-line pt-3">
          <Input
            value={catName}
            onChange={(e) => setCatName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && catName.trim() && addCategory()}
            placeholder={t.patients.notes.newCategory}
            className="!h-9 flex-1"
          />
          <Button size="sm" onClick={addCategory} loading={pending} disabled={!catName.trim()}>
            <Plus className="h-4 w-4" />
            {t.common.add}
          </Button>
        </div>

        <p className="mt-3 text-[0.8125rem] text-ink-500">{t.patients.notes.categoryDeleteHint}</p>
      </Modal>

      <ConfirmDialog
        open={!!deleteCat}
        onClose={() => setDeleteCat(null)}
        title={t.common.confirmDeleteTitle}
        /* Says what happens to the notes. Deleting a category next to a count
           of forty looks like it takes them with it. It does not. */
        body={t.patients.notes.categoryDeleteHint}
        confirmLabel={t.common.delete}
        cancelLabel={t.common.cancel}
        onConfirm={() => deleteCat && removeCategory(deleteCat)}
      />
    </div>
  );
}

function NoteItem({
  slug,
  note,
  category,
  categories,
  visits,
  tz,
  locale,
}: {
  slug: string;
  note: NoteRow;
  category: NoteCategoryRow | null;
  categories: NoteCategoryRow[];
  visits: NoteVisit[];
  tz: string;
  locale: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const { toast } = useToast();
  const [history, setHistory] = useState<
    { id: string; body: string; author: string | null; created_at: string }[] | null
  >(null);
  const [showHistory, setShowHistory] = useState(false);
  const [pending, start] = useTransition();

  /*
    An explicit edit, rather than a textarea that is always live.

    A note is a clinical record. Leaving it as an open box invited a stray
    keystroke into somebody's history, and it forced the category switcher to
    live permanently under every note — a row of chips repeated down the whole
    page for something that is changed once, if ever. Both now sit behind one
    button, and the text underneath is just text.
  */
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState(note.body);
  const [draftCat, setDraftCat] = useState<string>(note.category_id ?? "");
  const [draftVisit, setDraftVisit] = useState<string>(note.appointment_id ?? "");

  const catName = (c: NoteCategoryRow | null) =>
    c ? (locale === "ar" ? c.name_ar || c.name : c.name) : t.patients.notes.uncategorised;

  const openEdit = () => {
    // Reopening after a cancel must show what is saved, not the abandoned edit.
    setDraftBody(note.body);
    setDraftCat(note.category_id ?? "");
    setDraftVisit(note.appointment_id ?? "");
    setEditing(true);
  };

  const save = () =>
    start(async () => {
      const res = await fetch(`/api/c/${slug}/notes/${note.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The same endpoint the autosave used, so the edit still lands through
        // saveNoteVersion and the previous text is kept in the history.
        body: JSON.stringify({
          patch: { body: draftBody, categoryId: draftCat || null },
        }),
      });
      if (!res.ok) return toast(t.common.genericError, "error");
      /*
        Filing is a separate call because it is a separate kind of change: the
        body and category go through saveNoteVersion and are kept in the
        history, while which visit a note sits under is where it is filed, not
        what it says. Only sent when it actually changed.
      */
      if ((note.appointment_id ?? "") !== draftVisit) {
        const r = await setNoteAppointmentAction(slug, note.id, draftVisit || null);
        if (r.error) return toast(t.common.genericError, "error");
      }
      setEditing(false);
      toast(t.patients.notes.noteSaved);
      router.refresh();
    });

  const openHistory = () => {
    setShowHistory(true);
    if (history) return;
    start(async () => setHistory(await noteHistoryAction(slug, note.id)));
  };

  return (
    <Card className="p-4">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[0.75rem] text-ink-400">
        <span className="flex flex-wrap items-center gap-1.5">
          <span
            className="inline-flex h-5 items-center rounded-full px-2 text-[length:max(11px,0.6875rem)] font-semibold"
            style={{ color: category?.color ?? "var(--color-ink-500)", background: "var(--color-sunken)" }}
          >
            {catName(category)}
          </span>
          {note.author ? `${note.author} · ` : ""}
          {fmtDateTime(note.created_at, tz, locale)}
          {/*
            "Edited" is stated rather than implied. A record that changed and
            does not say so is the thing the version history exists to prevent.
          */}
          {note.edited_at && (
            <button
              onClick={openHistory}
              className="font-medium text-ink-500 underline underline-offset-2 transition-colors hover:text-brand-700"
            >
              {t.patients.notes.edited}
            </button>
          )}
          {/*
            The visit this note is about. A chip and not a link: the calendar
            only takes a patient, so anything here would open the day with a
            blank booking panel rather than this appointment — a link that goes
            somewhere adjacent is worse than a label that goes nowhere.
          */}
          {note.appointment_id && note.appointment_starts_at && (
            <span className="inline-flex h-5 items-center gap-1 rounded-full bg-brand-50 px-2 text-[length:max(11px,0.6875rem)] font-medium text-brand-700">
              <CalendarPlus className="h-3 w-3" />
              {visitLabel(
                {
                  id: note.appointment_id,
                  starts_at: note.appointment_starts_at,
                  status: "",
                  service_name: note.appointment_service,
                  service_name_ar: note.appointment_service_ar,
                  doctor_name: null,
                },
                tz,
                locale
              )}
            </span>
          )}
        </span>
        <span className="flex items-center gap-2">
          {/* No delete. See lib/notes.ts. */}
          {note.version_count > 1 && !note.edited_at && (
            <button onClick={openHistory} className="text-ink-400 hover:text-ink-700" aria-label={t.patients.notes.history}>
              <History className="h-4 w-4" />
            </button>
          )}
          {/* No aria-label: it would override the visible word with a different
              one, and then somebody driving by voice says "Edit" and nothing
              happens. Label and accessible name should be the same string. */}
          <button
            onClick={openEdit}
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-[0.75rem] font-medium text-ink-500 transition-colors hover:bg-ink-900/5 hover:text-ink-900"
          >
            <Pencil className="h-3.5 w-3.5" />
            {t.common.edit}
          </button>
        </span>
      </div>

      {note.audio_path && (
        <VoiceNote
          src={`/api/c/${slug}/notes/${note.id}/audio`}
          seconds={note.audio_seconds}
          label={t.patients.notes.playVoice}
        />
      )}

      {/*
        Read-only. `whitespace-pre-wrap` because a doctor's note is written in
        lines — a list of findings collapses into a paragraph without it.
      */}
      {note.body ? (
        <p className="whitespace-pre-wrap text-[0.8125rem] leading-relaxed text-ink-900">{note.body}</p>
      ) : (
        note.audio_path && (
          <p className="text-[0.8125rem] italic text-ink-400">{t.patients.notes.voicePlaceholder}</p>
        )
      )}

      <Modal
        open={editing}
        onClose={() => setEditing(false)}
        title={t.patients.notes.editNote}
        footer={
          <>
            <Button variant="outline" onClick={() => setEditing(false)}>
              {t.common.cancel}
            </Button>
            <Button onClick={save} loading={pending}>
              {t.patients.notes.saveNote}
            </Button>
          </>
        }
      >
        <div className="grid gap-4">
          {categories.length > 0 && (
            <Field label={t.patients.notes.noteCategory}>
              <Select value={draftCat} onChange={(e) => setDraftCat(e.target.value)}>
                <option value="">{t.patients.notes.uncategorised}</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {locale === "ar" ? c.name_ar || c.name : c.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {visits.length > 0 && (
            <Field label={t.patients.notes.aboutVisit} hint={t.patients.notes.aboutVisitHint}>
              <Select value={draftVisit} onChange={(e) => setDraftVisit(e.target.value)}>
                <option value="">{t.patients.notes.noVisit}</option>
                {visits.map((v) => (
                  <option key={v.id} value={v.id}>
                    {visitLabel(v, tz, locale)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label={t.patients.notes.noteText}>
            <Textarea
              autoFocus
              rows={6}
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
              placeholder={note.audio_path ? t.patients.notes.voicePlaceholder : undefined}
            />
          </Field>
          {/* Says what this dialog does not touch, because a recording is the
              one part of a note nobody can retype. */}
          {note.audio_path && (
            <p className="text-[0.75rem] text-ink-500">{t.patients.notes.voiceKept}</p>
          )}
        </div>
      </Modal>

      <Modal
        open={showHistory}
        onClose={() => setShowHistory(false)}
        title={t.patients.notes.history}
      >
        {!history ? (
          <Spinner />
        ) : (
          <ol className="grid gap-3">
            {history.map((v, i) => (
              <li key={v.id} className="rounded-lg border border-line p-3">
                <div className="mb-1 flex items-center gap-2 text-[0.75rem] text-ink-400">
                  <Badge status={i === 0 ? "brand" : "neutral"}>
                    {i === 0 ? t.patients.notes.original : `${t.patients.notes.version} ${i + 1}`}
                  </Badge>
                  {v.author ? `${v.author} · ` : ""}
                  {fmtDateTime(v.created_at, tz, locale)}
                </div>
                <p className="whitespace-pre-wrap text-[0.8125rem] text-ink-900">
                  {v.body || <span className="text-ink-400">{t.patients.notes.emptyVersion}</span>}
                </p>
              </li>
            ))}
          </ol>
        )}
      </Modal>
    </Card>
  );
}

/**
 * Every document on this patient's file, with what it is still waiting for.
 *
 * "New" is one tap to a template picker and one tap to a merged, signable
 * document — the four-tap budget in the brief is measured from here.
 */
function DocumentsTab({
  slug,
  patientId,
  tz,
  documents,
  templates,
  canSend,
  canSendLinks,
}: {
  slug: string;
  patientId: string;
  tz: string;
  documents: DocumentListRow[];
  templates: PickableTemplate[];
  canSend: boolean;
  canSendLinks: boolean;
}) {
  const { t, locale } = useI18n();
  const { toast } = useToast();
  const [newOpen, setNewOpen] = useState(false);
  const [pending, start] = useTransition();

  const pendingCount = documents.filter((d) =>
    ["draft", "sent", "partially_signed"].includes(d.status)
  ).length;

  return (
    <div className="grid gap-4">
      {canSend && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <Button onClick={() => setNewOpen(true)}>
            <FileSignature className="h-4 w-4" />
            {t.docs.newDocument}
          </Button>
          {canSendLinks && pendingCount > 1 && (
            <Button
              variant="outline"
              loading={pending}
              onClick={() =>
                start(async () => {
                  const r = await sendAllPendingAction(slug, patientId);
                  if (r.error) {
                    toast(
                      (t.docs.errors as Record<string, string>)[r.error] ?? t.common.genericError,
                      "error"
                    );
                    return;
                  }
                  toast(t.docs.sendAllDone.replace("{n}", String(r.sent ?? 0)));
                })
              }
            >
              <Send className="h-4 w-4" />
              {t.docs.sendAllPending.replace("{n}", String(pendingCount))}
            </Button>
          )}
        </Card>
      )}

      {documents.length === 0 ? (
        <EmptyState
          icon={<FileSignature />}
          title={t.docs.empty}
          body={t.docs.emptyBody}
          action={canSend ? <Button onClick={() => setNewOpen(true)}>{t.docs.newDocument}</Button> : undefined}
        />
      ) : (
        <Card>
          <ul className="divide-y divide-line">
            {documents.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-5 py-3">
                <Link href={`/c/${slug}/documents/${d.id}`} className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium hover:text-brand-700">{d.title}</span>
                    <Badge status={(DOC_STATUS_BADGE[d.status] ?? "neutral") as StatusKey}>
                      {(t.docs.statuses as Record<string, string>)[d.status] ?? d.status}
                    </Badge>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[0.75rem] text-ink-500">
                    {d.waiting_on && !["completed", "voided"].includes(d.status) && (
                      <span className="text-st-pending">
                        {t.docs.waitingOnN.replace("{name}", d.waiting_on)}
                      </span>
                    )}
                    {d.signer_count > 1 && (
                      <span className="tnum">
                        {d.signed_count}/{d.signer_count}
                      </span>
                    )}
                    <span>{fmtDate(d.created_at, tz, locale)}</span>
                  </div>
                </Link>
                {(d.status === "completed" || d.final_pdf_path) && (
                  <DownloadSignedPdf
                    slug={slug}
                    documentId={d.id}
                    title={d.title}
                    variant="ghost"
                    size="icon"
                    iconOnly
                  />
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <NewDocumentModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        slug={slug}
        templates={templates}
        patientId={patientId}
      />
    </div>
  );
}

function MergeModal({
  open,
  onClose,
  slug,
  keepId,
  keepName,
}: {
  open: boolean;
  onClose: () => void;
  slug: string;
  keepId: string;
  keepName: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const { toast } = useToast();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ id: string; full_name: string; phone_e164: string | null }[]>([]);
  const [selected, setSelected] = useState<{ id: string; full_name: string } | null>(null);
  const [pending, start] = useTransition();
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const search = (val: string) => {
    setQ(val);
    setSelected(null);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(async () => {
      if (val.trim().length < 2) {
        setResults([]);
        return;
      }
      const res = await fetch(`/api/c/${slug}/patients/search?q=${encodeURIComponent(val)}`);
      const data = await res.json();
      setResults(
        (data.results ?? []).filter((r: { id: string }) => r.id !== keepId)
      );
    }, 250);
  };

  return (
    <Modal open={open} onClose={onClose} title={t.patients.merge.title}>
      <p className="mb-4 text-[0.8125rem] text-ink-500">{t.patients.merge.hint}</p>
      <Field label={t.patients.merge.searchOther}>
        <Input value={q} onChange={(e) => search(e.target.value)} placeholder={t.patients.searchPlaceholder} />
      </Field>
      <div className="mt-2 grid gap-1">
        {results.map((r) => (
          <button
            key={r.id}
            onClick={() => setSelected(r)}
            className={`flex items-center gap-3 rounded-lg border px-3 py-2 text-start text-sm transition-colors ${
              selected?.id === r.id ? "border-brand-500 bg-brand-50" : "border-line hover:bg-sunken"
            }`}
          >
            <Avatar name={r.full_name} size={28} />
            <span className="flex-1">{r.full_name}</span>
            {r.phone_e164 && (
              <span dir="ltr" className="text-[0.75rem] text-ink-400 tnum">
                {formatPhone(r.phone_e164)}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>
          {t.common.cancel}
        </Button>
        <Button
          disabled={!selected}
          loading={pending}
          onClick={() =>
            start(async () => {
              if (!selected) return;
              const r = await mergePatientsAction(slug, keepId, selected.id);
              if (r.error) {
                toast(t.common.genericError, "error");
                return;
              }
              toast(t.patients.merge.done);
              onClose();
              router.refresh();
            })
          }
        >
          {t.patients.merge.confirm} · {keepName}
        </Button>
      </div>
    </Modal>
  );
}
