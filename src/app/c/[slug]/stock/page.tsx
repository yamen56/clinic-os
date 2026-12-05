import { can } from "@/lib/auth";
import { guardCap } from "@/lib/guard";
import { inClinic } from "@/lib/clinic-api";
import { DateTime } from "luxon";
import { loadCompanies, loadServiceSupplies, loadStockProducts } from "@/lib/stock";
import { starterFor } from "@/lib/stock-starters";
import { countryFromClinic, normalizePhone } from "@/lib/phone";
import { StockClient } from "./stock-client";
import { loadClinicTreatments } from "@/lib/charts/face/treatments";
import { FaceCatalogProvider } from "@/components/charts/face/catalog-context";

/*
  Stock, for every clinic (0085; 0135): what is on the shelf and when it
  expires, deliveries in and what they cost, what each service uses — which the
  work then takes by itself — and what to order. The face chart's link from a
  product to its treatments shows only where the clinic has the face chart.
*/
export default async function StockPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ view?: string }>;
}) {
  const { slug } = await params;
  const { view } = await searchParams;
  const access = await guardCap(slug, "stock");
  const face = !!access.clinic.features.aesthetic;
  const data = await inClinic(access, async (c) => {
    const clinic = (await c.query(`select name, specialty, specialties from clinics where id = $1`, [access.clinicId])).rows[0];
    return {
      products: await loadStockProducts(c, access.clinicId, { withBatches: true }),
      companies: await loadCompanies(c, access.clinicId),
      services: await loadServiceSupplies(c, access.clinicId),
      clinicName: (clinic?.name as string) ?? "",
      specialties: [clinic?.specialty, ...((clinic?.specialties as string[] | null) ?? [])].filter((s): s is string => !!s),
      ...(face ? await loadClinicTreatments(c, access.clinicId) : { custom: [], looks: [] }),
    };
  });
  const country = countryFromClinic({ timezone: access.clinic.timezone, currency: access.clinic.currency });
  const kind = data.specialties.find((s) => s !== "general") ?? "general";
  return (
    <FaceCatalogProvider custom={data.custom} looks={data.looks}>
      <StockClient
        slug={slug}
        currency={access.clinic.currency}
        today={DateTime.now().setZone(access.clinic.timezone).toISODate()!}
        clinicName={data.clinicName}
        products={data.products}
        companies={data.companies.map((co) => ({ ...co, phoneE164: co.phone ? normalizePhone(co.phone, country) : null }))}
        services={data.services}
        starter={starterFor(data.specialties)}
        starterKind={kind}
        face={face}
        view={view}
        canPatients={can(access, "patients")}
        pricesHref={face && can(access, "settings.services") ? `/c/${slug}/settings/face-prices` : null}
        toPayHref={can(access, "expenses") ? `/c/${slug}/expenses?view=pay` : null}
      />
    </FaceCatalogProvider>
  );
}
