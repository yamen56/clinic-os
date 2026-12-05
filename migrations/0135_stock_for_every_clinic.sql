-- Stock for every clinic.
--
-- Yamen, 2026-12-05: "make the stock usable for all types of clinics not just
-- the aesthetic … it should be completely functional, not just usable and for
-- show — we want the clinics to really benefit from it".
--
-- Stock was the face chart's (0085): Botox and fillers, counted in units and
-- syringes, used only by a treatment on the face chart. Every clinic has a
-- shelf — gloves and gauze, anaesthetic carpules and composite, vaccines,
-- cannulas and IV fluids, eye drops, creams it sells — and every clinic records
-- the work that empties it. So:
--
--   1. A product can be anything a clinic keeps, counted in what it is used in
--      (a pair of gloves, a carpule, an ampoule, a tablet), and filed under one
--      of a few kinds so a long shelf can be read.
--
--   2. A service on the price list says what one of it uses (`service_supplies`):
--      a composite filling uses a capsule of composite and a carpule; an IV drip
--      a cannula, a giving set and a bag of saline. The work takes them itself:
--
--        - chart work (tooth, face, or the treatment record every clinic has)
--          when it is recorded as done, and puts them back when it is voided or
--          undone. A database trigger does this, so every place that records
--          work — and every place written later — obeys it the same way;
--        - a line on an invoice that is not chart work, when the invoice is
--          made (the app), and puts them back when the invoice is cancelled or
--          deleted (a trigger, for the same reason).
--
--      Supplies never touch a doctor's share. The face chart's own product
--      picks still do (chart_mark_products, 0081); the materials cost that once
--      did for every treatment was removed on purpose (0083) and stays removed.
--
--   3. One implementation of the ledger's rules — the batch that expires first
--      goes first, a shortfall waits on the no-batch line for the next delivery,
--      units handed back go to the delivery that settled them — in SQL, used by
--      the triggers and the app alike.
--
-- The tables keep their 0085 names (aesthetic_products, aesthetic_companies):
-- renaming them is a rewrite of every query for no change in behaviour.

------------------------------------------------------------------------------
-- 1. What a product is, for any clinic
------------------------------------------------------------------------------
alter table aesthetic_products drop constraint if exists aesthetic_products_unit_check;
alter table aesthetic_products add constraint aesthetic_products_unit_check check (unit in (
  'piece', 'pair', 'box', 'pack', 'kit', 'sheet', 'roll', 'strip',
  'tablet', 'capsule', 'sachet', 'ampoule', 'vial', 'carpule', 'syringe', 'bottle', 'tube', 'bag',
  'ml', 'g', 'u', 'thread'
));

-- Every product so far is a face chart product: they are filed as injectables
-- by the column's first default, with no UPDATE, and new ones start as consumables.
alter table aesthetic_products add column if not exists category text not null default 'injectables';
alter table aesthetic_products alter column category set default 'consumables';
alter table aesthetic_products drop constraint if exists aesthetic_products_category_check;
alter table aesthetic_products add constraint aesthetic_products_category_check
  check (category in ('consumables', 'medicines', 'materials', 'injectables', 'retail', 'other'));

comment on table aesthetic_products is
  'Everything a clinic keeps on its shelf (0085, every clinic since 0135). The name is historical.';
comment on table aesthetic_companies is
  'The companies a clinic buys its stock from (0085, every clinic since 0135). The name is historical.';

------------------------------------------------------------------------------
-- 2. What one of a service uses
------------------------------------------------------------------------------
create table if not exists service_supplies (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references clinics(id) on delete cascade,
  service_id uuid not null references services(id) on delete cascade,
  product_id uuid not null references aesthetic_products(id) on delete cascade,
  qty numeric(10, 2) not null check (qty > 0 and qty <= 10000),
  sort integer not null default 0,
  created_at timestamptz not null default now(),
  unique (service_id, product_id)
);
create index if not exists service_supplies_product_idx on service_supplies (product_id);

alter table service_supplies enable row level security;
drop policy if exists tenant_isolation on service_supplies;
create policy tenant_isolation on service_supplies for all to clinicos_app
  using (app_is_admin() or clinic_id = app_clinic_id())
  with check (app_is_admin() or clinic_id = app_clinic_id());

------------------------------------------------------------------------------
-- 3. What a move was for
------------------------------------------------------------------------------
-- The service whose supplies these units were. Null on the face chart's own
-- product picks, on deliveries and on corrections.
alter table stock_moves add column if not exists service_id uuid references services(id) on delete set null;
-- The invoice line that took them, for work billed without being charted.
alter table stock_moves add column if not exists invoice_item_id uuid references invoice_items(id) on delete set null;
create index if not exists stock_moves_item_idx on stock_moves (invoice_item_id) where invoice_item_id is not null;
-- "Used in the last 30 days" and "what was used this month" read by time.
create index if not exists stock_moves_use_idx on stock_moves (clinic_id, at) where kind in ('use', 'return');

------------------------------------------------------------------------------
-- 4. The ledger's rules
------------------------------------------------------------------------------

-- Today in the clinic's own calendar. A batch that expires today is still good today.
create or replace function stock_today(p_clinic uuid) returns date language sql stable as
$$ select (now() at time zone (select timezone from clinics where id = p_clinic))::date $$;

/*
  Take `p_qty` of a product: from the batch that expires first, then the next;
  expired batches last, not never — what was used is recorded, because it was.
  Whatever is not on hand is taken at the product's last cost with no batch,
  and the next delivery settles it. The product row is locked first, so two
  takes at once never share the last units. Answers what the units cost.
*/
create or replace function stock_take(
  p_clinic uuid, p_product uuid, p_qty numeric,
  p_mark uuid, p_item uuid, p_service uuid, p_by uuid, p_reason text default ''
) returns numeric language plpgsql as $$
declare
  v_last numeric;
  v_left numeric := round(coalesce(p_qty, 0), 2);
  v_cost numeric := 0;
  v_take numeric;
  b record;
begin
  if v_left <= 0 then return 0; end if;
  select last_cost into v_last from aesthetic_products where id = p_product and clinic_id = p_clinic for update;
  if not found then return 0; end if;
  for b in
    select sb.id, sb.unit_cost,
           coalesce((select sum(m.qty) from stock_moves m where m.batch_id = sb.id), 0) as on_hand
      from stock_batches sb
     where sb.product_id = p_product and sb.clinic_id = p_clinic
     order by coalesce(sb.expires_on < stock_today(p_clinic), false), sb.expires_on nulls last, sb.received_on, sb.created_at
  loop
    exit when v_left <= 0;
    continue when b.on_hand <= 0;
    v_take := least(v_left, b.on_hand);
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, mark_id, invoice_item_id, service_id, by_user, reason)
    values (p_clinic, p_product, b.id, 'use', -v_take, b.unit_cost, p_mark, p_item, p_service, p_by, coalesce(p_reason, ''));
    v_cost := v_cost + v_take * b.unit_cost;
    v_left := round(v_left - v_take, 2);
  end loop;
  if v_left > 0 then
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, mark_id, invoice_item_id, service_id, by_user, reason)
    values (p_clinic, p_product, null, 'use', -v_left, coalesce(v_last, 0), p_mark, p_item, p_service, p_by, coalesce(p_reason, ''));
    v_cost := v_cost + v_left * coalesce(v_last, 0);
  end if;
  return round(v_cost, 2);
end $$;

/*
  Units left stranded on the no-batch line go back to the deliveries that
  settled it (0092): a use with nothing on hand overdraws the line, the next
  delivery settles it out of its batch, and handing the use back afterwards
  would otherwise leave the units where nothing can reach them.
*/
create or replace function stock_settle_stranded(p_clinic uuid, p_product uuid, p_by uuid) returns void language plpgsql as $$
declare
  v_surplus numeric;
  v_take numeric;
  s record;
begin
  select coalesce(sum(qty), 0) into v_surplus from stock_moves where product_id = p_product and batch_id is null;
  if v_surplus <= 0 then return; end if;
  for s in
    select batch_id, -sum(qty) as amount, max(unit_cost) as unit_cost
      from stock_moves
     where product_id = p_product and batch_id is not null and kind = 'adjust'
       and reason in ('used before it was received', 'voided after it was settled')
     group by batch_id
     order by max(at) desc
  loop
    exit when v_surplus <= 0;
    v_take := least(v_surplus, s.amount);
    continue when v_take <= 0;
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, by_user, reason)
    values (p_clinic, p_product, s.batch_id, 'adjust', v_take, s.unit_cost, p_by, 'voided after it was settled'),
           (p_clinic, p_product, null, 'adjust', -v_take, 0, p_by, 'voided after it was settled');
    v_surplus := round(v_surplus - v_take, 2);
  end loop;
end $$;

/*
  What a chart entry or an invoice line took, handed back where it came from:
  each batch, and the no-batch line it overdrew. Only what is still out — a
  second call finds nothing and does nothing. `p_supplies_only` leaves the face
  chart's own product picks alone (they are handed back by the chart itself).
*/
create or replace function stock_put_back(
  p_clinic uuid, p_mark uuid, p_item uuid, p_supplies_only boolean, p_by uuid, p_reason text
) returns void language plpgsql as $$
declare r record;
begin
  for r in
    select product_id, batch_id, service_id, -sum(qty) as qty, max(unit_cost) as unit_cost
      from stock_moves
     where clinic_id = p_clinic
       and ((p_mark is not null and mark_id = p_mark) or (p_item is not null and invoice_item_id = p_item))
       and (not p_supplies_only or service_id is not null)
     group by product_id, batch_id, service_id
    having sum(qty) < 0
  loop
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, mark_id, invoice_item_id, service_id, by_user, reason)
    values (p_clinic, r.product_id, r.batch_id, 'return', r.qty, r.unit_cost, p_mark, p_item, r.service_id, p_by, coalesce(p_reason, ''));
  end loop;
  for r in
    select distinct product_id from stock_moves
     where clinic_id = p_clinic
       and ((p_mark is not null and mark_id = p_mark) or (p_item is not null and invoice_item_id = p_item))
  loop
    perform stock_settle_stranded(p_clinic, r.product_id, p_by);
  end loop;
end $$;

/*
  A service's supplies, `p_times` over: one filling, or an invoice line of two.
  Products in id order, so two takes at once lock them in the same order. A
  product the clinic has stopped keeping is not taken.
*/
create or replace function stock_take_supplies(
  p_clinic uuid, p_service uuid, p_times numeric, p_mark uuid, p_item uuid, p_by uuid
) returns void language plpgsql as $$
declare s record;
begin
  if p_service is null or coalesce(p_times, 0) <= 0 then return; end if;
  for s in
    select ss.product_id, ss.qty
      from service_supplies ss
      join aesthetic_products p on p.id = ss.product_id and p.active
     where ss.service_id = p_service and ss.clinic_id = p_clinic
     order by ss.product_id
  loop
    perform stock_take(p_clinic, s.product_id, round(s.qty * p_times, 2), p_mark, p_item, p_service, p_by, '');
  end loop;
end $$;

------------------------------------------------------------------------------
-- 5. Chart work takes its supplies when it is done
--
-- Taken when an entry becomes done (recorded done, or a planned one finished),
-- handed back when it stops being done (voided, or put back to planned), and
-- gone with it when it is undone within its two minutes. Pricing an entry
-- after the fact takes nothing: supplies follow the work, not the price list.
-- A change of service while done (a crown re-priced as zirconia) swaps one
-- service's supplies for the other's, if the first had taken any.
--
-- A patient deleted takes their entries with them, and what was used stays
-- used: the entry goes, the units do not come back.
------------------------------------------------------------------------------
create or replace function chart_marks_supplies() returns trigger language plpgsql as $$
declare
  v_by uuid;
  v_was boolean;
  v_now boolean;
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from patients where id = old.patient_id) then
      delete from stock_moves where mark_id = old.id and service_id is not null;
    end if;
    return old;
  end if;

  v_by := coalesce(app_user_id(), new.recorded_by);
  v_now := new.kind = 'procedure' and new.status = 'done' and new.voided_at is null;

  if tg_op = 'INSERT' then
    if v_now and new.service_id is not null then
      perform stock_take_supplies(new.clinic_id, new.service_id, 1, new.id, null, v_by);
    end if;
    return new;
  end if;

  v_was := old.kind = 'procedure' and old.status = 'done' and old.voided_at is null;
  if v_now and not v_was then
    perform stock_take_supplies(new.clinic_id, new.service_id, 1, new.id, null, v_by);
  elsif v_was and not v_now then
    perform stock_put_back(new.clinic_id, new.id, null, true, v_by,
      case when new.voided_at is not null then 'voided' else 'not done' end);
  elsif v_now and old.service_id is distinct from new.service_id and new.service_id is not null
        and coalesce((select sum(qty) from stock_moves where mark_id = new.id and service_id is not null), 0) < 0 then
    perform stock_put_back(new.clinic_id, new.id, null, true, v_by, 'changed treatment');
    perform stock_take_supplies(new.clinic_id, new.service_id, 1, new.id, null, v_by);
  end if;
  return new;
end $$;

drop trigger if exists chart_marks_supplies on chart_marks;
create trigger chart_marks_supplies
  after insert or update of status, voided_at, service_id on chart_marks
  for each row execute function chart_marks_supplies();

drop trigger if exists chart_marks_supplies_undo on chart_marks;
create trigger chart_marks_supplies_undo
  before delete on chart_marks
  for each row execute function chart_marks_supplies();

------------------------------------------------------------------------------
-- 6. An invoice hands its supplies back when it is cancelled or deleted
--
-- Taking them is the app's, when the invoice is made: only then are its lines
-- and their links to chart work all written, and chart work took its own. A
-- deleted invoice that was already cancelled gave them back then. A patient
-- deleted takes their invoices with them; what was used stays used.
------------------------------------------------------------------------------
create or replace function stock_put_back_invoice(p_invoice uuid, p_by uuid, p_reason text) returns void language plpgsql as $$
declare it record;
begin
  for it in
    select distinct m.invoice_item_id as id, m.clinic_id
      from stock_moves m join invoice_items ii on ii.id = m.invoice_item_id
     where ii.invoice_id = p_invoice
  loop
    perform stock_put_back(it.clinic_id, null, it.id, true, p_by, p_reason);
  end loop;
end $$;

create or replace function invoices_supplies() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'void' and exists (select 1 from patients where id = old.patient_id) then
      perform stock_put_back_invoice(old.id, app_user_id(), 'invoice deleted');
    end if;
    return old;
  end if;
  if new.status = 'void' and old.status <> 'void' then
    perform stock_put_back_invoice(new.id, app_user_id(), 'invoice cancelled');
  end if;
  return new;
end $$;

drop trigger if exists invoices_supplies on invoices;
create trigger invoices_supplies
  after update of status on invoices
  for each row execute function invoices_supplies();

drop trigger if exists invoices_supplies_delete on invoices;
create trigger invoices_supplies_delete
  before delete on invoices
  for each row execute function invoices_supplies();

/*
  An invoice just made takes the supplies of each line that bills a service and
  is not chart work. Called by the app once every line and link is written.
  A credit note takes nothing: it is the cancelled invoice's mirror.
*/
create or replace function stock_take_invoice(p_invoice uuid, p_by uuid) returns void language plpgsql as $$
declare it record;
begin
  for it in
    select ii.id, ii.clinic_id, ii.service_id, ii.qty
      from invoice_items ii
      join invoices i on i.id = ii.invoice_id
     where ii.invoice_id = p_invoice and i.credit_note_of is null and i.status <> 'void'
       and ii.service_id is not null
       and not exists (select 1 from invoice_item_marks iim where iim.invoice_item_id = ii.id)
       and not exists (select 1 from stock_moves m where m.invoice_item_id = ii.id)
     order by ii.sort
  loop
    perform stock_take_supplies(it.clinic_id, it.service_id, it.qty, null, it.id, p_by);
  end loop;
end $$;

------------------------------------------------------------------------------
-- 7. A count: what is really on the shelf
--
-- The difference from what the ledger says is a correction. Short: taken from
-- the batch that expires first, which is the one a use would have taken. Over:
-- added to the latest delivery, or — for a product never received here, the
-- shelf a clinic starts with — a delivery of its own at the product's cost, with
-- no expense, since that money was spent before the clinic kept stock here.
-- Either way, anything used before it was received is settled from it, exactly
-- as a delivery would. Answers the difference.
------------------------------------------------------------------------------
create or replace function stock_count(p_clinic uuid, p_product uuid, p_counted numeric, p_by uuid) returns numeric language plpgsql as $$
declare
  v_last numeric;
  v_on_hand numeric;
  v_delta numeric;
  v_left numeric;
  v_take numeric;
  v_batch uuid;
  v_cost numeric;
  v_owed numeric;
  b record;
begin
  select last_cost into v_last from aesthetic_products where id = p_product and clinic_id = p_clinic for update;
  if not found then return null; end if;
  select coalesce(sum(qty), 0) into v_on_hand from stock_moves where product_id = p_product;
  v_delta := round(greatest(p_counted, 0) - v_on_hand, 2);
  if v_delta = 0 then return 0; end if;

  if v_delta < 0 then
    v_left := -v_delta;
    for b in
      select sb.id, sb.unit_cost,
             coalesce((select sum(m.qty) from stock_moves m where m.batch_id = sb.id), 0) as on_hand
        from stock_batches sb
       where sb.product_id = p_product and sb.clinic_id = p_clinic
       order by coalesce(sb.expires_on < stock_today(p_clinic), false), sb.expires_on nulls last, sb.received_on, sb.created_at
    loop
      exit when v_left <= 0;
      continue when b.on_hand <= 0;
      v_take := least(v_left, b.on_hand);
      insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, by_user, reason)
      values (p_clinic, p_product, b.id, 'adjust', -v_take, b.unit_cost, p_by, 'count');
      v_left := round(v_left - v_take, 2);
    end loop;
    return v_delta;
  end if;

  select id, unit_cost into v_batch, v_cost from stock_batches
   where product_id = p_product and clinic_id = p_clinic
   order by received_on desc, created_at desc limit 1;
  if v_batch is null then
    v_cost := coalesce(v_last, 0);
    insert into stock_batches (clinic_id, product_id, lot, expires_on, received_on, qty, unit_cost, note, created_by)
    values (p_clinic, p_product, '', null, stock_today(p_clinic), v_delta, v_cost, 'counted', p_by)
    returning id into v_batch;
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, by_user, reason)
    values (p_clinic, p_product, v_batch, 'receive', v_delta, v_cost, p_by, 'count');
    if v_last is null then update aesthetic_products set last_cost = v_cost where id = p_product; end if;
  else
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, by_user, reason)
    values (p_clinic, p_product, v_batch, 'adjust', v_delta, v_cost, p_by, 'count');
  end if;

  select -coalesce(sum(qty), 0) into v_owed from stock_moves where product_id = p_product and batch_id is null;
  if v_owed > 0 then
    insert into stock_moves (clinic_id, product_id, batch_id, kind, qty, unit_cost, by_user, reason)
    values (p_clinic, p_product, null, 'adjust', v_owed, 0, p_by, 'received later'),
           (p_clinic, p_product, v_batch, 'adjust', -v_owed, v_cost, p_by, 'used before it was received');
  end if;
  return v_delta;
end $$;
