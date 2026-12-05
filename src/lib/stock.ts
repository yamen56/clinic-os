/**
 * The clinic's stock, on the server (0085; every clinic since 0135).
 *
 * On hand is never stored: it is the sum of the moves, per batch and per
 * product, so a number on the screen can always be taken apart. Units are taken
 * from the batch that expires first; with nothing on hand a use still records —
 * the product was already used — as a move with no batch at the product's last
 * cost, which the Stock page shows as used without stock and the next delivery
 * settles.
 *
 * What takes units out:
 *   - the face chart's product picks (takeStock, which also prices them into the
 *     doctor's share — chart_mark_products);
 *   - a service's supplies, when chart work is done or a service is billed on
 *     its own (the database does this: 0135 triggers and stock_take_invoice);
 *   - a person on the Stock page: used, wasted, expired, or a count.
 * The rules themselves (expiring first, the no-batch line, handing back) live in
 * SQL, stock_take and stock_put_back, so every one of those obeys the same ones.
 *
 * Relative imports only: the worker loads this file (worker/stock-alerts.ts).
 */

import type { PoolClient } from "pg";
import { PRODUCT_CATEGORIES, PRODUCT_UNITS, type ProductCategory, type ProductUnit } from "./stock-units";

export { PRODUCT_CATEGORIES, PRODUCT_UNITS };
export type { ProductCategory, ProductUnit };

/** How soon an expiry is worth saying. */
export const EXPIRY_WARN_DAYS = 60;

export type StockBatch = {
  id: string;
  lot: string;
  expiresOn: string | null;
  receivedOn: string;
  qty: number;
  onHand: number;
  unitCost: number;
  expenseId: string | null;
  /** Taken on credit (0099): what is still owed for it. Null when it was paid on the day; 0 once settled. */
  owed: number | null;
  note: string;
  /** Past its date, by the clinic's clock. Still on hand, but the last thing a use takes. */
  expired: boolean;
  /** Nothing has happened to it since it came in, which is what lets it be deleted. */
  untouched: boolean;
};

export type StockProduct = {
  id: string;
  name: string;
  category: ProductCategory;
  companyId: string | null;
  company: string | null;
  /** The face chart's treatments it is offered on. Empty for everything else. */
  treatments: string[];
  unit: ProductUnit;
  packSize: number;
  lowStock: number | null;
  /** What one unit cost: the last delivery's, or typed before there was one. */
  lastCost: number | null;
  active: boolean;
  /** Everything received, less everything used, returned and adjusted. Below zero: used without stock. */
  onHand: number;
  /** What can still be used: on hand, less whatever sits in an expired batch. */
  usable: number;
  /** On hand but past its date. */
  expired: number;
  /** Stock has moved at least once, so "none left" means it ran out rather than never came. */
  everStocked: boolean;
  /** Units used in the last 30 days, less any handed back: what a month takes. */
  used30: number;
  /** What is on the shelf is worth, at what each batch cost. */
  value: number;
  /** How many services on the price list use it. */
  services: number;
  /** The batch the next use takes from: the one that expires first, with units left. */
  next: { lot: string; expiresOn: string | null } | null;
  batches: StockBatch[];
};

export type Company = {
  id: string;
  name: string;
  phone: string;
  note: string;
  active: boolean;
  /** How many of the clinic's products come from it, archived ones included. */
  products: number;
  /** What every delivery from it cost, at the price each came in at. */
  spent: number;
  /** What the clinic still owes it for deliveries taken on credit (0099). */
  owed: number;
};

const day = (v: unknown): string | null => (v ? String(v).slice(0, 10) : null);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Today by the clinic's clock, as SQL. A batch that expires today is still good today. */
const clinicToday = (clinic: string) => `stock_today(${clinic})`;

/** Units that can still be used, for the product aliased `p`. The no-batch line counts: it is what is owed. */
export const usableSql = (p: string, clinic: string) =>
  `coalesce((select sum(m.qty) from stock_moves m left join stock_batches b on b.id = m.batch_id
     where m.product_id = ${p}.id and (b.expires_on is null or b.expires_on >= ${clinicToday(clinic)})), 0)`;

/**
 * "Running low", once.
 *
 * A product in use counts when what it can still give is at or below its warning
 * level, which with no level set means run out. One that has never had stock is
 * not counted: it has not run out of anything, and a clinic listing its products
 * should not be told so ten times.
 */
export const needsRestockSql = (p: string, clinic: string) =>
  `${p}.active and exists (select 1 from stock_moves m where m.product_id = ${p}.id)
     and ${usableSql(p, clinic)} <= coalesce(${p}.low_stock, 0)`;

/** The same rule, for a product already loaded. */
export const needsRestock = (p: Pick<StockProduct, "active" | "everStocked" | "usable" | "lowStock">) =>
  p.active && p.everStocked && p.usable <= (p.lowStock ?? 0);

/**
 * The clinic's products with what is on hand, batch by batch, in one statement.
 * Dates come back as text: a `date` read through node-pg is a JS Date in the
 * server's zone, which moves it a day west of the clinic.
 */
export async function loadStockProducts(c: PoolClient, clinicId: string, opts: { activeOnly?: boolean; withBatches?: boolean } = {}): Promise<StockProduct[]> {
  const r = await c.query(
    `select p.id, p.name, p.category, p.company_id, co.name as company, p.treatments, p.unit, p.pack_size, p.low_stock, p.last_cost, p.active,
            coalesce((select sum(m.qty) from stock_moves m where m.product_id = p.id), 0)::float as on_hand,
            ${usableSql("p", "$1")}::float as usable,
            exists (select 1 from stock_moves m where m.product_id = p.id) as ever_stocked,
            coalesce((select -sum(m.qty) from stock_moves m
                       where m.product_id = p.id and m.kind in ('use', 'return') and m.at > now() - interval '30 days'), 0)::float as used30,
            (select count(*)::int from service_supplies ss join services s on s.id = ss.service_id and s.active
              where ss.product_id = p.id) as services,
            (select coalesce(json_agg(b order by b.expires_on nulls last, b.received_on, b.created_at), '[]'::json)
               from (select sb.id, sb.lot, sb.expires_on::text as expires_on, sb.received_on::text as received_on, sb.qty::float as qty,
                            sb.unit_cost::float as unit_cost, sb.expense_id, sb.note, sb.created_at,
                            (select (sbl.amount - coalesce((select sum(e.amount) from expenses e where e.bill_id = sbl.id), 0))::float
                               from supplier_bills sbl where sbl.id = sb.bill_id) as owed,
                            coalesce(sb.expires_on < ${clinicToday("$1")}, false) as expired,
                            not exists (select 1 from stock_moves m where m.batch_id = sb.id and m.kind <> 'receive') as untouched,
                            coalesce((select sum(m.qty) from stock_moves m where m.batch_id = sb.id), 0)::float as on_hand
                       from stock_batches sb where sb.product_id = p.id) b
              where $3::boolean or b.on_hand > 0) as batches
       from aesthetic_products p
       left join aesthetic_companies co on co.id = p.company_id
      where p.clinic_id = $1 and ($2::boolean is false or p.active)
      order by p.sort, p.name`,
    [clinicId, !!opts.activeOnly, !!opts.withBatches]
  );
  return r.rows.map((x) => {
    const batches = (x.batches as Record<string, unknown>[]).map((b) => ({
      id: b.id as string,
      lot: (b.lot as string) ?? "",
      expiresOn: day(b.expires_on),
      receivedOn: day(b.received_on)!,
      qty: Number(b.qty),
      onHand: Number(b.on_hand),
      unitCost: Number(b.unit_cost),
      expenseId: (b.expense_id as string) ?? null,
      owed: b.owed == null ? null : Math.max(0, round2(Number(b.owed))),
      note: (b.note as string) ?? "",
      expired: !!b.expired,
      untouched: !!b.untouched,
    }));
    const next = batches.find((b) => b.onHand > 0 && !b.expired) ?? null;
    return {
      id: x.id,
      name: x.name,
      category: x.category,
      companyId: x.company_id ?? null,
      company: x.company ?? null,
      treatments: x.treatments ?? [],
      unit: x.unit,
      packSize: Number(x.pack_size),
      lowStock: x.low_stock == null ? null : Number(x.low_stock),
      lastCost: x.last_cost == null ? null : Number(x.last_cost),
      active: !!x.active,
      onHand: Number(x.on_hand),
      usable: Number(x.usable),
      expired: Math.max(0, round2(Number(x.on_hand) - Number(x.usable))),
      everStocked: !!x.ever_stocked,
      used30: Math.max(0, round2(Number(x.used30))),
      value: round2(batches.reduce((s, b) => s + Math.max(0, b.onHand) * b.unitCost, 0)),
      services: Number(x.services),
      next: next ? { lot: next.lot, expiresOn: next.expiresOn } : null,
      batches,
    };
  });
}

/**
 * A product as somebody without Stock may see it.
 *
 * The chart needs a product's name and what is left of it, and anybody who can
 * open a patient opens the chart. What a clinic pays for its Botox is not theirs
 * to read, and leaving it out of the screen does not keep it out of the page.
 */
export function withoutCosts(p: StockProduct): StockProduct {
  return { ...p, lastCost: null, value: 0, batches: p.batches.map((b) => ({ ...b, unitCost: 0, expenseId: null, owed: null, note: "" })) };
}

export async function loadCompanies(c: PoolClient, clinicId: string): Promise<Company[]> {
  const r = await c.query(
    `select co.id, co.name, co.phone, co.note, co.active,
            (select count(*)::int from aesthetic_products p where p.company_id = co.id) as products,
            coalesce((select sum(b.qty * b.unit_cost) from stock_batches b join aesthetic_products p on p.id = b.product_id
                       where p.company_id = co.id and (b.expense_id is not null or b.bill_id is not null)), 0)::float as spent,
            coalesce((select sum(sbl.amount - coalesce((select sum(e.amount) from expenses e where e.bill_id = sbl.id), 0))
                        from supplier_bills sbl where sbl.company_id = co.id), 0)::float as owed
       from aesthetic_companies co where co.clinic_id = $1 order by co.sort, co.name`,
    [clinicId]
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    phone: x.phone,
    note: x.note,
    active: !!x.active,
    products: Number(x.products),
    spent: round2(Number(x.spent)),
    owed: Math.max(0, round2(Number(x.owed))),
  }));
}

/**
 * A face chart treatment takes `qty` units of a product the doctor picked, the
 * cost frozen on the treatment (chart_mark_products) for the doctor's share.
 * The taking itself is stock_take's (0135): expiring first, expired last, the
 * rest on the no-batch line at the last cost, the product row locked.
 */
export async function takeStock(c: PoolClient, clinicId: string, productId: string, qty: number, markId: string, by: string): Promise<{ cost: number }> {
  const cost = Number(
    (await c.query(`select stock_take($1, $2, $3, $4, null, null, $5, '') as cost`, [clinicId, productId, qty, markId, by])).rows[0].cost
  );
  await c.query(`insert into chart_mark_products (clinic_id, mark_id, product_id, qty, cost) values ($1, $2, $3, $4, $5)`, [clinicId, markId, productId, qty, cost]);
  return { cost };
}

/** A voided treatment's units go back where they came from: each batch, and the no-batch line it overdrew. */
export async function returnStock(c: PoolClient, clinicId: string, markId: string, by: string): Promise<void> {
  await c.query(`select stock_put_back($1, $2, null, false, $3, 'voided')`, [clinicId, markId, by]);
}

/** A mis-tap undone: as if it never happened, so its moves go with it. */
export async function dropStock(c: PoolClient, clinicId: string, markId: string): Promise<void> {
  await c.query(`delete from stock_moves where mark_id = $1 and clinic_id = $2`, [markId, clinicId]);
}

/** An invoice just made takes the supplies of every line that bills a service and is not chart work. */
export async function takeInvoiceSupplies(c: PoolClient, invoiceId: string, by: string): Promise<void> {
  await c.query(`select stock_take_invoice($1, $2)`, [invoiceId, by]);
}

/** One line of a product's history. The patient is there only for somebody who may open patients. */
export type StockMove = {
  id: string;
  kind: "receive" | "use" | "return" | "adjust";
  qty: number;
  at: string;
  lot: string | null;
  reason: string;
  by: string | null;
  patient: { id: string; name: string } | null;
  /** What it was for: the treatment as recorded, or the service billed. */
  treatment: string | null;
};

/**
 * Everything that happened to a product, newest first: the numbers on the Stock
 * page, taken apart. A use names its patient — through the chart entry, or the
 * invoice that billed it — which is what answers a recall: who had lot X.
 */
export async function loadProductMoves(c: PoolClient, clinicId: string, productId: string, withPatients: boolean): Promise<StockMove[]> {
  const r = await c.query(
    `select m.id, m.kind, m.qty::float as qty, m.at, m.reason, b.lot, u.full_name as by_name,
            coalesce(cm.patient_id, inv.patient_id) as patient_id, p.full_name as patient,
            coalesce(cm.label, ii.description, s.name) as label
       from stock_moves m
       left join stock_batches b on b.id = m.batch_id
       left join users u on u.id = m.by_user
       left join chart_marks cm on cm.id = m.mark_id
       left join invoice_items ii on ii.id = m.invoice_item_id
       left join invoices inv on inv.id = ii.invoice_id
       left join services s on s.id = m.service_id
       left join patients p on p.id = coalesce(cm.patient_id, inv.patient_id)
      where m.clinic_id = $1 and m.product_id = $2
      order by m.at desc, m.id
      limit 300`,
    [clinicId, productId]
  );
  return r.rows.map((x) => ({
    id: x.id,
    kind: x.kind,
    qty: Number(x.qty),
    at: new Date(x.at).toISOString(),
    lot: x.lot ?? null,
    reason: x.reason ?? "",
    by: x.by_name ?? null,
    patient: withPatients && x.patient_id ? { id: x.patient_id, name: x.patient ?? "" } : null,
    treatment: x.label ?? null,
  }));
}

/** What each of these treatments used, for the chart. Costs only for a member who sees stock. */
export type MarkProduct = {
  markId: string;
  productId: string;
  name: string;
  company: string | null;
  unit: ProductUnit;
  qty: number;
  cost: number | null;
  /** The lots it came out of, so a recall can be traced to the patient. */
  lots: string[];
};

export async function loadMarkProducts(c: PoolClient, clinicId: string, patientId: string, withCost: boolean): Promise<MarkProduct[]> {
  const r = await c.query(
    `select cmp.mark_id, cmp.product_id, p.name, co.name as company, p.unit, cmp.qty::float as qty, cmp.cost::float as cost,
            coalesce((select array_agg(distinct b.lot order by b.lot) from stock_moves m join stock_batches b on b.id = m.batch_id
                       where m.mark_id = cmp.mark_id and m.product_id = cmp.product_id and m.kind = 'use' and b.lot <> ''), '{}') as lots
       from chart_mark_products cmp
       join chart_marks m on m.id = cmp.mark_id
       join aesthetic_products p on p.id = cmp.product_id
       left join aesthetic_companies co on co.id = p.company_id
      where cmp.clinic_id = $1 and m.patient_id = $2
      order by cmp.created_at`,
    [clinicId, patientId]
  );
  return r.rows.map((x) => ({
    markId: x.mark_id,
    productId: x.product_id,
    name: x.name,
    company: x.company ?? null,
    unit: x.unit,
    qty: Number(x.qty),
    cost: withCost ? Number(x.cost) : null,
    lots: (x.lots as string[]) ?? [],
  }));
}

/* -------------------------------------------------------------------------- *
 *  What each service uses (0135)
 * -------------------------------------------------------------------------- */

export type ServiceSupplies = {
  id: string;
  name: string;
  nameAr: string | null;
  /** The section of the clinic it is filed under, for grouping a long list. */
  section: string | null;
  sectionAr: string | null;
  /** A treatment price from a chart's price list (dental, face) rather than one of the clinic's own services. */
  chart: "dental" | "aesthetic" | null;
  supplies: { productId: string; qty: number }[];
};

/** Every service in use, with what one of it uses. */
export async function loadServiceSupplies(c: PoolClient, clinicId: string): Promise<ServiceSupplies[]> {
  const r = await c.query(
    `select s.id, s.name, s.name_ar, sec.name as section, sec.name_ar as section_ar,
            case when s.chart_key is null then null when s.chart_key like 'aes\\_%' then 'aesthetic' else 'dental' end as chart,
            coalesce((select json_agg(json_build_object('productId', ss.product_id, 'qty', ss.qty::float) order by ss.sort, ss.created_at)
                        from service_supplies ss where ss.service_id = s.id), '[]'::json) as supplies
       from services s
       left join service_sections sec on sec.id = s.section_id
      where s.clinic_id = $1 and s.active
      order by (s.chart_key is not null), (s.section_id is null), sec.sort, sec.name, s.sort, s.name`,
    [clinicId]
  );
  return r.rows.map((x) => ({
    id: x.id,
    name: x.name,
    nameAr: x.name_ar ?? null,
    section: x.section ?? null,
    sectionAr: x.section_ar ?? null,
    chart: x.chart ?? null,
    supplies: (x.supplies as { productId: string; qty: number }[]).map((s) => ({ productId: s.productId, qty: Number(s.qty) })),
  }));
}

/**
 * Something on the shelf that needs a person: running low, run out, about to
 * expire, or expired and still there.
 *
 * `episode` names this occurrence, so it is told once. Running low is keyed by
 * the latest delivery: it is news again only after stock has come in and run
 * down again, not every morning it stays low.
 */
export type StockAttention = {
  kind: "low" | "out" | "expiring" | "expired";
  productId: string;
  name: string;
  unit: ProductUnit;
  /** What is left: usable for low and out, in the batch for the rest. */
  amount: number;
  lot: string | null;
  expiresOn: string | null;
  episode: string;
};

export async function loadStockAttention(c: PoolClient, clinicId: string): Promise<StockAttention[]> {
  const low = (
    await c.query(
      `select p.id, p.name, p.unit, ${usableSql("p", "$1")}::float as usable,
              (select b.id from stock_batches b where b.product_id = p.id order by b.created_at desc limit 1) as last_batch
         from aesthetic_products p
        where p.clinic_id = $1 and ${needsRestockSql("p", "$1")}
        order by p.sort, p.name`,
      [clinicId]
    )
  ).rows;
  const dated = (
    await c.query(
      `select * from (
         select b.id, b.lot, b.expires_on::text as expires_on, p.id as product_id, p.name, p.unit,
                b.expires_on < ${clinicToday("$1")} as expired,
                coalesce((select sum(m.qty) from stock_moves m where m.batch_id = b.id), 0)::float as on_hand
           from stock_batches b join aesthetic_products p on p.id = b.product_id
          where b.clinic_id = $1 and p.active and b.expires_on is not null
            and b.expires_on <= ${clinicToday("$1")} + ${EXPIRY_WARN_DAYS}) x
        where x.on_hand > 0
        order by x.expires_on`,
      [clinicId]
    )
  ).rows;
  return [
    ...low.map((p) => {
      const kind = Number(p.usable) <= 0 ? ("out" as const) : ("low" as const);
      return {
        kind,
        productId: p.id as string,
        name: p.name as string,
        unit: p.unit as ProductUnit,
        amount: Math.max(0, Number(p.usable)),
        lot: null,
        expiresOn: null,
        episode: `stock:${kind}:${p.id}:${p.last_batch ?? "none"}`,
      };
    }),
    ...dated.map((b) => {
      const kind = b.expired ? ("expired" as const) : ("expiring" as const);
      return {
        kind,
        productId: b.product_id as string,
        name: b.name as string,
        unit: b.unit as ProductUnit,
        amount: Number(b.on_hand),
        lot: (b.lot as string) || null,
        expiresOn: b.expires_on as string,
        episode: `stock:${kind}:${b.id}`,
      };
    }),
  ];
}
