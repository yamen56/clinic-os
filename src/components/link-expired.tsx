import { Clock } from "lucide-react";
import { en } from "@/lib/i18n/en";
import { ar } from "@/lib/i18n/ar";

/**
 * A patient link a HIPAA-mode clinic has let run out (0132): an invoice or a
 * receipt months after it was settled. It says why and who to ask, and
 * names nobody: not the patient, not what was billed.
 */
export function LinkExpired({ locale }: { locale: "ar" | "en" }) {
  return (
    <main
      dir={locale === "en" ? "ltr" : "rtl"}
      className="theme-light flex min-h-dvh flex-col items-center justify-center gap-3 bg-paper p-6 text-center"
      data-link-expired
    >
      <Clock className="h-10 w-10 text-ink-300" />
      <p className="max-w-sm text-ink-500">{(locale === "en" ? en : ar).visit.expiredDoc}</p>
    </main>
  );
}
