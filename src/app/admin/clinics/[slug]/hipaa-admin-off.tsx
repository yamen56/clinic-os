"use client";

import { useState, useTransition } from "react";
import { ShieldOff } from "lucide-react";
import { adminTurnOffHipaaAction } from "../../actions";
import { useI18n } from "@/lib/i18n/client";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";

/**
 * The agency's way to turn off a clinic's HIPAA mode, for when email stops
 * reaching the clinic.
 *
 * Shown only while the mode is on. A reason is required, and the owners see
 * it (adminTurnOffHipaaAction).
 */
export function HipaaAdminOff({ clinicId }: { clinicId: string }) {
  const { t } = useI18n();
  const a = t.admin;
  const { toast } = useToast();
  const [on, setOn] = useState(true);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, start] = useTransition();

  if (!on) return null;

  const submit = () =>
    start(async () => {
      const r = await adminTurnOffHipaaAction(clinicId, reason);
      if (r.error === "reason") return;
      setOpen(false);
      setOn(false);
      toast(a.hipaaTurnedOff);
    });

  return (
    <div data-admin-hipaa>
      <Card>
        <CardHeader title={a.hipaaOnTitle} sub={a.hipaaOnBody} />
        <div className="px-5 pb-5">
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(true)}
            data-admin-hipaa-off
          >
            <ShieldOff className="size-4" aria-hidden />
            {a.hipaaTurnOff}
          </Button>
        </div>
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          title={a.hipaaTurnOff}
          footer={
            <>
              <Button variant="outline" onClick={() => setOpen(false)}>
                {t.common.cancel}
              </Button>
              <Button
                variant="danger"
                loading={pending}
                disabled={reason.trim().length < 5}
                onClick={submit}
                data-admin-hipaa-confirm
              >
                {a.hipaaTurnOff}
              </Button>
            </>
          }
        >
          <Field label={a.hipaaReason} hint={a.hipaaReasonHint} required>
            <Input
              value={reason}
              maxLength={500}
              autoFocus
              onChange={(e) => setReason(e.target.value)}
              data-admin-hipaa-reason
            />
          </Field>
        </Modal>
      </Card>
    </div>
  );
}
