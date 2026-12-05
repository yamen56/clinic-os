"use client";

/*
  To order: everything running low or out, by the company that sells it, each
  with how many packs to order — about a month's use, from the last 30 days —
  and the order written out for WhatsApp to that company, or to copy. When it
  comes, "It came" opens the delivery with those packs filled in.
*/

import { useMemo, useState } from "react";
import { Copy, MessageCircle, PackagePlus } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { useToast } from "@/components/ui/toast";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { buttonClass } from "@/components/ui/button-class";
import { Input } from "@/components/ui/input";
import { needsRestock, type StockProduct } from "@/lib/stock";
import { productAmount, suggestPacks } from "@/lib/stock-units";
import type { CompanyRow } from "./stock-shared";

export function orderList(products: StockProduct[]): StockProduct[] {
  return products.filter(needsRestock);
}

export function ToOrder({
  products,
  companies,
  clinicName,
  onReceive,
}: {
  products: StockProduct[];
  companies: CompanyRow[];
  clinicName: string;
  onReceive: (productId: string, packs: number) => void;
}) {
  const { t, locale } = useI18n();
  const S = t.stock;
  const O = S.order;
  const { toast } = useToast();
  const list = useMemo(() => orderList(products), [products]);
  const [packs, setPacks] = useState<Record<string, string>>({});
  const packsOf = (p: StockProduct) => {
    const v = packs[p.id];
    return v === undefined ? suggestPacks(p) : Number(v) || 0;
  };
  const groups = useMemo(() => {
    const by = new Map<string, StockProduct[]>();
    for (const p of list) {
      const k = p.companyId ?? "";
      by.set(k, [...(by.get(k) ?? []), p]);
    }
    return [...by.entries()]
      .map(([id, items]) => ({ company: companies.find((c) => c.id === id) ?? null, items }))
      .sort((a, b) => (a.company ? 0 : 1) - (b.company ? 0 : 1) || (a.company?.name ?? "").localeCompare(b.company?.name ?? ""));
  }, [list, companies]);

  if (!list.length) {
    return (
      <div data-order-empty>
        <Card className="p-6 text-[0.875rem] text-ink-500">{O.empty}</Card>
      </div>
    );
  }

  const message = (items: StockProduct[]) =>
    [
      `*${O.message.replace("{clinic}", clinicName)}*`,
      ...items
        .filter((p) => packsOf(p) > 0)
        .map((p) => `• ${p.name} — ${O.packOf.replace("{n}", String(packsOf(p))).replace("{pack}", productAmount(p.unit, p.packSize, locale))}`),
    ].join("\n");

  return (
    <div className="grid gap-3" data-order>
      <p className="text-[0.8125rem] text-ink-500">{O.hint}</p>
      {groups.map(({ company, items }) => {
        const text = message(items);
        const phone = company?.phoneE164?.replace(/\D/g, "") ?? "";
        return (
          <div key={company?.id ?? "none"} data-order-company={company?.id ?? ""}>
          <Card className="p-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
              <span className="min-w-0 flex-1 text-[0.9375rem] font-semibold" dir="auto">
                {company?.name ?? O.noCompany}
              </span>
              {phone ? (
                <a
                  href={`https://wa.me/${phone}?text=${encodeURIComponent(text)}`}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonClass({ size: "sm" })}
                  data-order-whatsapp
                >
                  <MessageCircle className="h-4 w-4" />
                  {O.whatsapp}
                </a>
              ) : (
                company && <span className="text-[0.75rem] text-ink-500">{O.noPhone}</span>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard?.writeText(text).then(
                    () => toast(O.copied, "success"),
                    () => toast(S.failed, "error")
                  );
                }}
                data-order-copy
              >
                <Copy className="h-4 w-4" />
                {O.copy}
              </Button>
            </div>
            <ul className="divide-y divide-line">
              {items.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5" data-order-item={p.id}>
                  <span className="min-w-0 flex-[1_1_12rem]">
                    <span className="block text-[0.875rem] font-medium" dir="auto">
                      {p.name}
                    </span>
                    <span className="block text-[0.75rem] text-ink-500 tnum">
                      <span className={p.usable <= 0 ? "font-semibold text-danger" : ""}>{p.usable <= 0 ? S.out : O.left.replace("{n}", productAmount(p.unit, p.usable, locale))}</span>
                      {p.used30 > 0 && ` · ${O.used.replace("{n}", productAmount(p.unit, p.used30, locale))}`}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="w-16">
                      <Input
                        type="text"
                        inputMode="numeric"
                        value={packs[p.id] ?? String(suggestPacks(p))}
                        onChange={(e) => setPacks((prev) => ({ ...prev, [p.id]: e.target.value }))}
                        aria-label={`${O.packs} — ${p.name}`}
                        dir="ltr"
                        className="text-center"
                        data-order-packs={p.id}
                      />
                    </span>
                    <span className="text-[0.75rem] text-ink-500 tnum">× {productAmount(p.unit, p.packSize, locale)}</span>
                    <Button size="sm" variant="soft" onClick={() => onReceive(p.id, Math.max(1, packsOf(p)))} data-order-receive>
                      <PackagePlus className="h-4 w-4" />
                      {O.receive}
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          </div>
        );
      })}
    </div>
  );
}
