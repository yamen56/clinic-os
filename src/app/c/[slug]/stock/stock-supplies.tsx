"use client";

/*
  What each service uses (0135). The price list, each service with what one of
  it takes off the shelf — a composite filling, a capsule of composite and a
  carpule; an IV drip, a cannula, a giving set and a bag of saline. Set once,
  then the work takes them by itself: chart work when it is done, a service
  billed on its own when its invoice is made.
*/

import { useMemo, useState } from "react";
import { Plus, Search, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Input, Select } from "@/components/ui/input";
import type { ServiceSupplies, StockProduct } from "@/lib/stock";
import { productAmount } from "@/lib/stock-units";

export function SuppliesView({
  services,
  products,
  onSave,
}: {
  services: ServiceSupplies[];
  products: StockProduct[];
  onSave: (service: ServiceSupplies, supplies: { productId: string; qty: number }[]) => Promise<boolean>;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const U = S.supplies;
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<ServiceSupplies | null>(null);
  const nameOf = (s: ServiceSupplies) => (locale === "ar" && s.nameAr ? s.nameAr : s.name);
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const shown = needle ? services.filter((s) => s.name.toLowerCase().includes(needle) || (s.nameAr ?? "").includes(q.trim())) : services;
    const out: { key: string; title: string; list: ServiceSupplies[] }[] = [];
    const add = (key: string, title: string, list: ServiceSupplies[]) => list.length && out.push({ key, title, list });
    const own = shown.filter((s) => !s.chart);
    // The clinic's own services by the section they are filed under, then the chart price lists.
    const sections = [...new Set(own.map((s) => s.section ?? ""))];
    for (const sec of sections) {
      const list = own.filter((s) => (s.section ?? "") === sec);
      const first = list[0];
      add(`own:${sec}`, sec ? (locale === "ar" && first.sectionAr ? first.sectionAr : sec) : U.own, list);
    }
    add("dental", U.dental, shown.filter((s) => s.chart === "dental"));
    add("aesthetic", U.aesthetic, shown.filter((s) => s.chart === "aesthetic"));
    return out;
  }, [services, q, locale, U.own, U.dental, U.aesthetic]);

  if (!services.length) {
    return <Card className="p-6 text-[0.875rem] text-ink-500">{U.empty}</Card>;
  }

  return (
    <div className="grid gap-3" data-supplies>
      <p className="text-[0.8125rem] text-ink-500">
        {U.hint} {U.notShare}
      </p>
      {services.length > 8 && (
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={U.search} className="ps-9" dir="auto" data-supplies-search />
        </div>
      )}
      {groups.map((g) => (
        <Card key={g.key} className="p-0">
          <div className="border-b border-line px-4 py-2 text-[length:max(11px,0.71875rem)] font-semibold uppercase tracking-wide text-ink-500" dir="auto">
            {g.title}
          </div>
          <ul className="divide-y divide-line">
            {g.list.map((s) => (
              <li key={s.id} className="flex items-center gap-3 px-4 py-2.5" data-supplies-service={s.id}>
                <span className="min-w-0 flex-1">
                  <span className="block text-[0.875rem] font-medium" dir="auto">
                    {nameOf(s)}
                  </span>
                  <span className={`block text-[0.75rem] ${s.supplies.length ? "text-ink-700" : "text-ink-400"}`} data-supplies-summary>
                    {s.supplies.length
                      ? s.supplies
                          .map((x) => {
                            const p = byId.get(x.productId);
                            return p ? `${p.name} · ${productAmount(p.unit, x.qty, locale)}` : null;
                          })
                          .filter(Boolean)
                          .join(locale === "ar" ? "، " : ", ")
                      : U.none}
                  </span>
                </span>
                <Button size="sm" variant="outline" onClick={() => setEditing(s)} data-supplies-edit>
                  {U.set}
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      ))}
      {editing && (
        <SuppliesForm
          service={editing}
          name={nameOf(editing)}
          products={products}
          onClose={() => setEditing(null)}
          onSave={async (rows) => {
            if (await onSave(editing, rows)) setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function SuppliesForm({
  service,
  name,
  products,
  onClose,
  onSave,
}: {
  service: ServiceSupplies;
  name: string;
  products: StockProduct[];
  onClose: () => void;
  onSave: (rows: { productId: string; qty: number }[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const S = t.stock;
  const U = S.supplies;
  const active = products.filter((p) => p.active || service.supplies.some((x) => x.productId === p.id));
  const [rows, setRows] = useState<{ productId: string; qty: string }[]>(() => service.supplies.map((x) => ({ productId: x.productId, qty: String(x.qty) })));
  const [busy, setBusy] = useState(false);
  const free = (except?: string) => active.filter((p) => p.id === except || !rows.some((r) => r.productId === p.id));
  const valid = rows.every((r) => r.productId && Number(r.qty) > 0);
  return (
    <Modal
      open
      onClose={onClose}
      title={U.title.replace("{name}", name)}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button
            onClick={async () => {
              setBusy(true);
              await onSave(rows.map((r) => ({ productId: r.productId, qty: Number(r.qty) })));
              setBusy(false);
            }}
            loading={busy}
            disabled={!valid}
            data-supplies-save
          >
            {S.save}
          </Button>
        </>
      }
    >
      {active.length === 0 ? (
        <p className="text-[0.8125rem] text-ink-500">{U.noProducts}</p>
      ) : (
        <div className="grid gap-2" data-supplies-form>
          {rows.length > 0 && (
            <div className="flex gap-2 text-[0.8125rem] font-semibold text-ink-900">
              <span className="min-w-0 flex-1">{U.product}</span>
              <span className="w-32 shrink-0">{U.qty}</span>
              <span className="w-10 shrink-0" />
            </div>
          )}
          {rows.map((r, i) => {
            const p = active.find((x) => x.id === r.productId);
            return (
              <div key={i} className="flex items-center gap-2" data-supplies-row={i}>
                <div className="min-w-0 flex-1">
                    <Select
                      value={r.productId}
                      aria-label={U.product}
                      onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, productId: e.target.value } : x)))}
                      data-supplies-product
                    >
                      {free(r.productId).map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </Select>
                </div>
                <div className="w-32 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <Input
                        type="text"
                        inputMode="decimal"
                        value={r.qty}
                        onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))}
                        dir="ltr"
                        aria-label={U.qty}
                        data-supplies-qty
                      />
                      {p && <span className="shrink-0 text-[0.75rem] text-ink-500">{S.product.units[p.unit]}</span>}
                    </div>
                </div>
                <button
                  type="button"
                  aria-label={U.remove}
                  onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-ctl text-ink-400 hover:bg-sunken hover:text-danger"
                  data-supplies-remove
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            );
          })}
          {free().length > 0 && (
            <div>
              <Button size="sm" variant="outline" onClick={() => setRows((prev) => [...prev, { productId: free()[0].id, qty: "1" }])} data-supplies-add>
                <Plus className="h-4 w-4" />
                {U.add}
              </Button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
