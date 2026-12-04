import { NextResponse } from "next/server";
import { isUuid } from "@/lib/uuid";
import { apiClinic, inClinic } from "@/lib/clinic-api";
import { auditView } from "@/lib/audit";
import { invoiceDaySql, invoiceScopeSql } from "@/lib/invoice-scope";
import { renderUrlToPdf } from "@/lib/pdf";
import { saveFile, readFileBuffer } from "@/lib/storage";
import { enqueueEinvoiceSubmit } from "@/lib/einvoice/jobs";
import { invoicePrintUrl } from "@/lib/invoice-link";

/** On-demand branded PDF for an invoice (cached in storage after first render). */
export async function GET(_req: Request, ctx: { params: Promise<{ slug: string; id: string }> }) {
  const { slug, id } = await ctx.params;

  if (!isUuid(id)) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const g = await apiClinic(slug, "invoices");
  if (!g.ok) return g.res;

  const inv = await inClinic(g.access, async (c) => {
    // Same filter as the screen. A PDF route that answers for any id in the
    // clinic would make the list's filter decorative.
    const scope = invoiceScopeSql(g.access, "i", 3);
    // A today-only member: today's, or one with something still to pay — as the screen.
    const day = invoiceDaySql(g.access, "i", 3 + scope.params.length, { owedToo: true });
    const r = await c.query(
      `select i.id, i.number, i.public_token, i.pdf_path, i.updated_at, i.einvoice_status, i.einvoice_qr,
              i.patient_id
         from invoices i where i.id = $1 and i.clinic_id = $2${scope.sql}${day.sql}`,
      [id, g.access.clinicId, ...scope.params, ...day.params]
    );
    const row = r.rows[0];
    if (!row) return null;
    await auditView(c, {
      clinicId: g.access.clinicId,
      userId: g.access.session.user.id,
      impersonatedBy: g.access.session.impersonatedBy,
      action: "invoice.pdf.view",
      entity: "invoice",
      entityId: id,
      detail: { patientId: row.patient_id },
    });
    /*
      Downloading is handing the invoice over, so it is one of the moments that
      obliges the clinic to have filed it. Queued here as well as on the WhatsApp
      path, because a clinic that prints rather than messages would otherwise
      never trigger a submission at all.
    */
    if (row.einvoice_status === "not_required") {
      await enqueueEinvoiceSubmit(c, g.access.clinicId, id, "delivered");
      row.einvoice_status = (
        await c.query(`select einvoice_status from invoices where id = $1`, [id])
      ).rows[0].einvoice_status;
    }
    return row;
  });
  if (!inv) return NextResponse.json({ error: "not_found" }, { status: 404 });
  // An unstamped PDF is the document that is not compliant. Better a clear wait
  // than a file the clinic has to take back off the patient.
  if (inv.einvoice_status === "pending") {
    return NextResponse.json({ error: "einvoice_pending" }, { status: 409 });
  }

  let pdf: Buffer | null = null;
  // A cached PDF rendered before the stamp arrived would have no QR on it. The
  // submission clears `pdf_path` on success, so there is nothing to detect here.
  if (inv.pdf_path) pdf = await readFileBuffer(inv.pdf_path);
  if (!pdf) {
    const base = process.env.APP_URL || "http://localhost:3000";
    pdf = await renderUrlToPdf(invoicePrintUrl(base, "inv", inv.public_token));
    const saved = await saveFile(g.access.clinicId, "invoices", `${inv.number}.pdf`, pdf);
    await inClinic(g.access, (c) =>
      c.query(`update invoices set pdf_path = $2 where id = $1`, [id, saved.storagePath])
    );
  }
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${inv.number}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
