"use client";

import { useState, useTransition } from "react";
import { DateTime } from "luxon";
import { Crosshair, Plus, Trash2, Wifi } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Field, Input, Select, Toggle } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { GRACE_CHOICES, RADIUS_CHOICES, type AttendanceSettings, type ClockMode } from "@/lib/attendance/settings";
import { addNetworkAction, removeNetworkAction, saveAttendanceSettingsAction, setClockModeAction } from "../attendance/actions";

type Network = { id: string; ip: string; label: string; lastSeen: string | null };
type Person = { id: string; name: string; clockMode: ClockMode; mustClock: boolean; deal: "percentage" | "on_call" | "salary" | "none" };

function Segmented<T extends number>({ value, options, label, onChange, name }: { value: T; options: readonly T[]; label: (v: T) => string; onChange: (v: T) => void; name: string }) {
  return (
    <div role="radiogroup" className="grid gap-0.5 rounded-ctl bg-ink-900/5 p-0.5" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }} data-att-seg={name}>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          role="radio"
          aria-checked={value === o}
          onClick={() => onChange(o)}
          data-value={o}
          className={`flex h-9 touch-manipulation items-center justify-center rounded-md px-2 text-[0.8125rem] font-semibold tnum transition-colors duration-140 ease-out ${
            value === o ? "bg-segment text-ink-900 shadow-card" : "text-ink-500 hover:text-ink-700"
          }`}
        >
          {label(o)}
        </button>
      ))}
    </div>
  );
}

export function AttendanceSettingsClient({
  slug,
  tz,
  settings,
  networks: initialNetworks,
  people: initialPeople,
}: {
  slug: string;
  tz: string;
  settings: AttendanceSettings;
  networks: Network[];
  people: Person[];
}) {
  const { t, locale } = useI18n();
  const T = t.attendance;
  const { toast } = useToast();
  const [s, setS] = useState(settings);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [locating, setLocating] = useState(false);
  const [saving, startSave] = useTransition();
  const [networks, setNetworks] = useState(initialNetworks);
  const [networkName, setNetworkName] = useState("");
  const [adding, startAdd] = useTransition();
  const [people, setPeople] = useState(initialPeople);
  const placeSet = s.lat !== null && s.lng !== null;

  const locate = () => {
    if (!navigator.geolocation) return toast(T.placeFailed, "error");
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setLocating(false);
        setS((x) => ({ ...x, lat: Number(p.coords.latitude.toFixed(6)), lng: Number(p.coords.longitude.toFixed(6)) }));
        setAccuracy(Math.round(p.coords.accuracy));
      },
      () => {
        setLocating(false);
        toast(T.placeFailed, "error");
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 }
    );
  };

  const save = () =>
    startSave(async () => {
      const r = await saveAttendanceSettingsAction(slug, { on: s.on, ways: s.ways, graceMin: s.graceMin, radiusM: s.radiusM, lat: s.lat, lng: s.lng });
      if (r.error) return toast(t.common.genericError, "error");
      toast(T.saved);
    });

  const addNetwork = () =>
    startAdd(async () => {
      const r = await addNetworkAction(slug, networkName);
      if (r.error === "exists") return toast(T.networkExists, "error");
      if (r.error || !r.ip || !r.id) return toast(t.common.genericError, "error");
      setNetworks((xs) => [...xs, { id: r.id!, ip: r.ip!, label: networkName.trim(), lastSeen: new Date().toISOString() }]);
      setNetworkName("");
      toast(T.networkAdded);
    });

  const removeNetwork = async (n: Network) => {
    setNetworks((xs) => xs.filter((x) => x.id !== n.id));
    const r = await removeNetworkAction(slug, n.id);
    if (r.error) toast(t.common.genericError, "error");
  };

  const setMode = async (p: Person, mode: ClockMode) => {
    setPeople((xs) => xs.map((x) => (x.id === p.id ? { ...x, clockMode: mode } : x)));
    const r = await setClockModeAction(slug, p.id, mode);
    if (r.error) toast(t.common.genericError, "error");
  };

  const when = (iso: string) => DateTime.fromISO(iso).setZone(tz).setLocale(locale === "ar" ? "ar-JO-u-nu-latn" : "en-GB").toFormat("d LLL yyyy");
  const autoClocks = (p: Person) => p.deal !== "percentage" && p.deal !== "on_call";

  return (
    <div className="grid max-w-3xl gap-4" data-att-settings>
      <Card>
        <div className="grid gap-5 p-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-ink-900">{T.onLabel}</div>
              <p className="mt-0.5 text-[0.8125rem] text-ink-500">{T.onHint}</p>
            </div>
            <span data-att-on={s.on ? "on" : "off"}>
              <Toggle checked={s.on} onChange={(on) => setS((x) => ({ ...x, on }))} label={T.onLabel} />
            </span>
          </div>

          {s.on && (
            <>
              <div className="grid gap-2">
                <div className="text-sm font-semibold text-ink-900">{T.waysLabel}</div>
                <p className="-mt-1 text-[0.8125rem] text-ink-500">{T.waysHint}</p>
                <label className="flex cursor-pointer items-start gap-3 rounded-ctl border border-line p-3 hover:bg-sunken" data-att-way="phone">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-brand-600)]"
                    checked={s.ways.includes("phone")}
                    onChange={(e) => setS((x) => ({ ...x, ways: e.target.checked ? ["phone"] : [] }))}
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-ink-900">{T.wayPhone}</span>
                    <span className="block text-[0.8125rem] text-ink-500">{T.wayPhoneHint}</span>
                  </span>
                </label>
                {s.ways.length === 0 && <p className="text-[0.8125rem] text-warning" data-att-need-way>{T.needWay}</p>}
              </div>

              {s.ways.includes("phone") && (
                <>
                  <div className="grid gap-2">
                    <div className="text-sm font-semibold text-ink-900">{T.placeLabel}</div>
                    <div className="flex flex-wrap items-center gap-3">
                      <Button variant="outline" onClick={locate} loading={locating} data-att-locate>
                        <Crosshair className="h-4 w-4" />
                        {T.useHere}
                      </Button>
                      <span className="text-[0.8125rem] text-ink-700" data-att-place={placeSet ? "set" : "unset"}>
                        {placeSet ? (
                          <>
                            <bdi className="tnum" dir="ltr">
                              {s.lat!.toFixed(5)}, {s.lng!.toFixed(5)}
                            </bdi>
                            {accuracy !== null && <span className="ms-2 text-ink-500">{T.placeSet.replace("{m}", String(accuracy))}</span>}
                          </>
                        ) : (
                          T.placeNotSet
                        )}
                      </span>
                    </div>
                    <p className="text-[0.8125rem] text-ink-500">{T.placeHint}</p>
                  </div>

                  <Field label={T.radiusLabel}>
                    <Segmented name="radius" value={s.radiusM} options={RADIUS_CHOICES as readonly number[]} label={(n) => T.meters.replace("{n}", String(n))} onChange={(radiusM) => setS((x) => ({ ...x, radiusM }))} />
                  </Field>

                  <div className="grid gap-2">
                    <div className="text-sm font-semibold text-ink-900">{T.networksLabel}</div>
                    <p className="-mt-1 text-[0.8125rem] text-ink-500">{T.networksHint}</p>
                    {networks.length === 0 ? (
                      <p className="text-[0.8125rem] text-ink-500">{T.noNetworks}</p>
                    ) : (
                      <ul className="divide-y divide-line rounded-ctl border border-line" data-att-networks>
                        {networks.map((n) => (
                          <li key={n.id} className="flex items-center gap-3 px-3 py-2" data-att-network={n.ip}>
                            <Wifi className="h-4 w-4 shrink-0 text-ink-500" />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm text-ink-900">{n.label || <bdi dir="ltr">{n.ip}</bdi>}</div>
                              <div className="text-[0.75rem] text-ink-500">
                                {n.label && (
                                  <bdi dir="ltr" className="me-2">
                                    {n.ip}
                                  </bdi>
                                )}
                                {n.lastSeen ? T.lastSeen.replace("{when}", when(n.lastSeen)) : T.neverSeen}
                              </div>
                            </div>
                            <Button size="icon" variant="ghost" aria-label={T.remove} onClick={() => removeNetwork(n)} data-att-remove-network={n.ip}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="min-w-[12rem] flex-1">
                        <Input value={networkName} maxLength={60} placeholder={T.networkNamePlaceholder} aria-label={T.networkName} onChange={(e) => setNetworkName(e.target.value)} data-att-network-name />
                      </div>
                      <Button variant="outline" onClick={addNetwork} loading={adding} data-att-add-network>
                        <Plus className="h-4 w-4" />
                        {T.addNetwork}
                      </Button>
                    </div>
                  </div>
                  {!placeSet && networks.length === 0 && <p className="text-[0.8125rem] text-warning" data-att-need-place>{T.needPlace}</p>}
                </>
              )}

              <Field label={T.graceLabel}>
                <Segmented name="grace" value={s.graceMin} options={GRACE_CHOICES as readonly number[]} label={(n) => T.graceN.replace("{n}", String(n))} onChange={(graceMin) => setS((x) => ({ ...x, graceMin }))} />
              </Field>
            </>
          )}

          <div className="flex justify-end">
            <Button onClick={save} loading={saving} data-att-save>
              {T.save}
            </Button>
          </div>
        </div>
      </Card>

      {s.on && (
        <Card>
          <div className="border-b border-line px-4 py-3">
            <div className="text-sm font-semibold text-ink-900">{T.whoLabel}</div>
            <p className="mt-0.5 text-[0.8125rem] text-ink-500">{T.whoHint}</p>
          </div>
          <ul className="divide-y divide-line" data-att-people>
            {people.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-3" data-att-person={p.id}>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink-900">{p.name}</div>
                  <div className="text-[0.8125rem] text-ink-500">
                    {T.deals[p.deal]}
                    {p.clockMode === "auto" && ` · ${autoClocks(p) ? T.autoYes : T.autoNo}`}
                  </div>
                </div>
                <Select value={p.clockMode} onChange={(e) => setMode(p, e.target.value as ClockMode)} className="w-auto min-w-[9rem]" aria-label={T.whoLabel} data-att-mode={p.id}>
                  {(["auto", "always", "never"] as const).map((m) => (
                    <option key={m} value={m}>
                      {T.modes[m]}
                    </option>
                  ))}
                </Select>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
