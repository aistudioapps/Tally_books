import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getStockSettings, NEGATIVE_STOCK_LABELS, VALUATION_LABELS, type StockLedgerChoice } from "@/modules/stock";
import { CompanyNav } from "../../../_components/company-nav";
import { ChooseStockLedgersForm, CreateStockLedgersForm } from "./settings-forms";

export const metadata: Metadata = { title: "Stock settings" };

function Chosen({ label, ledger }: { label: string; ledger: StockLedgerChoice }) {
  return (
    <div>
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="font-medium">
        {ledger.name} {ledger.active ? null : <Badge variant="warning">Inactive</Badge>}
      </dd>
    </div>
  );
}

/**
 * Stock settings: the company's Inventory, cost of goods sold and stock adjustment ledgers (Phase 3b, D-064), and the two
 * stock policies in words. `companyId` is a SELECTION HINT (tenant-input review TIR-002); membership and `vouchers.view` are
 * verified in the database; changing the ledgers needs `company.update` (and `accounts.manage` to create them), re-checked by
 * the database functions, which also refuse an Inventory ledger that is not an asset and a cost ledger that is not an expense.
 * The Inventory ledger is locked once any stock has moved. The valuation method and the negative-stock choice are changed in
 * the company policies (Settings) and are locked from the first posted stock movement.
 */
export default async function StockSettingsPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const view = await getStockSettings(user, companyId);
  if (!view) notFound();
  const canUpdate = view.permissions.includes("company.update");
  const base = `/companies/${companyId}`;
  const option = (l: { id: string; name: string; path: string }) => ({ id: l.id, label: `${l.name} (${l.path})` });
  const assetLedgers = view.ledgers.filter((l) => l.nature === "asset").map(option);
  const expenseLedgers = view.ledgers.filter((l) => l.nature === "expense").map(option);
  const allLedgers = view.ledgers.map(option);
  const groupOption = (g: { id: string; path: string }) => ({ id: g.id, label: g.path });
  const valuationWords =
    view.valuation !== null && Object.hasOwn(VALUATION_LABELS, view.valuation)
      ? VALUATION_LABELS[view.valuation as keyof typeof VALUATION_LABELS]
      : null;
  const negativeWords =
    view.negativeStock !== null && Object.hasOwn(NEGATIVE_STOCK_LABELS, view.negativeStock)
      ? NEGATIVE_STOCK_LABELS[view.negativeStock as keyof typeof NEGATIVE_STOCK_LABELS]
      : null;

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title="Stock settings"
          back={{ href: `${base}/stock`, label: "Back to stock" }}
          description="The three ledgers your stock is posted to, and how stock is valued."
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="" />
      </div>

      <section aria-labelledby="stock-ledgers-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="stock-ledgers-heading" className="text-[15px] font-semibold">
            Stock ledgers
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            Buying an item adds its cost to your Inventory ledger; selling it moves the cost of what you sold from
            Inventory to your cost of goods sold ledger; opening stock and count differences use the adjustment ledger.
            The Inventory ledger can carry stock postings only, so its balance always equals the value of your stock.
            Khata Grid does not decide which group the ledgers belong to: that is your company&apos;s choice, and the
            accounting treatment is provisional until your Chartered Accountant confirms it.
          </p>
        </div>
        <div className="space-y-5 px-4 py-4">
          {view.chosen ? (
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-3" data-testid="stock-ledgers-current">
              <Chosen label="Inventory ledger" ledger={view.chosen.inventory} />
              <Chosen label="Cost of goods sold ledger" ledger={view.chosen.cogs} />
              <Chosen label="Stock adjustment ledger" ledger={view.chosen.adjustment} />
            </dl>
          ) : (
            <p className="text-sm" data-testid="stock-ledgers-current">
              <Badge variant="warning">Not chosen</Badge> Items cannot be bought or sold until the three ledgers are
              chosen.
            </p>
          )}

          {canUpdate ? (
            <div className="grid gap-6">
              {view.ledgers.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">Use ledgers you already have</h3>
                  <ChooseStockLedgersForm
                    companyId={companyId}
                    assetLedgers={assetLedgers}
                    expenseLedgers={expenseLedgers}
                    allLedgers={allLedgers}
                    current={{
                      inventory: view.chosen?.inventory.id ?? "",
                      cogs: view.chosen?.cogs.id ?? "",
                      adjustment: view.chosen?.adjustment.id ?? "",
                    }}
                    inventoryLocked={view.locked}
                  />
                </div>
              ) : null}
              {view.groups.length > 0 && !view.chosen ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">Or create them in one step</h3>
                  <CreateStockLedgersForm
                    companyId={companyId}
                    assetGroups={view.groups.filter((g) => g.nature === "asset").map(groupOption)}
                    expenseGroups={view.groups.filter((g) => g.nature === "expense").map(groupOption)}
                    allGroups={view.groups.map(groupOption)}
                    suggestedNames={view.suggestedNames}
                  />
                </div>
              ) : null}
              {view.ledgers.length === 0 && view.groups.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  There are no ledgers or groups to choose from yet.{" "}
                  <Link className="text-primary font-medium underline underline-offset-4" href={`${base}/accounts`}>
                    Open Accounts
                  </Link>{" "}
                  to load the starter chart or add a group.
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              Only a member who may edit the company can choose or create the stock ledgers.
            </p>
          )}
        </div>
      </section>

      <section aria-labelledby="stock-policies-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="stock-policies-heading" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
            Valuation and negative stock <Badge variant="warning">Provisional</Badge>
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            These two choices are made in the company policies on the{" "}
            <Link className="text-primary font-medium underline underline-offset-4" href={`${base}/settings`}>
              Settings page
            </Link>{" "}
            and are locked once any stock has moved. They are provisional until your Chartered Accountant confirms them.
          </p>
        </div>
        <dl className="grid gap-x-8 gap-y-3 px-4 py-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground text-xs font-medium">Valuation method</dt>
            <dd className="font-medium">{valuationWords ?? "Not shown"}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs font-medium">Selling more than you have</dt>
            <dd className="font-medium">{negativeWords ?? "Not shown"}</dd>
          </div>
        </dl>
        {view.locked ? (
          <p className="text-muted-foreground border-t px-4 py-3 text-[13px]">
            Stock has moved, so these two choices and the Inventory ledger are locked.
          </p>
        ) : null}
      </section>
    </div>
  );
}
