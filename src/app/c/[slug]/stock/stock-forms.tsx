"use client";

/*
  The Stock page's forms: a product, a delivery in, taking out, a batch put
  right, a count of the shelf, the usual products for a clinic's kind of work,
  the companies, and a product's history. Each one answers its parent, which
  sends it to the server and keeps the lists.
*/

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Search, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { Field, Input, Select, Textarea, Toggle } from "@/components/ui/input";
import { fmtDateOnly, fmtMoney } from "@/lib/dates";
import { PRODUCT_CATEGORIES, PRODUCT_UNITS, productAmount, type ProductCategory, type ProductUnit } from "@/lib/stock-units";
import type { StockBatch, StockMove, StockProduct } from "@/lib/stock";
import type { StarterItem } from "@/lib/stock-starters";
import { useFaceCatalog } from "@/components/charts/face/catalog-context";
import { productHistoryAction } from "./actions";
import { num, reasonText, type CompanyRow } from "./stock-shared";

/* -------------------------------------------------------------------------- */

/** Everything that happened to a product, newest first, each use pointing at the patient it went to. */
export function HistoryList({ slug, product, canPatients, onClose }: { slug: string; product: StockProduct; canPatients: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const [moves, setMoves] = useState<StockMove[] | null>(null);

  useEffect(() => {
    let live = true;
    void productHistoryAction(slug, product.id).then((r) => {
      if (live) setMoves(r.moves ?? []);
    });
    return () => {
      live = false;
    };
  }, [slug, product.id]);

  return (
    <Modal open onClose={onClose} title={S.historyTitle.replace("{name}", product.name)} wide>
      {moves === null ? (
        <p className="py-6 text-center text-[0.8125rem] text-ink-500">…</p>
      ) : moves.length === 0 ? (
        <p className="py-6 text-center text-[0.8125rem] text-ink-500">{S.historyEmpty}</p>
      ) : (
        <ul className="divide-y divide-line" data-stock-moves>
          {moves.map((m) => (
            <li key={m.id} className="flex items-start gap-3 py-2 text-[0.8125rem]" data-stock-move={m.kind}>
              <span className="min-w-0 flex-1">
                <span className="font-semibold">{S.moves[m.kind]}</span>
                {m.lot && <bdi className="ms-2 text-ink-500">{m.lot}</bdi>}
                {m.treatment && (
                  <span className="ms-2 text-ink-500" dir="auto">
                    {m.treatment}
                  </span>
                )}
                <span className="block text-[0.75rem] text-ink-500">
                  {fmtDateOnly(m.at.slice(0, 10), locale)}
                  {m.by && ` · ${m.by}`}
                  {m.reason && ` · ${reasonText(m.reason, S.reasons as Record<string, string>)}`}
                </span>
                {canPatients && m.patient && (
                  <Link href={`/c/${slug}/patients/${m.patient.id}`} className="block text-[0.75rem] font-semibold text-brand-700 hover:underline" dir="auto">
                    {m.patient.name}
                  </Link>
                )}
              </span>
              <span className={`shrink-0 font-semibold tnum ${m.qty < 0 ? "text-ink-700" : "text-ok"}`} dir="ltr">
                {m.qty > 0 ? "+" : "−"}
                {productAmount(product.unit, Math.abs(m.qty), locale)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

export function ProductForm({
  product,
  companies,
  face,
  onClose,
  onSave,
}: {
  product: StockProduct | null;
  companies: CompanyRow[];
  /** The clinic has the face chart: a product can be offered on its treatments. */
  face: boolean;
  onClose: () => void;
  onSave: (data: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useI18n();
  const cat = useFaceCatalog();
  const S = t.stock;
  const P = S.product;
  const [name, setName] = useState(product?.name ?? "");
  const [category, setCategory] = useState<ProductCategory>(product?.category ?? (face ? "injectables" : "consumables"));
  const [companyId, setCompanyId] = useState(product?.companyId ?? "");
  const [treatments, setTreatments] = useState<string[]>(product?.treatments ?? []);
  const [unit, setUnit] = useState<ProductUnit>(product?.unit ?? (face ? "u" : "piece"));
  const [packSize, setPackSize] = useState(String(product?.packSize ?? 1));
  const [lowStock, setLowStock] = useState(product?.lowStock == null ? "" : String(product.lowStock));
  const [lastCost, setLastCost] = useState(product?.lastCost == null ? "" : String(product.lastCost));
  const [active, setActive] = useState(product?.active ?? true);
  const [busy, setBusy] = useState(false);
  const valid = name.trim().length > 0 && Number(packSize) > 0;

  const submit = async () => {
    setBusy(true);
    await onSave({
      id: product?.id ?? null,
      name: name.trim(),
      category,
      companyId: companyId || null,
      treatments,
      unit,
      packSize: Number(packSize),
      lowStock: num(lowStock),
      lastCost: num(lastCost),
      active,
    });
    setBusy(false);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={product ? P.titleEdit : P.titleNew}
      wide
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button onClick={() => void submit()} loading={busy} disabled={!valid} data-product-save>
            {S.save}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={P.name}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={P.namePlaceholder} maxLength={80} dir="auto" data-product-name />
        </Field>
        <Field label={P.category}>
          <Select value={category} onChange={(e) => setCategory(e.target.value as ProductCategory)} data-product-category>
            {PRODUCT_CATEGORIES.map((k) => (
              <option key={k} value={k}>
                {S.categories[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={P.unit} hint={product?.everStocked ? P.unitLocked : P.unitHint}>
          <Select value={unit} onChange={(e) => setUnit(e.target.value as ProductUnit)} disabled={!!product?.everStocked} data-product-unit>
            {PRODUCT_UNITS.map((u) => (
              <option key={u} value={u}>
                {P.units[u]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={P.packSize} hint={P.packSizeHint}>
          <Input type="text" inputMode="decimal" value={packSize} onChange={(e) => setPackSize(e.target.value)} dir="ltr" data-product-pack />
        </Field>
        <Field label={P.company}>
          <Select value={companyId} onChange={(e) => setCompanyId(e.target.value)} data-product-company>
            <option value="">{P.noCompany}</option>
            {companies
              .filter((c) => c.active || c.id === companyId)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </Select>
        </Field>
        <Field label={P.lowStock} hint={P.lowStockHint}>
          <Input type="text" inputMode="decimal" value={lowStock} onChange={(e) => setLowStock(e.target.value)} dir="ltr" data-product-low />
        </Field>
        <Field label={P.lastCost} hint={P.lastCostHint}>
          <Input type="text" inputMode="decimal" value={lastCost} onChange={(e) => setLastCost(e.target.value)} dir="ltr" data-product-cost />
        </Field>
      </div>
      {face && (
        <div className="mt-4" data-product-treatments>
          <div className="text-[0.8125rem] font-semibold text-ink-900">{P.treatments}</div>
          <div className="text-xs text-ink-500">{P.treatmentsHint}</div>
          <div className="mt-2 grid gap-1.5 sm:grid-cols-2" dir="ltr">
            {cat.offered.map((x) => (
              <label key={x.key} className="flex min-h-9 items-center gap-2 text-[0.8125rem]">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-brand-600"
                  checked={treatments.includes(x.key)}
                  onChange={(e) => setTreatments((prev) => (e.target.checked ? [...prev, x.key] : prev.filter((k) => k !== x.key)))}
                  data-product-treatment={x.key}
                />
                {x.en}
              </label>
            ))}
          </div>
        </div>
      )}
      {product && (
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-line pt-3">
          <span className="text-[0.8125rem] font-semibold">{P.active}</span>
          <Toggle checked={active} onChange={setActive} label={P.active} />
        </div>
      )}
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

export function ReceiveForm({
  products,
  initial,
  initialPacks,
  currency,
  today,
  onClose,
  onSave,
}: {
  products: StockProduct[];
  initial: string;
  /** From To order: the packs it suggested. */
  initialPacks?: number;
  currency: string;
  today: string;
  onClose: () => void;
  onSave: (data: Record<string, unknown>) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const R = S.receiveForm;
  const [productId, setProductId] = useState(initial || products[0]?.id || "");
  const [packs, setPacks] = useState(String(initialPacks ?? 1));
  const [packPrice, setPackPrice] = useState("");
  const [lot, setLot] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [receivedOn, setReceivedOn] = useState(today);
  const [method, setMethod] = useState("cash");
  /*
    Paid on the day; taken on credit and owed to the company until it is (ذمم,
    0099); or on the shelf already, from before the clinic kept stock here, which
    was paid for then and is no expense now (0135).
  */
  const [payment, setPayment] = useState<"paid" | "owed" | "opening">("paid");
  const [dueOn, setDueOn] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const p = products.find((x) => x.id === productId);
  // What the product last cost fills the price for something already on the shelf.
  useEffect(() => {
    if (payment === "opening" && packPrice.trim() === "" && p?.lastCost != null) setPackPrice(String(Math.round(p.lastCost * p.packSize * 100) / 100));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the choice changes
  }, [payment, productId]);
  const nPacks = Number(packs);
  const price = Number(packPrice || 0);
  const valid = !!p && nPacks > 0 && price >= 0 && packPrice.trim() !== "";
  const qty = p ? nPacks * p.packSize : 0;
  const money = (n: number) => fmtMoney(n, currency, locale);
  const summary =
    p && valid
      ? (payment === "opening" ? R.summaryOpening : price > 0 ? (payment === "paid" ? R.summary : R.summaryOwed) : R.free)
          .replace("{qty}", productAmount(p.unit, qty, locale))
          .replace("{each}", money(price / p.packSize))
          .replace("{total}", money(nPacks * price))
          .replace("{company}", p.company ?? R.theCompany)
      : "";

  const submit = async () => {
    setBusy(true);
    await onSave({
      productId,
      packs: nPacks,
      packPrice: price,
      lot: lot.trim(),
      expiresOn: expiresOn || null,
      receivedOn: receivedOn || null,
      method,
      note: note.trim(),
      paid: payment !== "owed",
      opening: payment === "opening",
      dueOn: payment === "owed" ? dueOn || null : null,
    });
    setBusy(false);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={R.title}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button onClick={() => void submit()} loading={busy} disabled={!valid} data-receive-save>
            {S.save}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label={R.product}>
          <Select value={productId} onChange={(e) => setProductId(e.target.value)} data-receive-product>
            {products.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
                {x.company ? ` · ${x.company}` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={R.packs} hint={p ? `× ${productAmount(p.unit, p.packSize, locale)}` : undefined}>
            <Input type="text" inputMode="decimal" value={packs} onChange={(e) => setPacks(e.target.value)} dir="ltr" data-receive-packs />
          </Field>
          <Field label={`${R.packPrice} (${currency})`}>
            <Input type="text" inputMode="decimal" value={packPrice} onChange={(e) => setPackPrice(e.target.value)} dir="ltr" data-receive-price />
          </Field>
          <Field label={R.lot}>
            <Input value={lot} onChange={(e) => setLot(e.target.value)} placeholder={R.lotPlaceholder} maxLength={40} dir="ltr" data-receive-lot />
          </Field>
          <Field label={R.expiresOn}>
            <Input type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} dir="ltr" data-receive-expires />
          </Field>
          <Field label={R.receivedOn}>
            <Input type="date" value={receivedOn} max={today} onChange={(e) => setReceivedOn(e.target.value)} dir="ltr" data-receive-on />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={R.payment}>
            <Select value={payment} onChange={(e) => setPayment(e.target.value as typeof payment)} data-receive-payment>
              <option value="paid">{R.paidNow}</option>
              <option value="owed">{R.notPaid}</option>
              <option value="opening">{R.opening}</option>
            </Select>
          </Field>
          {payment === "paid" ? (
            <Field label={R.method}>
              <Select value={method} onChange={(e) => setMethod(e.target.value)}>
                {(["cash", "cliq", "card", "transfer", "cheque"] as const).map((m) => (
                  <option key={m} value={m}>
                    {R.methods[m]}
                  </option>
                ))}
              </Select>
            </Field>
          ) : payment === "owed" ? (
            <Field label={R.dueOn} hint={t.common.optional}>
              <Input type="date" value={dueOn} min={receivedOn || today} onChange={(e) => setDueOn(e.target.value)} dir="ltr" data-receive-due />
            </Field>
          ) : null}
        </div>
        <Field label={R.note}>
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className="min-h-14" />
        </Field>
        {summary && (
          <p className="rounded-ctl bg-sunken px-3 py-2 text-[0.8125rem] text-ink-700 tnum" data-receive-summary>
            {summary}
          </p>
        )}
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

/** Taken off the shelf by hand: used in the clinic, wasted or broken, or found expired. */
export function TakeOutForm({
  products,
  initial,
  onClose,
  onSave,
}: {
  products: StockProduct[];
  initial: string;
  onClose: () => void;
  onSave: (data: Record<string, unknown>) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const F = S.takeOutForm;
  const [productId, setProductId] = useState(initial || products[0]?.id || "");
  const [qty, setQty] = useState("1");
  const [reason, setReason] = useState<"used" | "waste" | "expired">("used");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const p = products.find((x) => x.id === productId);
  const n = Number(qty);
  const valid = !!p && n > 0;
  const have = p ? Math.max(0, reason === "expired" ? p.onHand : p.usable) : 0;
  return (
    <Modal
      open
      onClose={onClose}
      title={F.title}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button
            onClick={async () => {
              setBusy(true);
              await onSave({ productId, qty: n, reason, note: note.trim() });
              setBusy(false);
            }}
            loading={busy}
            disabled={!valid}
            data-take-out-save
          >
            {S.save}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label={F.product}>
          <Select value={productId} onChange={(e) => setProductId(e.target.value)} data-take-out-product>
            {products.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name} · {productAmount(x.unit, Math.max(0, x.onHand), locale)}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={p ? `${F.qty} (${S.product.units[p.unit]})` : F.qty}>
            <Input type="text" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} dir="ltr" data-take-out-qty />
          </Field>
          <Field label={F.reason}>
            <Select value={reason} onChange={(e) => setReason(e.target.value as typeof reason)} data-take-out-reason>
              {(["used", "waste", "expired"] as const).map((r) => (
                <option key={r} value={r}>
                  {F.reasons[r]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label={F.note}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} dir="auto" />
        </Field>
        {p && valid && (
          <p className={`rounded-ctl px-3 py-2 text-[0.8125rem] tnum ${n > have ? "bg-st-noshow-soft text-ink-900" : "bg-sunken text-ink-700"}`} data-take-out-summary>
            {n > have ? F.short.replace("{n}", productAmount(p.unit, have, locale)) : F.left.replace("{n}", productAmount(p.unit, Math.round((have - n) * 100) / 100, locale))}
          </p>
        )}
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

export function AdjustForm({
  product,
  batch,
  onClose,
  onSave,
}: {
  product: StockProduct;
  batch: StockBatch;
  onClose: () => void;
  onSave: (data: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useI18n();
  const S = t.stock;
  const A = S.adjustForm;
  const [onHand, setOnHand] = useState(String(batch.onHand));
  const [reason, setReason] = useState<"waste" | "expired" | "count">("waste");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = onHand.trim() !== "" && Number(onHand) >= 0;
  return (
    <Modal
      open
      onClose={onClose}
      title={`${A.title} — ${product.name}${batch.lot ? ` · ${batch.lot}` : ""}`}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button
            onClick={async () => {
              setBusy(true);
              await onSave({ batchId: batch.id, onHand: Number(onHand), reason, note: note.trim() });
              setBusy(false);
            }}
            loading={busy}
            disabled={!valid}
            data-adjust-save
          >
            {S.save}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label={`${A.onHand} (${S.product.units[product.unit]})`}>
          <Input type="text" inputMode="decimal" value={onHand} onChange={(e) => setOnHand(e.target.value)} dir="ltr" data-adjust-on-hand />
        </Field>
        <Field label={A.reason}>
          <Select value={reason} onChange={(e) => setReason(e.target.value as typeof reason)}>
            {(["waste", "expired", "count"] as const).map((r) => (
              <option key={r} value={r}>
                {A.reasons[r]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={A.note}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={250} />
        </Field>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

/**
 * A count of the shelf. Every product in use, what the list says, and a box for
 * what is really there; only what is typed is saved. The difference shows as it
 * is typed, so a slip of a zero is seen before it is saved.
 */
export function CountForm({
  products,
  onClose,
  onSave,
}: {
  products: StockProduct[];
  onClose: () => void;
  onSave: (counts: { productId: string; counted: number }[]) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const C = S.countForm;
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? products.filter((p) => p.name.toLowerCase().includes(needle) || (p.company ?? "").toLowerCase().includes(needle)) : products;
  }, [products, q]);
  const counts = Object.entries(typed)
    .filter(([, v]) => v.trim() !== "" && Number(v) >= 0 && Number.isFinite(Number(v)))
    .map(([productId, v]) => ({ productId, counted: Number(v) }));
  return (
    <Modal
      open
      onClose={onClose}
      title={C.title}
      wide
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button
            onClick={async () => {
              setBusy(true);
              await onSave(counts);
              setBusy(false);
            }}
            loading={busy}
            disabled={counts.length === 0}
            data-count-save
          >
            {C.save.replace("{n}", String(counts.length))}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[0.8125rem] text-ink-500">{C.hint}</p>
      {products.length > 8 && (
        <div className="relative mb-3">
          <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={S.search} className="ps-9" dir="auto" />
        </div>
      )}
      <ul className="divide-y divide-line" data-count-list>
        {shown.map((p) => {
          const v = typed[p.id] ?? "";
          const expected = Math.round(p.onHand * 100) / 100;
          const diff = v.trim() === "" || !Number.isFinite(Number(v)) ? null : Math.round((Number(v) - expected) * 100) / 100;
          return (
            <li key={p.id} className="flex items-center gap-3 py-2" data-count-row={p.id}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[0.875rem] font-medium" dir="auto">
                  {p.name}
                </span>
                <span className="block text-[0.75rem] text-ink-500 tnum">
                  {C.expected.replace("{n}", productAmount(p.unit, expected, locale))}
                  {diff != null && (
                    <span className={`ms-2 font-semibold ${diff === 0 ? "text-ok" : "text-ink-900"}`} data-count-diff={diff}>
                      {diff === 0
                        ? C.same
                        : (diff > 0 ? C.more : C.fewer).replace("{n}", productAmount(p.unit, Math.abs(diff), locale))}
                    </span>
                  )}
                </span>
              </span>
              <div className="w-28 shrink-0">
                <Input
                  type="text"
                  inputMode="decimal"
                  value={v}
                  onChange={(e) => setTyped((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  placeholder={String(Math.max(0, expected))}
                  aria-label={`${C.onShelf} — ${p.name}`}
                  dir="ltr"
                  data-count-input={p.id}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

/** The usual products for the clinic's kind of work, all ticked; untick what the clinic does not keep. */
export function StarterForm({
  items,
  kind,
  have,
  onClose,
  onSave,
}: {
  items: StarterItem[];
  /** The clinic's kind of work, as the sentence reads it. */
  kind: string;
  /** Names already on the list, lower case: not offered twice. */
  have: Set<string>;
  onClose: () => void;
  onSave: (items: StarterItem[]) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const F = S.starterForm;
  const offered = items.filter((x) => !have.has(x.name.toLowerCase()));
  const [picked, setPicked] = useState<Set<string>>(() => new Set(offered.map((x) => x.name)));
  const [busy, setBusy] = useState(false);
  const groups = PRODUCT_CATEGORIES.map((k) => ({ k, list: offered.filter((x) => x.category === k) })).filter((g) => g.list.length);
  const chosen = offered.filter((x) => picked.has(x.name));
  return (
    <Modal
      open
      onClose={onClose}
      title={F.title}
      wide
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {S.cancel}
          </Button>
          <Button
            onClick={async () => {
              setBusy(true);
              await onSave(chosen);
              setBusy(false);
            }}
            loading={busy}
            disabled={chosen.length === 0}
            data-starter-add
          >
            {F.add.replace("{n}", String(chosen.length))}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[0.8125rem] text-ink-500">{F.hint.replace("{kind}", kind)}</p>
      <div className="grid gap-4">
        {groups.map((g) => (
          <div key={g.k}>
            <div className="mb-1 text-[length:max(11px,0.71875rem)] font-semibold uppercase tracking-wide text-ink-500">{S.categories[g.k]}</div>
            <ul className="grid gap-x-4 sm:grid-cols-2">
              {g.list.map((x) => (
                <li key={x.name}>
                  <label className="flex min-h-10 items-center gap-2.5 text-[0.8125rem]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-brand-600"
                      checked={picked.has(x.name)}
                      onChange={(e) =>
                        setPicked((prev) => {
                          const n = new Set(prev);
                          if (e.target.checked) n.add(x.name);
                          else n.delete(x.name);
                          return n;
                        })
                      }
                      data-starter-item={x.name}
                    />
                    <span className="min-w-0 flex-1">
                      <bdi className="font-medium text-ink-900">{x.name}</bdi>
                      <span className="block text-[0.75rem] text-ink-500">
                        {S.order.packOf.replace("{n}", "1").replace("{pack}", productAmount(x.unit, x.packSize, locale))}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */

export function CompaniesForm({
  open,
  companies,
  onClose,
  onSave,
  onDelete,
  onRestore,
  money,
}: {
  open: boolean;
  companies: CompanyRow[];
  onClose: () => void;
  onSave: (data: Record<string, unknown>) => Promise<boolean>;
  onDelete: (c: CompanyRow) => void;
  onRestore: (c: CompanyRow) => void;
  money: (n: number) => string;
}) {
  const { t } = useI18n();
  const S = t.stock;
  const C = S.companyForm;
  const [editing, setEditing] = useState<CompanyRow | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const clear = () => {
    setEditing(null);
    setName("");
    setPhone("");
    setNote("");
  };
  const edit = (c: CompanyRow) => {
    setEditing(c);
    setName(c.name);
    setPhone(c.phone);
    setNote(c.note);
  };
  const add = async () => {
    setBusy(true);
    const data = { name: name.trim(), phone: phone.trim(), note: note.trim() };
    if (await onSave(editing ? { ...data, id: editing.id } : data)) clear();
    setBusy(false);
  };
  return (
    <Modal open={open} onClose={onClose} title={C.title}>
      <div className="grid gap-3" data-companies>
        {companies.length === 0 && <p className="text-[0.8125rem] text-ink-500">{C.none}</p>}
        <ul className="divide-y divide-line">
          {companies.map((c) => (
            <li key={c.id} className={`flex items-center gap-3 py-2 ${c.active ? "" : "opacity-60"}`} data-company={c.id}>
              <span className="min-w-0 flex-1 text-[0.875rem] font-medium" dir="auto">
                {c.name}
                {c.phone && (
                  <span className="ms-2 text-[0.78125rem] text-ink-500" dir="ltr">
                    {c.phone}
                  </span>
                )}
                {c.note && <span className="block text-[0.78125rem] font-normal text-ink-500">{c.note}</span>}
                {c.products > 0 && (
                  <span className="block text-[0.75rem] font-normal text-ink-500 tnum" data-company-summary>
                    {C.summary.replace("{n}", String(c.products)).replace("{spent}", money(c.spent))}
                  </span>
                )}
                {c.owed > 0 && (
                  <span className="block text-[0.75rem] font-semibold text-ink-900 tnum" data-company-to-pay={c.owed}>
                    {C.toPay.replace("{amount}", money(c.owed))}
                  </span>
                )}
              </span>
              <button type="button" onClick={() => edit(c)} className="min-h-10 px-1 text-[0.78125rem] font-semibold text-brand-700 hover:underline" data-company-edit>
                {C.edit}
              </button>
              {c.active ? (
                <button type="button" aria-label={S.delete} onClick={() => onDelete(c)} className="grid h-10 w-10 place-items-center text-ink-400 hover:text-danger" data-company-delete>
                  <Trash2 className="h-4 w-4" />
                </button>
              ) : (
                <button type="button" onClick={() => onRestore(c)} className="min-h-10 px-1 text-[0.78125rem] font-semibold text-brand-700 hover:underline" data-company-restore>
                  {C.restore}
                </button>
              )}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
          <div className="min-w-0 flex-[1_1_10rem]">
            <Field label={C.name}>
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} dir="auto" data-company-name />
            </Field>
          </div>
          <div className="min-w-0 flex-[1_1_8rem]">
            <Field label={C.phone}>
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={40} dir="ltr" inputMode="tel" data-company-phone />
            </Field>
          </div>
          <div className="min-w-0 basis-full">
            <Field label={C.note}>
              <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} dir="auto" data-company-note />
            </Field>
          </div>
          <Button onClick={() => void add()} loading={busy} disabled={!name.trim()} data-company-add>
            {editing ? S.save : C.add}
          </Button>
          {editing && (
            <Button variant="outline" onClick={clear}>
              {C.cancelEdit}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
