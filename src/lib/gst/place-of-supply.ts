/**
 * Place of supply and the choice between CGST + SGST and IGST (D-065; docs/features/4-gst.md). NOT CA-verified.
 *
 * ONLY these rules are built: the place of supply defaults to the party's state, else the company's state; when it is the
 * company's state the tax is CGST + SGST (each at half the rate), otherwise IGST (at the full rate). Nothing else: no export,
 * SEZ, reverse charge or composition rules. The same decision is made by `app.save_invoice_draft`.
 */
export interface PlaceDecision {
  /** The state code the invoice is taxed for. */
  readonly place: string;
  /** True when it is not the company's state: IGST at the full rate. False: CGST + SGST at half the rate each. */
  readonly interstate: boolean;
}

export function decidePlace(input: {
  /** The state chosen on the invoice, if any. */
  readonly chosen?: string | null;
  /** The party's state, if the party has one. */
  readonly partyState?: string | null;
  /** The company's own registered state. */
  readonly companyState: string;
}): PlaceDecision {
  const place = input.chosen || input.partyState || input.companyState;
  return { place, interstate: place !== input.companyState };
}
