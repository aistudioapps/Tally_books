import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate } from "@/lib/money";
import {
  getGstSettings,
  GST_SCOPE_LABELS,
  NOT_CA_VERIFIED_NOTE,
  REGISTRATION_HELP,
  REGISTRATION_LABELS,
  TAX_ROUNDING_LABELS,
} from "@/modules/gst";
import { CompanyNav } from "../../../_components/company-nav";
import {
  AddTaxRateForm,
  ChooseGstLedgersForm,
  CreateGstLedgersForm,
  RegistrationForm,
  TaxRateRowForm,
} from "./gst-forms";

export const metadata: Metadata = { title: "GST settings" };

const linkClass = "text-primary font-medium underline underline-offset-4";

/**
 * GST settings (Phase 4, D-065; docs/features/4-gst.md): the company's registration (type, GSTIN, state), the six ledgers GST is
 * posted to, and the tax rates. The two options that shape GST (tax rounding and GST scope) are chosen on the Settings page
 * with the other company policies and shown here in words. `companyId` is a SELECTION HINT (tenant-input review TIR-002);
 * membership and `vouchers.view` are verified in the database; every change needs `company.update`, re-checked by the database
 * functions. Nothing is pre-loaded: no tax rate exists until the company adds it. EVERY rule here is a working rule, not
 * verified by a Chartered Accountant.
 */
export default async function GstSettingsPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const view = await getGstSettings(user, companyId);
  if (!view) notFound();
  const canUpdate = view.permissions.includes("company.update");
  const base = `/companies/${companyId}`;
  const option = (l: { id: string; name: string; path: string }) => ({ id: l.id, label: `${l.name} (${l.path})` });
  const liabilityLedgers = view.ledgerOptions.filter((l) => l.nature === "liability").map(option);
  const assetLedgers = view.ledgerOptions.filter((l) => l.nature === "asset").map(option);
  const groupOption = (g: { id: string; path: string }) => ({ id: g.id, label: g.path });
  const chosen = new Map((view.ledgers ?? []).map((l) => [l.key, l.id]));
  const registration = view.registration;
  const roundingWords = view.taxRounding ? (TAX_ROUNDING_LABELS[view.taxRounding] ?? view.taxRounding) : null;
  const scopeWords = view.gstScope ? (GST_SCOPE_LABELS[view.gstScope] ?? view.gstScope) : null;

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title="GST"
          back={{ href: `${base}/settings`, label: "Back to settings" }}
          description="Your registration, the ledgers tax is posted to, and your tax rates."
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="" />
      </div>

      <Alert variant="info" role="note" className="px-3 py-2 text-[13px]" data-testid="gst-not-verified">
        {NOT_CA_VERIFIED_NOTE} Tax is charged only when the company is <strong>Regular</strong> and has a GSTIN; before
        that every invoice is a plain invoice with no tax, exactly as it always was.
      </Alert>

      <section aria-labelledby="gst-registration-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="gst-registration-heading" className="text-[15px] font-semibold">
            Registration
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            The GSTIN is checked for its shape and for its first two digits matching the state. The check digit is not
            verified and the number is never looked up on the GST portal.
          </p>
        </div>
        <div className="space-y-5 px-4 py-4">
          {registration ? (
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-3" data-testid="gst-registration-current">
              <div>
                <dt className="text-muted-foreground text-xs font-medium">Type</dt>
                <dd className="flex flex-wrap items-center gap-2 font-medium">
                  {REGISTRATION_LABELS[registration.type]}
                  {view.chargesTax ? (
                    <Badge variant="success">Charges tax</Badge>
                  ) : (
                    <Badge variant="neutral">Plain invoices</Badge>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs font-medium">GSTIN</dt>
                <dd className="font-medium tabular-nums">{registration.gstin ?? "None"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs font-medium">State</dt>
                <dd className="font-medium">
                  {registration.stateCode ? gstStateLabel(registration.stateCode) : "Not set"}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-sm" data-testid="gst-registration-current">
              <Badge variant="warning">Not recorded</Badge> No registration has been recorded, so every invoice is a
              plain invoice with no tax.
            </p>
          )}
          {registration ? (
            <p className="text-muted-foreground text-[13px]">{REGISTRATION_HELP[registration.type]}</p>
          ) : null}
          {canUpdate ? (
            <RegistrationForm
              companyId={companyId}
              current={{
                type: registration?.type ?? "unregistered",
                gstin: registration?.gstin ?? "",
                state: registration?.stateCode ?? "",
              }}
            />
          ) : (
            <p className="text-muted-foreground text-sm">Only a member who may edit the company can change this.</p>
          )}
        </div>
      </section>

      <section aria-labelledby="gst-ledgers-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="gst-ledgers-heading" className="text-[15px] font-semibold">
            GST ledgers
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            A sales invoice posts the tax it charges to the three <strong>output</strong> ledgers (tax you owe:
            liability ledgers); a purchase bill posts the tax charged to you to the three <strong>input</strong> ledgers
            (tax you paid: asset ledgers). Khata Grid does not decide which group they belong to, and no input-credit
            rule is applied: the input ledgers simply record the tax on your bills. Choose them before the first invoice
            with tax is saved.
          </p>
        </div>
        <div className="space-y-5 px-4 py-4">
          {view.ledgers ? (
            <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-3" data-testid="gst-ledgers-current">
              {view.ledgers.map((l) => (
                <div key={l.key}>
                  <dt className="text-muted-foreground text-xs font-medium">{l.label}</dt>
                  <dd className="font-medium">
                    {l.name} {l.active ? null : <Badge variant="warning">Inactive</Badge>}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-sm" data-testid="gst-ledgers-current">
              <Badge variant="warning">Not chosen</Badge> An invoice with tax cannot be saved until the six ledgers are
              chosen.
            </p>
          )}
          {canUpdate ? (
            <div className="grid gap-6">
              {view.ledgerOptions.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">Use ledgers you already have</h3>
                  <ChooseGstLedgersForm
                    companyId={companyId}
                    liabilityLedgers={liabilityLedgers}
                    assetLedgers={assetLedgers}
                    current={{
                      outputCgstId: chosen.get("outputCgst") ?? "",
                      outputSgstId: chosen.get("outputSgst") ?? "",
                      outputIgstId: chosen.get("outputIgst") ?? "",
                      inputCgstId: chosen.get("inputCgst") ?? "",
                      inputSgstId: chosen.get("inputSgst") ?? "",
                      inputIgstId: chosen.get("inputIgst") ?? "",
                    }}
                  />
                </div>
              ) : null}
              {view.groups.length > 0 && !view.ledgers ? (
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold">Or create them in one step</h3>
                  <CreateGstLedgersForm
                    companyId={companyId}
                    liabilityGroups={view.groups.filter((g) => g.nature === "liability").map(groupOption)}
                    assetGroups={view.groups.filter((g) => g.nature === "asset").map(groupOption)}
                  />
                </div>
              ) : null}
              {view.ledgerOptions.length === 0 && view.groups.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  There are no ledgers or groups to choose from yet.{" "}
                  <Link className={linkClass} href={`${base}/accounts`}>
                    Open Accounts
                  </Link>{" "}
                  to load the starter chart or add a group.
                </p>
              ) : null}
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              Only a member who may edit the company can choose the GST ledgers.
            </p>
          )}
        </div>
      </section>

      <section aria-labelledby="gst-rates-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="gst-rates-heading" className="text-[15px] font-semibold">
            Tax rates
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            You add the rates your company charges: none is pre-loaded. A line of an invoice picks one of them; a line
            without a rate is not taxed. A rate&apos;s percentage never changes once created (add another rate instead);
            you can rename it or deactivate it.
          </p>
        </div>
        <div className="space-y-5 px-4 py-4">
          {view.rates.length === 0 ? (
            <p className="text-sm" data-testid="gst-rates-empty">
              <Badge variant="neutral">None yet</Badge> No tax rate has been added.
            </p>
          ) : (
            <TableWrap className="rounded-lg shadow-none">
              <Table aria-label="Tax rates" className="text-[13px]" data-testid="gst-rates-table">
                <THead>
                  <tr>
                    <Th className="px-3 py-2 text-xs">Rate</Th>
                    <Th className="px-3 py-2 text-xs">Name</Th>
                    <Th className="px-3 py-2 text-xs">Status</Th>
                    {canUpdate ? <Th className="px-3 py-2 text-xs">Change</Th> : null}
                  </tr>
                </THead>
                <TBody>
                  {view.rates.map((r) => (
                    <tr key={r.id} data-testid={`gst-rate-${displayRate(r.ratePercent)}`}>
                      <Td className="px-3 py-2 align-middle tabular-nums">{displayRate(r.ratePercent)}%</Td>
                      <Td className="px-3 py-2 align-middle">{r.name}</Td>
                      <Td className="px-3 py-2 align-middle">
                        {r.active ? <Badge variant="success">Active</Badge> : <Badge variant="neutral">Inactive</Badge>}
                      </Td>
                      {canUpdate ? (
                        <Td className="px-3 py-2 align-middle">
                          <TaxRateRowForm companyId={companyId} rate={r} />
                        </Td>
                      ) : null}
                    </tr>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          )}
          {canUpdate ? (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Add a tax rate</h3>
              <AddTaxRateForm companyId={companyId} />
            </div>
          ) : null}
        </div>
      </section>

      <section aria-labelledby="gst-options-heading" className="bg-card rounded-lg border">
        <div className="space-y-1 border-b px-4 py-3">
          <h2 id="gst-options-heading" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
            Rounding and scope <Badge variant="warning">Provisional</Badge>
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px]">
            These two choices are made in the company policies on the{" "}
            <Link className={linkClass} href={`${base}/settings`}>
              Settings page
            </Link>
            . They are provisional until your Chartered Accountant confirms them.
          </p>
        </div>
        <dl className="grid gap-x-8 gap-y-3 px-4 py-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground text-xs font-medium">Tax rounding</dt>
            <dd className="font-medium" data-testid="gst-rounding-current">
              {roundingWords ?? "Not shown"}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs font-medium">GST scope</dt>
            <dd className="font-medium" data-testid="gst-scope-current">
              {scopeWords ?? "Not shown"}
            </dd>
          </div>
        </dl>
        {view.chargesTax ? (
          <p className="text-muted-foreground border-t px-4 py-3 text-[13px]">
            The GST working paper is in{" "}
            <Link className={linkClass} href={`${base}/reports/gst`}>
              Reports
            </Link>
            . It is a working paper, not a return.
          </p>
        ) : null}
      </section>
    </div>
  );
}
