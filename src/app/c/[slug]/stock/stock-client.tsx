"use client";

/*
  Stock, as the doctor, the desk and the owner use it — in any clinic.

  Three views, one switch: what is on the shelf, what to order, and what each
  service uses. The shelf is a card per product: what it is, who sells it, what
  is on hand and the batch the next use takes from; running low, run out,
  expiring and used with none on hand say so on the card and at the top.
  Receive stock puts a delivery on hand and records what it cost; Take out is
  for what leaves by hand; Count the shelf puts the whole list right at once.

  Deleting is one tap with an Undo on the toast, no confirm box. The row leaves
  on the tap and comes back if the server says no. Every answer brings the lists
  back as they now stand.
*/

import { useMemo, useState } from "react";
import Link from "next/link";
import { Building2, ChevronDown, ClipboardCheck, History, ListPlus, MinusCircle, MoreHorizontal, PackagePlus, Plus, Search, Tag, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { useToast } from "@/components/ui/toast";
import { Card, PageHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Menu, MenuItem } from "@/components/ui/menu";
import { fmtDateOnly, fmtMoney } from "@/lib/dates";
import { EXPIRY_WARN_DAYS, needsRestock, type ServiceSupplies, type StockBatch, type StockProduct } from "@/lib/stock";
import { PRODUCT_CATEGORIES, productAmount, type ProductCategory, type ProductUnit } from "@/lib/stock-units";
import type { StarterItem } from "@/lib/stock-starters";
import { useFaceCatalog } from "@/components/charts/face/catalog-context";
import { FamilyTag } from "@/components/charts/face/family-tag";
import {
  addStarterAction,
  adjustStockAction,
  countStockAction,
  deleteBatchAction,
  deleteCompanyAction,
  deleteProductAction,
  receiveStockAction,
  restoreBatchAction,
  restoreCompanyAction,
  restoreProductAction,
  saveCompanyAction,
  saveProductAction,
  saveSuppliesAction,
  takeOutAction,
  undoAdjustAction,
} from "./actions";
import { AdjustForm, CompaniesForm, CountForm, HistoryList, ProductForm, ReceiveForm, StarterForm, TakeOutForm } from "./stock-forms";
import { ToOrder } from "./stock-order";
import { SuppliesView } from "./stock-supplies";
import { addDays, type Answer, type CompanyRow } from "./stock-shared";

type View = "shelf" | "order" | "supplies";
const VIEWS: View[] = ["shelf", "order", "supplies"];

export function StockClient({
  slug,
  currency,
  today,
  clinicName,
  products: initialProducts,
  companies: initialCompanies,
  services: initialServices,
  starter,
  starterKind,
  face,
  view: initialView,
  canPatients,
  pricesHref,
  toPayHref,
}: {
  slug: string;
  currency: string;
  today: string;
  clinicName: string;
  products: StockProduct[];
  companies: CompanyRow[];
  services: ServiceSupplies[];
  /** The usual products for the clinic's kind of work. */
  starter: StarterItem[];
  /** That kind of work, as a key of starterForm.kinds. */
  starterKind: string;
  /** The clinic has the face chart: products show and take the treatments they are offered on. */
  face: boolean;
  view?: string;
  canPatients: boolean;
  /** The face chart's prices, for somebody who may set them. A face product's price lives there. */
  pricesHref: string | null;
  /** Where deliveries not paid for yet are paid (Expenses → To pay), for somebody who may record spending. */
  toPayHref: string | null;
}) {
  const { t, locale } = useI18n();
  const cat = useFaceCatalog();
  const S = t.stock;
  const { toast } = useToast();
  const [products, setProducts] = useState(initialProducts);
  const [companies, setCompanies] = useState<CompanyRow[]>(initialCompanies);
  const [services, setServices] = useState(initialServices);
  const [view, setView] = useState<View>(VIEWS.includes(initialView as View) ? (initialView as View) : "shelf");
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | ProductCategory>("all");
  const [editing, setEditing] = useState<StockProduct | "new" | null>(null);
  const [receiving, setReceiving] = useState<{ productId: string; packs?: number } | null>(null);
  const [takingOut, setTakingOut] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState<{ product: StockProduct; batch: StockBatch } | null>(null);
  const [companiesOpen, setCompaniesOpen] = useState(false);
  const [counting, setCounting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [history, setHistory] = useState<StockProduct | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);

  const failure = (error: string) => (S.errors as Record<string, string>)[error] ?? S.failed;

  /*
    The companies come back without the WhatsApp number the page worked out, so
    each keeps the one it had; a company just added or re-numbered has none until
    the page is next opened, which only means To order offers Copy for it.
  */
  const withPhones = (next: Answer["companies"]): CompanyRow[] =>
    (next ?? []).map((c) => {
      const was = companies.find((x) => x.id === c.id);
      return { ...c, phoneE164: was && was.phone === c.phone ? was.phoneE164 : null };
    });

  const apply = (r: Answer, done: string | null, undo?: () => void) => {
    if (r.error) {
      toast(failure(r.error), "error");
      return false;
    }
    if (r.products) setProducts(r.products);
    if (r.companies) setCompanies(withPhones(r.companies));
    if (r.services) setServices(r.services);
    if (done) toast(done, "success", undo ? { label: S.undo, onClick: undo } : undefined);
    return true;
  };

  const show = (v: View) => {
    setView(v);
    // Mirrored into the address, so a refresh or a link opens the same view. No reload.
    const url = new URL(window.location.href);
    if (v === "shelf") url.searchParams.delete("view");
    else url.searchParams.set("view", v);
    window.history.replaceState(window.history.state, "", url);
  };

  const removeProduct = async (p: StockProduct) => {
    const before = products;
    setProducts(before.filter((x) => x.id !== p.id));
    const r = await deleteProductAction(slug, p.id);
    if (r.error) setProducts(before);
    apply(r, (r.outcome === "archived" ? S.archivedToast : S.deleted).replace("{name}", p.name), async () => {
      apply(await restoreProductAction(slug, p.id), S.restored);
    });
  };

  const removeBatch = async (p: StockProduct, b: StockBatch) => {
    const before = products;
    setProducts(before.map((x) => (x.id === p.id ? { ...x, batches: x.batches.filter((y) => y.id !== b.id) } : x)));
    const r = await deleteBatchAction(slug, b.id);
    if (r.error) setProducts(before);
    apply(r, r.billKept ? S.deliveryDeletedBillKept : r.expenseKept ? S.deliveryDeletedKept : S.deliveryDeleted, async () => {
      apply(await restoreBatchAction(slug, b.id), S.restored);
    });
  };

  const removeCompany = async (c: CompanyRow) => {
    const before = companies;
    setCompanies(before.filter((x) => x.id !== c.id));
    const r = await deleteCompanyAction(slug, c.id);
    if (r.error) setCompanies(before);
    apply(r, (r.outcome === "archived" ? S.archivedToast : S.deleted).replace("{name}", c.name), async () => {
      apply(await restoreCompanyAction(slug, c.id), S.restored);
    });
  };

  const soon = addDays(today, EXPIRY_WARN_DAYS);
  const state = (p: StockProduct) => ({
    out: p.active && p.everStocked && p.usable <= 0,
    owed: p.onHand < 0 ? -p.onHand : 0,
    low: p.active && p.usable > 0 && p.lowStock != null && p.usable <= p.lowStock,
    expiring: p.batches.filter((b) => b.onHand > 0 && !b.expired && b.expiresOn && b.expiresOn <= soon).length,
  });
  const inUse = products.filter((p) => p.active);
  const archived = products.filter((p) => !p.active);
  const alerts = useMemo(() => {
    const live = products.filter((p) => p.active);
    const all = live.map(state);
    return {
      order: live.filter(needsRestock).length,
      expiring: all.reduce((n, x) => n + x.expiring, 0),
      owed: all.filter((x) => x.owed > 0).length,
      value: Math.round(live.reduce((s, p) => s + p.value, 0) * 100) / 100,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `state` reads only `soon`, which follows `today`
  }, [products, soon]);
  // What the clinic still owes its companies for deliveries taken on credit (0099).
  const toPay = Math.round(companies.reduce((s, c) => s + c.owed, 0) * 100) / 100;

  const kinds = PRODUCT_CATEGORIES.filter((k) => inUse.some((p) => p.category === k));
  const needle = q.trim().toLowerCase();
  const shown = inUse.filter(
    (p) =>
      (kind === "all" || p.category === kind) &&
      (!needle || p.name.toLowerCase().includes(needle) || (p.company ?? "").toLowerCase().includes(needle))
  );

  const amount = (u: ProductUnit, n: number) => productAmount(u, n, locale);
  const money = (n: number) => fmtMoney(n, currency, locale);
  const have = useMemo(() => new Set(products.map((p) => p.name.trim().toLowerCase())), [products]);
  const kindWord = (S.starterForm.kinds as Record<string, string>)[starterKind] ?? S.starterForm.kinds.general;

  const chip = "rounded-full px-3 py-1 text-[0.78125rem] font-semibold";

  return (
    <div data-stock>
      <PageHeader
        title={S.title}
        sub={S.sub}
        action={
          <>
            <Button onClick={() => setReceiving({ productId: inUse[0]?.id ?? "" })} disabled={!inUse.length} data-stock-receive>
              <PackagePlus className="h-4 w-4" />
              {S.receive}
            </Button>
            <Button variant="outline" onClick={() => setTakingOut(inUse[0]?.id ?? "")} disabled={!inUse.length} data-stock-take-out>
              <MinusCircle className="h-4 w-4" />
              {S.takeOut}
            </Button>
            <Menu
              label={S.more}
              align="end"
              buttonClassName="inline-flex h-10 min-w-10 touch-manipulation items-center justify-center gap-1.5 rounded-ctl border border-line bg-surface px-3 text-[0.8125rem] font-semibold text-ink-900 transition-colors hover:bg-brand-50"
              trigger={() => (
                <span className="inline-flex items-center gap-1.5" data-stock-more>
                  <MoreHorizontal className="h-4 w-4" />
                  <span className="max-sm:sr-only">{S.more}</span>
                </span>
              )}
            >
              {(close) => (
                <div data-stock-menu>
                  <MenuItem
                    icon={<ClipboardCheck />}
                    disabled={!inUse.length}
                    onClick={() => {
                      close();
                      setCounting(true);
                    }}
                  >
                    {S.count}
                  </MenuItem>
                  <MenuItem
                    icon={<ListPlus />}
                    onClick={() => {
                      close();
                      setStarting(true);
                    }}
                  >
                    {S.starter}
                  </MenuItem>
                  <MenuItem
                    icon={<Building2 />}
                    onClick={() => {
                      close();
                      setCompaniesOpen(true);
                    }}
                  >
                    {S.companies}
                  </MenuItem>
                  {pricesHref && (
                    <MenuItem icon={<Tag />} href={pricesHref}>
                      {S.prices}
                    </MenuItem>
                  )}
                </div>
              )}
            </Menu>
          </>
        }
      />

      {(alerts.order > 0 || alerts.expiring > 0 || alerts.owed > 0 || toPay > 0 || alerts.value > 0) && (
        <div className="mb-4 flex flex-wrap gap-2" data-stock-alerts>
          {alerts.order > 0 && (
            <button type="button" onClick={() => show("order")} className={`${chip} bg-st-noshow-soft text-ink-900 hover:underline`} data-stock-to-order={alerts.order}>
              {S.alerts.low.replace("{n}", String(alerts.order))}
            </button>
          )}
          {alerts.expiring > 0 && <span className={`${chip} bg-st-noshow-soft text-ink-900`}>{S.alerts.expiring.replace("{n}", String(alerts.expiring))}</span>}
          {alerts.owed > 0 && <span className={`${chip} bg-danger-soft text-danger`}>{S.alerts.owed.replace("{n}", String(alerts.owed))}</span>}
          {/* Money, not units: what the companies are still owed for deliveries taken on credit. */}
          {toPay > 0 &&
            (toPayHref ? (
              <Link href={toPayHref} className={`${chip} bg-sunken text-ink-900 hover:underline`} data-stock-to-pay={toPay}>
                {S.alerts.toPay.replace("{amount}", money(toPay))}
              </Link>
            ) : (
              <span className={`${chip} bg-sunken text-ink-900`} data-stock-to-pay={toPay}>
                {S.alerts.toPay.replace("{amount}", money(toPay))}
              </span>
            ))}
          {alerts.value > 0 && (
            <span className={`${chip} bg-sunken text-ink-700 tnum`} data-stock-value={alerts.value}>
              {S.figures.value.replace("{amount}", money(alerts.value))}
            </span>
          )}
        </div>
      )}

      <div role="tablist" aria-label={S.title} className="mb-4 inline-flex max-w-full overflow-x-auto rounded-full bg-ink-900/5 p-0.5">
        {VIEWS.map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={view === v}
            onClick={() => show(v)}
            data-stock-tab={v}
            className={`flex min-h-9 touch-manipulation items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-1.5 text-[0.8125rem] font-semibold transition-colors duration-140 ease-out ${
              view === v ? "bg-segment text-ink-900 shadow-card" : "text-ink-500 hover:text-ink-700"
            }`}
          >
            {S.tabs[v]}
            {v === "order" && alerts.order > 0 && <span className="text-[0.75rem] font-medium text-ink-400 tnum">{alerts.order}</span>}
            {v === "shelf" && inUse.length > 0 && <span className="text-[0.75rem] font-medium text-ink-400 tnum">{inUse.length}</span>}
          </button>
        ))}
      </div>

      {view === "order" ? (
        <ToOrder products={inUse} companies={companies} clinicName={clinicName} onReceive={(productId, packs) => setReceiving({ productId, packs })} />
      ) : view === "supplies" ? (
        <SuppliesView
          services={services}
          products={products}
          onSave={async (svc, supplies) => {
            const r = await saveSuppliesAction(slug, { serviceId: svc.id, supplies });
            return apply(r, S.supplies.done.replace("{name}", locale === "ar" && svc.nameAr ? svc.nameAr : svc.name));
          }}
        />
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            {inUse.length > 6 && (
              <div className="relative min-w-0 flex-[1_1_14rem]">
                <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={S.search} className="ps-9" dir="auto" data-stock-search />
              </div>
            )}
            {kinds.length > 1 && (
              <div className="min-w-0 flex-[0_1_14rem]">
                <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label={S.product.category} data-stock-kind>
                  <option value="all">{S.allKinds}</option>
                  {kinds.map((k) => (
                    <option key={k} value={k}>
                      {S.categories[k]}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <Button variant="outline" onClick={() => setEditing("new")} className="ms-auto" data-stock-new-product>
              <Plus className="h-4 w-4" />
              {S.newProduct}
            </Button>
          </div>

          {inUse.length === 0 ? (
            <div data-stock-empty>
              <Card className="flex flex-wrap items-center gap-3 p-6">
                <p className="min-w-0 flex-[1_1_18rem] text-[0.875rem] text-ink-500">{S.empty}</p>
                {starter.some((x) => !have.has(x.name.toLowerCase())) && (
                  <Button onClick={() => setStarting(true)} data-stock-starter>
                    <ListPlus className="h-4 w-4" />
                    {S.starter}
                  </Button>
                )}
              </Card>
            </div>
          ) : shown.length === 0 ? (
            <Card className="p-6 text-[0.875rem] text-ink-500">{S.emptySearch}</Card>
          ) : (
            /* Two columns once the room is wide enough, whatever the screen: the page can sit beside a sidebar. */
            <div className="@container">
              <div className="grid gap-3 @3xl:grid-cols-2">
                {shown.map((p) => {
                  const st = state(p);
                  const batchesShown = open.has(p.id);
                  return (
                    <Card key={p.id} className="p-4">
                      <div data-stock-product={p.id} data-stock-category={p.category}>
                        <div className="flex items-start gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="text-[0.9375rem] font-semibold" dir="auto">
                              {p.name}
                            </div>
                            <div className="text-[0.78125rem] text-ink-500" dir="auto">
                              {[p.company ?? S.product.noCompany, S.categories[p.category]].join(" · ")}
                            </div>
                          </div>
                          <div className="text-end">
                            <div className="text-[length:max(11px,0.71875rem)] font-semibold uppercase tracking-wide text-ink-500">{S.onHand}</div>
                            <div className={`text-[1.25rem] font-bold tnum ${st.out ? "text-danger" : ""}`} data-stock-on-hand={p.onHand}>
                              {amount(p.unit, Math.max(0, p.onHand))}
                            </div>
                          </div>
                        </div>
                        {face && p.treatments.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {p.treatments.map((k) => {
                              const tr = cat.byKey.get(k);
                              return tr ? <FamilyTag key={k} family={tr.family} label={tr.en} /> : null;
                            })}
                          </div>
                        )}
                        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.78125rem]">
                          {p.next && (
                            <span className="text-ink-700">
                              {p.next.lot
                                ? S.next.replace("{lot}", p.next.lot).replace("{date}", p.next.expiresOn ? fmtDateOnly(p.next.expiresOn, locale) : S.noExpiry)
                                : S.nextNoLot.replace("{date}", p.next.expiresOn ? fmtDateOnly(p.next.expiresOn, locale) : S.noExpiry)}
                            </span>
                          )}
                          {st.out && <span className="font-semibold text-danger">{S.out}</span>}
                          {st.low && <span className="font-semibold text-ink-900">{S.low}</span>}
                          {st.expiring > 0 && <span className="font-semibold text-ink-900">{S.expiring}</span>}
                          {p.expired > 0 && (
                            <span className="font-semibold text-danger" data-stock-expired={p.expired}>
                              {S.expiredOnHand.replace("{n}", amount(p.unit, p.expired))}
                            </span>
                          )}
                          {st.owed > 0 && <span className="font-semibold text-danger">{S.owed.replace("{n}", amount(p.unit, st.owed))}</span>}
                        </div>
                        {(p.used30 > 0 || p.services > 0) && (
                          <div className="mt-1 flex flex-wrap gap-x-3 text-[0.75rem] text-ink-500 tnum">
                            {p.used30 > 0 && <span data-stock-used30={p.used30}>{S.figures.used30.replace("{n}", amount(p.unit, p.used30))}</span>}
                            {p.services > 0 && (
                              <button type="button" onClick={() => show("supplies")} className="hover:underline" data-stock-used-by={p.services}>
                                {p.services === 1 ? S.usedByOne : S.usedBy.replace("{n}", String(p.services))}
                              </button>
                            )}
                          </div>
                        )}
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <Button size="sm" onClick={() => setReceiving({ productId: p.id })} disabled={!p.active}>
                            {S.receive}
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => setTakingOut(p.id)} data-stock-card-take-out>
                            {S.takeOut}
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => setEditing(p)}>
                            {S.edit}
                          </Button>
                          <Button size="sm" variant="outline" onClick={() => setHistory(p)} aria-label={S.history} data-stock-history>
                            <History className="h-3.5 w-3.5" />
                            <span className="max-sm:sr-only">{S.history}</span>
                          </Button>
                          <Button size="sm" variant="ghost" aria-label={S.delete} onClick={() => void removeProduct(p)} data-stock-delete>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                          {p.batches.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setOpen((prev) => {
                                  const n = new Set(prev);
                                  if (n.has(p.id)) n.delete(p.id);
                                  else n.add(p.id);
                                  return n;
                                })
                              }
                              className="ms-auto inline-flex min-h-9 items-center gap-1 text-[0.78125rem] font-semibold text-brand-700 hover:underline"
                            >
                              {batchesShown ? S.hideBatches : S.showBatches.replace("{n}", String(p.batches.length))}
                              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${batchesShown ? "rotate-180" : ""}`} />
                            </button>
                          )}
                        </div>
                        {batchesShown && (
                          <div className="mt-3 overflow-x-auto">
                            <table className="w-full text-[0.78125rem]">
                              <thead>
                                <tr className="text-start text-ink-500">
                                  <th className="px-2 py-1 text-start font-semibold">{S.lot}</th>
                                  <th className="px-2 py-1 text-start font-semibold">{S.expires}</th>
                                  <th className="px-2 py-1 text-end font-semibold">{S.received}</th>
                                  <th className="px-2 py-1 text-end font-semibold">{S.left}</th>
                                  <th className="px-2 py-1 text-end font-semibold">{S.unitCost}</th>
                                  <th />
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line">
                                {p.batches.map((b) => {
                                  const expired = !!b.expiresOn && b.expiresOn < today;
                                  return (
                                    <tr key={b.id} data-stock-batch={b.id}>
                                      <td className="px-2 py-1.5">
                                        {/* A lot is Latin whatever the page: isolated, so it does not run into the date beside it. */}
                                        {b.lot ? <bdi>{b.lot}</bdi> : <span className="text-ink-500">{S.noLot}</span>}
                                        {b.owed != null && b.owed > 0.005 && (
                                          <span
                                            className="ms-2 whitespace-nowrap rounded-full bg-sunken px-2 py-0.5 text-[length:max(11px,0.6875rem)] font-semibold text-ink-700"
                                            data-batch-unpaid={b.owed}
                                          >
                                            {S.unpaidBatch.replace("{amount}", money(b.owed))}
                                          </span>
                                        )}
                                      </td>
                                      <td className={`px-2 py-1.5 tnum ${expired ? "font-semibold text-danger" : ""}`}>
                                        {b.expiresOn ? fmtDateOnly(b.expiresOn, locale) : "—"}
                                        {expired && ` · ${S.expired}`}
                                      </td>
                                      <td className="px-2 py-1.5 text-end tnum">{amount(p.unit, b.qty)}</td>
                                      <td className="px-2 py-1.5 text-end font-semibold tnum">{amount(p.unit, b.onHand)}</td>
                                      <td className="px-2 py-1.5 text-end tnum">{money(b.unitCost)}</td>
                                      <td className="px-2 py-1.5 text-end">
                                        <span className="inline-flex items-center gap-3">
                                          <button
                                            type="button"
                                            onClick={() => setAdjusting({ product: p, batch: b })}
                                            className="min-h-8 text-[0.75rem] font-semibold text-brand-700 hover:underline"
                                          >
                                            {S.adjust}
                                          </button>
                                          {b.untouched && (
                                            <button type="button" aria-label={S.delete} onClick={() => void removeBatch(p, b)} className="text-ink-400 hover:text-danger" data-batch-delete>
                                              <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                          )}
                                        </span>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </Card>
                  );
                })}
              </div>
            </div>
          )}

          {archived.length > 0 && (
            <div className="mt-4" data-stock-archived>
              <button
                type="button"
                onClick={() => setArchivedOpen((v) => !v)}
                className="inline-flex min-h-10 items-center gap-1 text-[0.8125rem] font-semibold text-ink-700 hover:text-ink-900"
              >
                {S.archived.replace("{n}", String(archived.length))}
                <ChevronDown className={`h-3.5 w-3.5 transition-transform ${archivedOpen ? "rotate-180" : ""}`} />
              </button>
              {archivedOpen && (
                <Card className="mt-2">
                  <ul className="divide-y divide-line">
                    {archived.map((p) => (
                      <li key={p.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5" data-stock-archived-product={p.id}>
                        <span className="min-w-0 flex-1 text-[0.875rem]" dir="auto">
                          {p.name}
                          {p.company && <span className="ms-2 text-[0.78125rem] text-ink-500">{p.company}</span>}
                        </span>
                        <Button size="sm" variant="outline" onClick={() => setHistory(p)}>
                          {S.history}
                        </Button>
                        <Button size="sm" variant="outline" onClick={async () => apply(await restoreProductAction(slug, p.id), S.restored)} data-stock-restore>
                          {S.restore}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
            </div>
          )}
        </>
      )}

      {editing && (
        <ProductForm
          product={editing === "new" ? null : editing}
          companies={companies}
          face={face}
          onClose={() => setEditing(null)}
          onSave={async (data) => {
            const r = await saveProductAction(slug, data);
            if (apply(r, S.saved)) setEditing(null);
          }}
        />
      )}
      {receiving !== null && (
        <ReceiveForm
          products={inUse}
          initial={receiving.productId}
          initialPacks={receiving.packs}
          currency={currency}
          today={today}
          onClose={() => setReceiving(null)}
          onSave={async (data) => {
            const r = await receiveStockAction(slug, data);
            if (apply(r, S.receiveForm.done)) setReceiving(null);
          }}
        />
      )}
      {takingOut !== null && (
        <TakeOutForm
          products={inUse}
          initial={takingOut}
          onClose={() => setTakingOut(null)}
          onSave={async (data) => {
            const r = await takeOutAction(slug, data);
            if (apply(r, S.takeOutForm.done)) setTakingOut(null);
          }}
        />
      )}
      {adjusting && (
        <AdjustForm
          product={adjusting.product}
          batch={adjusting.batch}
          onClose={() => setAdjusting(null)}
          onSave={async (data) => {
            const r = await adjustStockAction(slug, data);
            const undo = r.moveId
              ? async () => {
                  apply(await undoAdjustAction(slug, r.moveId!), S.restored);
                }
              : undefined;
            if (apply(r, S.adjustForm.done, undo)) setAdjusting(null);
          }}
        />
      )}
      {counting && (
        <CountForm
          products={inUse}
          onClose={() => setCounting(false)}
          onSave={async (counts) => {
            const r = await countStockAction(slug, { counts });
            if (apply(r, r.changed ? S.countForm.done.replace("{n}", String(r.changed)) : S.countForm.nothing)) setCounting(false);
          }}
        />
      )}
      {starting && (
        <StarterForm
          items={starter}
          kind={kindWord}
          have={have}
          onClose={() => setStarting(false)}
          onSave={async (items) => {
            const r = await addStarterAction(slug, { items });
            if (apply(r, S.starterForm.done.replace("{n}", String(r.changed ?? items.length)))) setStarting(false);
          }}
        />
      )}
      <CompaniesForm
        open={companiesOpen}
        companies={companies}
        onClose={() => setCompaniesOpen(false)}
        onSave={async (data) => apply(await saveCompanyAction(slug, data), S.saved)}
        onDelete={(c) => void removeCompany(c)}
        onRestore={async (c) => {
          apply(await restoreCompanyAction(slug, c.id), S.restored);
        }}
        money={money}
      />
      {history && <HistoryList slug={slug} product={history} canPatients={canPatients} onClose={() => setHistory(null)} />}
    </div>
  );
}
