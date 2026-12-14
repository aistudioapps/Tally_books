"use client";

import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, formatInr, type GstComputation, type TaxRounding } from "@/lib/money";

/**
 * The live GST summary under the invoice lines (Phase 4; NOT CA-verified): one row for each tax rate used on the lines, with
 * the taxable value and the CGST + SGST (same state: each at half the rate) or the IGST (another state: the full rate), and a
 * total row. The figures come from `computeGst` of `@/lib/money`, the same exact decimal rule the database applies when the
 * document is saved (and the database stays the authority). Words, not colour, say what applies.
 */
export function InvoiceTaxSummary({
  companyId,
  tax,
  interstate,
  place,
  rounding,
  ledgersMissing,
  noun = "invoice or bill",
}: {
  companyId: string;
  /** The tax of the lines that carry a rate; `null` = no line has a rate (nothing to show). */
  tax: GstComputation | null;
  interstate: boolean;
  /** The place of supply's two-digit state code. */
  place: string;
  rounding: TaxRounding;
  /** The six GST ledgers are not chosen yet: a taxed document is refused until they are. */
  ledgersMissing: boolean;
  /** What the document is called in the empty note ("a plain invoice or bill without GST"); a quotation or order passes its own (Phase 3c). */
  noun?: string;
}) {
  if (!tax) {
    return (
      <p className="text-muted-foreground px-3 pb-2 text-xs sm:px-4" data-testid="tax-summary-empty">
        No line has a tax rate, so this document is a plain {noun} without GST. Pick a rate on a line to charge tax.
        Place of supply: {gstStateLabel(place)}.
      </p>
    );
  }
  return (
    <section aria-label="Tax summary" className="space-y-2 border-t px-3 py-3 sm:px-4" data-testid="tax-summary">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-[13px] font-semibold">GST</h3>
        <Badge variant="neutral">{interstate ? "IGST (another state)" : "CGST + SGST (same state)"}</Badge>
        <span className="text-muted-foreground text-xs">Place of supply: {gstStateLabel(place)}</span>
      </div>
      <TableWrap className="rounded-md shadow-none">
        <Table aria-label="Tax by rate" className="text-[13px]">
          <THead>
            <tr>
              <Th className="py-1.5">Rate</Th>
              <Th className="py-1.5 text-right">Taxable value (₹)</Th>
              <Th className="py-1.5 text-right">CGST (₹)</Th>
              <Th className="py-1.5 text-right">SGST (₹)</Th>
              <Th className="py-1.5 text-right">IGST (₹)</Th>
            </tr>
          </THead>
          <TBody>
            {tax.rows.map((row) => (
              <tr key={row.rate} data-testid={`tax-row-${displayRate(row.rate)}`}>
                <Td className="py-1.5">{displayRate(row.rate)}%</Td>
                <Td className="py-1.5 text-right tabular-nums">{formatInr(row.taxable)}</Td>
                <Td className="py-1.5 text-right tabular-nums">{formatInr(row.cgst)}</Td>
                <Td className="py-1.5 text-right tabular-nums">{formatInr(row.sgst)}</Td>
                <Td className="py-1.5 text-right tabular-nums">{formatInr(row.igst)}</Td>
              </tr>
            ))}
            <tr className="bg-muted/40 font-semibold" data-testid="tax-total-row">
              <Td className="py-1.5">Total</Td>
              <Td className="py-1.5 text-right tabular-nums">{formatInr(tax.taxable)}</Td>
              <Td className="py-1.5 text-right tabular-nums" data-testid="tax-cgst">
                {formatInr(tax.cgst)}
              </Td>
              <Td className="py-1.5 text-right tabular-nums" data-testid="tax-sgst">
                {formatInr(tax.sgst)}
              </Td>
              <Td className="py-1.5 text-right tabular-nums" data-testid="tax-igst">
                {formatInr(tax.igst)}
              </Td>
            </tr>
          </TBody>
        </Table>
      </TableWrap>
      <p className="text-muted-foreground max-w-4xl text-xs leading-5">
        {rounding === "invoice_total_only"
          ? "Tax is worked out once for each rate on the sum of its lines and rounded half-up to the paisa; only the final total is rounded to the whole rupee."
          : "Tax is worked out line by line, each rounded half-up to the paisa and added; only the final total is rounded to the whole rupee."}{" "}
        {interstate
          ? ""
          : "CGST and SGST are each the tax at half the rate, so together they can differ by a paisa from the tax at the full rate. "}
        The company&apos;s tax-rounding option is chosen in Settings. These GST rules are not verified by a Chartered
        Accountant.
      </p>
      {ledgersMissing ? (
        <p className="text-xs" role="status">
          <Link
            className="text-primary font-medium underline underline-offset-4"
            href={`/companies/${companyId}/settings/gst`}
          >
            Open GST settings
          </Link>{" "}
          to choose the six GST ledgers: a document with tax cannot be saved until they are chosen.
        </p>
      ) : null}
    </section>
  );
}
