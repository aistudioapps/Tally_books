import { describe, expect, it } from "vitest";
import {
  availableActions,
  CANCEL_REASON_MIN_LENGTH,
  DOCUMENT_CONVERT_NOUN,
  DOCUMENT_INVOICE_KIND,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_KIND_PLURALS,
  DOCUMENT_KINDS,
  DOCUMENT_NUMBER_PREFIX,
  DOCUMENT_PARTY_KIND,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_TONES,
  DOCUMENT_STATUSES,
  documentNumberLabel,
  documentTitle,
  isDocumentKind,
  isDocumentNotice,
  isDocumentStatus,
  isRevisable,
  kindFromSlug,
  NOT_A_TAX_INVOICE_GENERIC,
  notTaxInvoiceNote,
  reasonProblem,
  statusesForKind,
  type DocumentKind,
  type DocumentStatus,
} from "./model";

const TODAY = "2026-06-15";
const actions = (
  kind: DocumentKind,
  status: DocumentStatus,
  extra: Partial<Parameters<typeof availableActions>[0]> = {},
) => availableActions({ kind, status, validUntil: null, today: TODAY, ...extra });

describe("kinds, labels and slugs", () => {
  it("describes every kind consistently", () => {
    expect(DOCUMENT_KINDS).toEqual(["quotation", "sales_order", "purchase_order"]);
    for (const kind of DOCUMENT_KINDS) {
      expect(isDocumentKind(kind)).toBe(true);
      expect(DOCUMENT_KIND_LABELS[kind]).toBeTruthy();
      expect(DOCUMENT_KIND_PLURALS[kind]).toBeTruthy();
      expect(kindFromSlug(DOCUMENT_SLUGS[kind])).toBe(kind);
    }
    expect(DOCUMENT_SLUGS).toEqual({
      quotation: "quotations",
      sales_order: "sales-orders",
      purchase_order: "purchase-orders",
    });
    expect(DOCUMENT_NUMBER_PREFIX).toEqual({ quotation: "QT-", sales_order: "SO-", purchase_order: "PO-" });
  });

  it("rejects anything that is not a kind, a status or a notice", () => {
    for (const bad of ["", "invoice", "Quotation", null, undefined, 3, {}]) {
      expect(isDocumentKind(bad)).toBe(false);
      expect(isDocumentStatus(bad)).toBe(false);
      expect(isDocumentNotice(bad)).toBe(false);
    }
    expect(kindFromSlug("invoices")).toBeNull();
    expect(kindFromSlug("")).toBeNull();
  });

  it("pairs a quotation and a sales order with a customer and a sales invoice, a purchase order with a supplier and a bill", () => {
    expect(DOCUMENT_PARTY_KIND).toEqual({ quotation: "customer", sales_order: "customer", purchase_order: "supplier" });
    expect(DOCUMENT_INVOICE_KIND).toEqual({ quotation: "sales", sales_order: "sales", purchase_order: "purchase" });
    expect(DOCUMENT_CONVERT_NOUN).toEqual({
      quotation: "sales invoice",
      sales_order: "sales invoice",
      purchase_order: "purchase bill",
    });
  });

  it("gives every status a word and a tone", () => {
    for (const status of DOCUMENT_STATUSES) {
      expect(DOCUMENT_STATUS_LABELS[status]).toBeTruthy();
      expect(DOCUMENT_STATUS_TONES[status]).toBeTruthy();
    }
  });

  it("offers each kind only the states that belong to it", () => {
    expect(statusesForKind("quotation")).toEqual([
      "draft",
      "issued",
      "accepted",
      "rejected",
      "expired",
      "converted",
      "superseded",
      "discarded",
    ]);
    expect(statusesForKind("sales_order")).toEqual([
      "draft",
      "issued",
      "confirmed",
      "cancelled",
      "converted",
      "superseded",
      "discarded",
    ]);
    expect(statusesForKind("purchase_order")).toEqual(statusesForKind("sales_order"));
  });
});

describe("the frame sentence", () => {
  it("says on every kind that the document is not a tax invoice and does not change the books", () => {
    expect(notTaxInvoiceNote("quotation")).toBe("A quotation is not a tax invoice and does not change your books.");
    expect(notTaxInvoiceNote("sales_order")).toBe("A sales order is not a tax invoice and does not change your books.");
    expect(notTaxInvoiceNote("purchase_order")).toBe(
      "A purchase order is not a tax invoice and does not change your books.",
    );
    expect(NOT_A_TAX_INVOICE_GENERIC).toBe("A quotation or order is not a tax invoice and does not change your books.");
  });

  it("never claims compliance", () => {
    const words = [
      notTaxInvoiceNote("quotation"),
      NOT_A_TAX_INVOICE_GENERIC,
      ...Object.values(DOCUMENT_STATUS_LABELS),
    ].join(" ");
    expect(words).not.toMatch(/complian|GST-ready/i);
  });
});

describe("titles and numbers", () => {
  it("shows a number, or Draft", () => {
    expect(documentNumberLabel("QT-3")).toBe("QT-3");
    expect(documentNumberLabel(null)).toBe("Draft");
    expect(documentTitle("quotation", "QT-3")).toBe("Quotation QT-3");
    expect(documentTitle("sales_order", null)).toBe("Sales order (draft)");
  });
});

describe("availableActions", () => {
  it("lets a draft be edited, issued or discarded and nothing else", () => {
    for (const kind of DOCUMENT_KINDS) expect(actions(kind, "draft")).toEqual(["edit", "issue", "discard"]);
  });

  it("lets an issued quotation be accepted, rejected, converted or revised", () => {
    expect(actions("quotation", "issued", { validUntil: "2026-12-31" })).toEqual([
      "accept",
      "reject",
      "convert",
      "revise",
    ]);
    expect(actions("quotation", "issued")).toEqual(["accept", "reject", "convert", "revise"]);
  });

  it("offers expiring only after the valid-until date, never on the day itself", () => {
    expect(actions("quotation", "issued", { validUntil: "2026-06-14" })).toContain("expire");
    expect(actions("quotation", "issued", { validUntil: TODAY })).not.toContain("expire");
    expect(actions("quotation", "issued", { validUntil: "2026-06-16" })).not.toContain("expire");
    expect(actions("sales_order", "issued", { validUntil: "2020-01-01" })).not.toContain("expire");
  });

  it("lets an issued order be confirmed, cancelled or revised, but not converted before it is confirmed", () => {
    for (const kind of ["sales_order", "purchase_order"] as const) {
      expect(actions(kind, "issued")).toEqual(["confirm", "cancel", "revise"]);
      expect(actions(kind, "issued")).not.toContain("convert");
    }
  });

  it("lets an accepted quotation be converted or revised, and a confirmed order be cancelled, converted or revised", () => {
    expect(actions("quotation", "accepted")).toEqual(["convert", "revise"]);
    expect(actions("sales_order", "confirmed")).toEqual(["cancel", "convert", "revise"]);
    expect(actions("purchase_order", "confirmed")).toEqual(["cancel", "convert", "revise"]);
  });

  it("lets a rejected or expired quotation be revised only", () => {
    expect(actions("quotation", "rejected")).toEqual(["revise"]);
    expect(actions("quotation", "expired")).toEqual(["revise"]);
  });

  it("offers revising again only while no live revision exists", () => {
    expect(actions("quotation", "issued", { hasLiveRevision: true })).toEqual(["accept", "reject", "convert"]);
    expect(actions("sales_order", "confirmed", { hasLiveRevision: true })).toEqual(["cancel", "convert"]);
  });

  it("offers a converted document another conversion only after the draft it created was discarded", () => {
    expect(actions("quotation", "converted")).toEqual([]);
    expect(actions("quotation", "converted", { linkDiscarded: false })).toEqual([]);
    expect(actions("quotation", "converted", { linkDiscarded: true })).toEqual(["convert"]);
  });

  it("offers nothing on a document that is finished", () => {
    for (const kind of DOCUMENT_KINDS) {
      for (const status of ["cancelled", "superseded", "discarded"] as const) {
        expect(actions(kind, status)).toEqual([]);
      }
    }
  });

  it("agrees with isRevisable on which states can be revised", () => {
    for (const kind of DOCUMENT_KINDS) {
      for (const status of statusesForKind(kind)) {
        expect(actions(kind, status).includes("revise"), `${kind} ${status}`).toBe(isRevisable(kind, status));
      }
    }
  });
});

describe("reasonProblem", () => {
  it("requires a real reason only to cancel", () => {
    expect(reasonProblem("cancelled", "")).toMatch(String(CANCEL_REASON_MIN_LENGTH));
    expect(reasonProblem("cancelled", "too short")).not.toBeNull();
    expect(reasonProblem("cancelled", "customer withdrew")).toBeNull();
    expect(reasonProblem("cancelled", "   9 chars  ")).not.toBeNull();
    for (const status of ["accepted", "rejected", "expired", "confirmed"] as const) {
      expect(reasonProblem(status, "")).toBeNull();
      expect(reasonProblem(status, "any note")).toBeNull();
    }
  });

  it("refuses control characters and anything over 500 characters", () => {
    expect(reasonProblem("rejected", "bad\u0007text")).toMatch(/control/);
    expect(reasonProblem("rejected", "x".repeat(501))).toMatch(/500/);
    expect(reasonProblem("rejected", "x".repeat(500))).toBeNull();
  });
});
