"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Input, Select } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { PatientPicker } from "@/components/appointments/patient-picker";
import { ACTIVITY_GROUPS, type ActivityFilters } from "@/lib/activity-log";

/**
 * The log's filters: a person, a kind of event, a patient and a span of days.
 * They live in the address, so a filtered log can be bookmarked or sent, and
 * a patient's "See all" link lands here already narrowed to them.
 *
 * Each choice answers the click: the field shows it at once, and the list
 * follows when the page arrives.
 */
export function ActivityFilterBar({
  slug,
  filters,
  people,
  patientName,
}: {
  slug: string;
  filters: ActivityFilters;
  people: { id: string; name: string }[];
  patientName: string | null;
}) {
  const { t } = useI18n();
  const L = t.activityLog;
  const router = useRouter();
  const [pending, start] = useTransition();
  const [f, setF] = useState(filters);
  const [patient, setPatient] = useState<{ id: string; name: string } | null>(
    filters.patient ? { id: filters.patient, name: patientName ?? L.removedPatient } : null
  );
  const [picking, setPicking] = useState(false);

  const go = (next: ActivityFilters) => {
    setF(next);
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v) p.set(k, v);
    const s = p.toString();
    start(() => router.push(`/c/${slug}/settings/activity${s ? `?${s}` : ""}`));
  };
  const any = !!(f.person || f.group || f.patient || f.from || f.to);

  return (
    <div className="@container grid gap-2" data-activity-filters aria-busy={pending}>
      <div className="grid gap-2 @lg:grid-cols-2 @4xl:grid-cols-4">
        <Select
          aria-label={L.person}
          value={f.person ?? ""}
          onChange={(e) => go({ ...f, person: e.target.value || null })}
          data-activity-person
        >
          <option value="">{L.everyone}</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <Select
          aria-label={L.group}
          value={f.group ?? ""}
          onChange={(e) => go({ ...f, group: (e.target.value || null) as ActivityFilters["group"] })}
          data-activity-group
        >
          <option value="">{L.allGroups}</option>
          {ACTIVITY_GROUPS.map((g) => (
            <option key={g} value={g}>
              {L.groups[g]}
            </option>
          ))}
        </Select>
        <Input
          type="date"
          aria-label={L.from}
          value={f.from ?? ""}
          max={f.to ?? undefined}
          onChange={(e) => go({ ...f, from: e.target.value || null })}
          data-activity-from
        />
        <Input
          type="date"
          aria-label={L.to}
          value={f.to ?? ""}
          min={f.from ?? undefined}
          onChange={(e) => go({ ...f, to: e.target.value || null })}
          data-activity-to
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {patient ? (
          <span
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface ps-3 pe-1 text-[0.8125rem] text-ink-700"
            data-activity-patient={patient.id}
          >
            {patient.name}
            <button
              type="button"
              aria-label={L.clear}
              className="grid h-7 w-7 place-items-center rounded-full text-ink-400 hover:bg-canvas hover:text-ink-700"
              onClick={() => {
                setPatient(null);
                go({ ...f, patient: null });
              }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
        ) : picking ? (
          <div className="w-full max-w-sm">
            <PatientPicker
              slug={slug}
              autoFocus
              onPick={(p) => {
                setPicking(false);
                setPatient(p);
                go({ ...f, patient: p.id });
              }}
            />
          </div>
        ) : (
          <Button variant="outline" size="sm" onClick={() => setPicking(true)} data-activity-pick-patient>
            {L.onePatient}
          </Button>
        )}
        {any && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setPatient(null);
              setPicking(false);
              go({ person: null, group: null, patient: null, from: null, to: null });
            }}
          >
            {L.clearAll}
          </Button>
        )}
      </div>
    </div>
  );
}
