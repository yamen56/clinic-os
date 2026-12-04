"use client";

import { useState, useTransition } from "react";
import { RotateCcw } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { restorePatientFileAction } from "../../patients/actions";

/**
 * Restore, on a deleted file's line in the Activity log, while it is in the
 * bin (30 days, migration 0134). It answers the click itself: the button says
 * Restored at once, and the page's own revalidation brings the new line.
 */
export function RestoreFileButton({ slug, fileId }: { slug: string; fileId: string }) {
  const { t } = useI18n();
  const L = t.activityLog;
  const { toast } = useToast();
  const [done, setDone] = useState(false);
  const [pending, start] = useTransition();

  if (done) {
    return (
      <span className="text-[0.75rem] font-medium text-success" data-file-restored>
        {L.restored}
      </span>
    );
  }
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      data-file-restore={fileId}
      onClick={() =>
        start(async () => {
          const r = await restorePatientFileAction(slug, fileId);
          if ("ok" in r) {
            setDone(true);
            toast(L.restoredToast);
          } else {
            toast(r.error === "patient_gone" ? L.restorePatientGone : L.restoreGone, "error");
          }
        })
      }
    >
      <RotateCcw className="h-3.5 w-3.5" />
      {L.restore}
    </Button>
  );
}
