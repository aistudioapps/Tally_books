import { describe, expect, it } from "vitest";
import { Money } from "@/lib/money";
import { buildClosing, MAX_CLOSING_LEDGERS, type ClosingInput } from "./closing";
import type { TbGroup, TbLedgerSums } from "./trial-balance";
import { buildYearEnd, type YearEndInput, type YearEndYear } from "./year-end";

const groups: TbGroup[] = [
  { id: "g-ca", parentId: null, name: "Current Assets", nature: "asset" },
  { id: "g-cap", parentId: null, name: "Capital Account", nature: "liability" },
  { id: "g-res", parentId: "g-cap", name: "Reserves and Surplus", nature: "liability" },
  { id: "g-sales", parentId: null, name: "Sales Accounts", nature: "income" },
  { id: "g-exp", parentId: null, name: "Indirect Expenses", nature: "expense" },
];

/** Sales 50,000 Cr, rent 8,000 Dr and electricity 3,120 Dr: a profit of 38,880. */
const profitNets = [
  { ledgerId: "l-sales", name: "Sales", groupId: "g-sales", net: "-50000.00" },
  { ledgerId: "l-rent", name: "Rent", groupId: "g-exp", net: "8000.00" },
  { ledgerId: "l-power", name: "Electricity", groupId: "g-exp", net: "3120.00" },
];
const candidates = [
  { ledgerId: "l-owner", name: "Owner Capital", groupId: "g-cap" },
  { ledgerId: "l-res", name: "General Reserves", groupId: "g-res" },
];
const input = (over: Partial<ClosingInput> = {}): ClosingInput => ({
  groups,
  nets: profitNets,
  candidates,
  closingVoucher: null,
  ...over,
});

describe("buildClosing: the closing journal preview (D-061)", () => {
  it("brings every income and expense ledger to zero and moves the profit to the reserves ledger", () => {
    const c = buildClosing(input());
    // ordered by name; a credit balance (income) is DEBITED, a debit balance (expense) is CREDITED
    expect(c.rows.map((r) => [r.name, r.net, r.debit, r.credit])).toEqual([
      ["Electricity", "3120.00", "0.00", "3120.00"],
      ["Rent", "8000.00", "0.00", "8000.00"],
      ["Sales", "-50000.00", "50000.00", "0.00"],
    ]);
    expect(c.rows.map((r) => r.groupPath)).toEqual(["Indirect Expenses", "Indirect Expenses", "Sales Accounts"]);
    expect(c.debitTotal).toBe("50000.00");
    expect(c.creditTotal).toBe("11120.00");
    expect(c.profit).toBe("38880.00");
    expect(c.isLoss).toBe(false);
    // the reserves line balances the journal: a profit is a credit
    expect(c.reservesDebit).toBe("0.00");
    expect(c.reservesCredit).toBe("38880.00");
    expect(Money.parse(c.debitTotal).eq(Money.parse(c.creditTotal).add(Money.parse(c.reservesCredit)))).toBe(true);
    expect(c.nothingToClose).toBe(false);
    expect(c.tooMany).toBe(false);
  });

  it("a loss is debited to the reserves ledger", () => {
    const c = buildClosing(
      input({
        nets: [
          { ledgerId: "l-sales", name: "Sales", groupId: "g-sales", net: "-1000.00" },
          { ledgerId: "l-rent", name: "Rent", groupId: "g-exp", net: "4500.50" },
        ],
      }),
    );
    expect(c.profit).toBe("-3500.50");
    expect(c.isLoss).toBe(true);
    expect(c.reservesDebit).toBe("3500.50");
    expect(c.reservesCredit).toBe("0.00");
    expect(Money.parse(c.debitTotal).add(Money.parse(c.reservesDebit)).eq(Money.parse(c.creditTotal))).toBe(true);
  });

  it("income and expense that cancel exactly leave nothing for the reserves ledger but still have lines to close", () => {
    const c = buildClosing(
      input({
        nets: [
          { ledgerId: "l-sales", name: "Sales", groupId: "g-sales", net: "-100.00" },
          { ledgerId: "l-rent", name: "Rent", groupId: "g-exp", net: "100.00" },
        ],
      }),
    );
    expect(c.profit).toBe("0.00");
    expect(c.isLoss).toBe(false);
    expect([c.reservesDebit, c.reservesCredit]).toEqual(["0.00", "0.00"]);
    expect(c.nothingToClose).toBe(false);
  });

  it("nothing to close: no rows (a zero net is never a line)", () => {
    expect(buildClosing(input({ nets: [] })).nothingToClose).toBe(true);
    const zero = buildClosing(input({ nets: [{ ledgerId: "l-rent", name: "Rent", groupId: "g-exp", net: "0.00" }] }));
    expect(zero.nothingToClose).toBe(true);
    expect(zero.rows).toEqual([]);
  });

  it("is exact to the paisa (no floating point)", () => {
    const c = buildClosing(
      input({
        nets: [
          { ledgerId: "l-a", name: "A", groupId: "g-sales", net: "-0.10" },
          { ledgerId: "l-b", name: "B", groupId: "g-sales", net: "-0.20" },
          { ledgerId: "l-c", name: "C", groupId: "g-exp", net: "0.30" },
        ],
      }),
    );
    expect(c.profit).toBe("0.00");
    expect(c.debitTotal).toBe("0.30");
    expect(c.creditTotal).toBe("0.30");
  });

  it("flags a year with more ledgers than one voucher can hold", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ledgerId: `l-${i}`,
        name: `Expense ${i}`,
        groupId: "g-exp",
        net: "1.00",
      }));
    expect(buildClosing(input({ nets: many(MAX_CLOSING_LEDGERS) })).tooMany).toBe(false);
    expect(buildClosing(input({ nets: many(MAX_CLOSING_LEDGERS + 1) })).tooMany).toBe(true);
  });

  it("offers the active liability-class ledgers and preselects one named like Reserves, never guessing otherwise", () => {
    const c = buildClosing(input());
    expect(c.reserves.map((r) => [r.name, r.groupPath])).toEqual([
      ["Owner Capital", "Capital Account"],
      ["General Reserves", "Capital Account / Reserves and Surplus"],
    ]);
    expect(c.defaultReservesLedgerId).toBe("l-res");
    const none = buildClosing(input({ candidates: [candidates[0]!] }));
    expect(none.defaultReservesLedgerId).toBeNull();
    expect(buildClosing(input({ candidates: [] })).reserves).toEqual([]);
  });

  it("carries the live closing voucher of a closed year", () => {
    expect(buildClosing(input({ closingVoucher: { id: "v1", number: "J-0007" } })).closingVoucher).toEqual({
      id: "v1",
      number: "J-0007",
    });
  });

  it("is plain data (survives JSON)", () => {
    const c = buildClosing(input());
    expect(JSON.parse(JSON.stringify(c))).toEqual(c);
  });
});

describe("buildYearEnd with the close_to_reserves treatment", () => {
  const year: YearEndYear = {
    id: "fy1",
    label: "2026-27",
    startDate: "2026-04-01",
    endDate: "2027-03-31",
    status: "open",
    statusReason: null,
  };
  const next = { id: "fy2", label: "2027-28", startDate: "2027-04-01", endDate: "2028-03-31" };
  const sums = (
    ledgerId: string,
    name: string,
    groupId: string,
    opening: string,
    debit: string,
    credit: string,
  ): TbLedgerSums => ({ ledgerId, name, code: null, groupId, isActive: true, opening, debit, credit, lineCount: 1 });
  const ledgers: TbLedgerSums[] = [
    sums("l-bank", "Bank", "g-ca", "0.00", "60000.00", "11120.00"),
    sums("l-res", "General Reserves", "g-res", "0.00", "0.00", "10000.00"),
    sums("l-sales", "Sales", "g-sales", "0.00", "0.00", "50000.00"),
    sums("l-rent", "Rent", "g-exp", "0.00", "8000.00", "0.00"),
    sums("l-power", "Electricity", "g-exp", "0.00", "3120.00", "0.00"),
  ];
  const base: YearEndInput = { year, nextYear: next, draftVouchers: 0, draftInvoices: 0, groups, ledgers };

  it("without a treatment it is the balance-forward view of before (nothing closing-related is on)", () => {
    const view = buildYearEnd(base);
    expect(view.treatment).toBe("balance_forward");
    expect(view.closing).toBeNull();
    expect(view.canClose).toBe(false);
    expect(view.canLock).toBe(true);
    expect(view.carryForward.rows.find((r) => r.ledgerId === null)?.name).toBe("Profit and loss account");
  });

  it("an open year with something to close can be closed once the checklist passes", () => {
    const closing = buildClosing(input());
    const view = buildYearEnd({ ...base, treatment: "close_to_reserves", closing });
    expect(view.treatment).toBe("close_to_reserves");
    expect(view.closing).toBe(closing);
    expect(view.canClose).toBe(true);
    // the profit line of the carry-forward says where the result goes; the totals still agree
    const profitRow = view.carryForward.rows.find((r) => r.ledgerId === null);
    expect(profitRow?.name).toBe("Result of the year, carried to the reserves ledger");
    expect(profitRow?.groupPath).toBe("Closing journal");
    expect(view.carryForward.agree).toBe(true);
  });

  it("cannot be closed with an unfinished checklist, with nothing to close, with too many ledgers or when locked", () => {
    const closing = buildClosing(input());
    expect(buildYearEnd({ ...base, treatment: "close_to_reserves", closing, draftVouchers: 1 }).canClose).toBe(false);
    expect(buildYearEnd({ ...base, treatment: "close_to_reserves", closing, nextYear: null }).canClose).toBe(false);
    const empty = buildClosing(input({ nets: [] }));
    expect(buildYearEnd({ ...base, treatment: "close_to_reserves", closing: empty }).canClose).toBe(false);
    const huge = buildClosing(
      input({
        nets: Array.from({ length: MAX_CLOSING_LEDGERS + 1 }, (_, i) => ({
          ledgerId: `l-${i}`,
          name: `E${i}`,
          groupId: "g-exp",
          net: "1.00",
        })),
      }),
    );
    expect(buildYearEnd({ ...base, treatment: "close_to_reserves", closing: huge }).canClose).toBe(false);
    const locked = { ...year, status: "locked" as const, statusReason: "Closed by year-end closing journal J-1" };
    expect(buildYearEnd({ ...base, year: locked, treatment: "close_to_reserves", closing }).canClose).toBe(false);
  });

  it("a balance_forward company never gets a closing section, whatever is passed", () => {
    const view = buildYearEnd({ ...base, treatment: "balance_forward", closing: buildClosing(input()) });
    expect(view.closing).toBeNull();
    expect(view.canClose).toBe(false);
  });

  it("after the closing journal the year's income and expense are zero and nothing is carried as profit", () => {
    // the same year after posting: the closing lines (50,000 Dr on sales; 8,000 and 3,120 Cr on expenses) and the
    // 38,880 credit to the reserves ledger are in the sums
    const closed: TbLedgerSums[] = [
      sums("l-bank", "Bank", "g-ca", "0.00", "60000.00", "11120.00"),
      sums("l-res", "General Reserves", "g-res", "0.00", "0.00", "48880.00"),
      sums("l-sales", "Sales", "g-sales", "0.00", "50000.00", "50000.00"),
      sums("l-rent", "Rent", "g-exp", "0.00", "8000.00", "8000.00"),
      sums("l-power", "Electricity", "g-exp", "0.00", "3120.00", "3120.00"),
    ];
    const view = buildYearEnd({
      ...base,
      ledgers: closed,
      year: { ...year, status: "locked", statusReason: "Closed by year-end closing journal J-1" },
      treatment: "close_to_reserves",
      closing: buildClosing(input({ nets: [], closingVoucher: { id: "v1", number: "J-1" } })),
    });
    expect(view.carryForward.profit).toBe("0.00");
    expect(view.carryForward.rows.map((r) => r.ledgerId)).toEqual(["l-res", "l-bank"]); // by group path: Capital Account before Current Assets
    expect(view.carryForward.agree).toBe(true);
    expect(view.trialBalance.agree).toBe(true);
  });
});
