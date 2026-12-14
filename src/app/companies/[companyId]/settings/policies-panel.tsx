import { Badge } from "@/components/ui/badge";
import {
  CHOICE_POLICIES,
  choiceValue,
  MAX_RETENTION_YEARS,
  MIN_RETENTION_YEARS,
  NOT_VERIFIED_NOTE,
  RETENTION_SENTENCE,
  type ChoicePolicyDefinition,
  type PoliciesView,
} from "@/modules/policies";
import { PolicyChoiceForm, RetentionForm, type PolicyChoiceProps } from "./policy-forms";

const LOCKED_REASONS: Record<NonNullable<PoliciesView["yearEndLock"]>, string> = {
  year_locked:
    "The year-end treatment cannot be changed now because a financial year of this company is locked. Two treatments are never mixed in the same books. If you need to change it, re-open every locked year first.",
  closing_exists:
    "The year-end treatment cannot be changed any more because a year-end closing journal exists in these books (even if it was later reversed). Two treatments are never mixed in the same books.",
};

const STOCK_LOCKED_REASON =
  "This cannot be changed any more because stock has been posted. One item's cost is never worked out two ways in the same books.";

function propsFor(def: ChoicePolicyDefinition, current: string): PolicyChoiceProps {
  return {
    policyKey: def.key,
    title: def.title,
    question: def.question,
    inactiveNote: def.active ? null : def.inactiveNote,
    options: def.options,
    current,
    notVerifiedNote: NOT_VERIFIED_NOTE,
  };
}

/** The read-only view for someone without `company.update`: what is chosen and what it means, nothing to press. */
function ChoiceReadOnly({ policy }: { policy: PolicyChoiceProps }) {
  const chosen = policy.options.find((o) => o.value === policy.current) ?? policy.options[0];
  if (!chosen) return null; // a catalogue option list is never empty; this only narrows the type
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">{policy.title}</h3>
        {policy.inactiveNote ? <Badge variant="neutral">{policy.inactiveNote}</Badge> : null}
      </div>
      <p className="text-muted-foreground text-[13px]">{policy.question}</p>
      <dl className="space-y-1">
        <dt className="text-muted-foreground text-xs font-medium">Current choice</dt>
        <dd className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {chosen.label}
          {chosen.isDefault ? (
            <Badge variant="success">Default</Badge>
          ) : (
            <Badge variant="warning">{policy.notVerifiedNote}</Badge>
          )}
        </dd>
        <dd className="text-muted-foreground max-w-3xl text-[13px] leading-5">{chosen.summary}</dd>
      </dl>
    </div>
  );
}

/**
 * The "Accounting policies" panel body (D-061): one block per setting, each saved on its own. All five choices are active:
 * the year-end treatment, (Phase 3b, D-064) the stock valuation method and the negative-stock choice, and (Phase 4, D-065)
 * the tax rounding and the GST scope, so no "Not active yet" badge is shown for any of them (a setting that is not active
 * would carry its `inactiveNote` as a badge). Someone without `company.update` sees the choices read-only. Hiding or disabling controls is convenience: the database function re-checks the permission and
 * refuses a change of the year-end treatment once a year is locked, and of the two stock settings once stock is posted.
 */
export function PoliciesPanelBody({ companyId, view }: { companyId: string; view: PoliciesView }) {
  const { policies, canEdit, yearEndLock, stockLock } = view;
  return (
    <div className="divide-y">
      {CHOICE_POLICIES.map((def) => {
        const policy = propsFor(def, choiceValue(policies, def.key));
        const lockedReason =
          def.key === "year_end_treatment" && yearEndLock
            ? LOCKED_REASONS[yearEndLock]
            : (def.key === "stock_valuation" || def.key === "negative_stock") && stockLock
              ? STOCK_LOCKED_REASON
              : null;
        return (
          <div key={def.key} className="p-5">
            {canEdit ? (
              <PolicyChoiceForm companyId={companyId} policy={policy} lockedReason={lockedReason} />
            ) : (
              <>
                <ChoiceReadOnly policy={policy} />
                {lockedReason ? <p className="text-muted-foreground mt-2 text-[13px]">{lockedReason}</p> : null}
              </>
            )}
          </div>
        );
      })}
      <div className="p-5">
        {canEdit ? (
          <RetentionForm
            companyId={companyId}
            current={policies.retentionYears}
            min={MIN_RETENTION_YEARS}
            max={MAX_RETENTION_YEARS}
            sentence={RETENTION_SENTENCE}
          />
        ) : (
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Retention period</h3>
            <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">{RETENTION_SENTENCE}</p>
            <dl>
              <dt className="text-muted-foreground text-xs font-medium">Current choice</dt>
              <dd className="text-sm font-medium">{policies.retentionYears} years</dd>
            </dl>
          </div>
        )}
      </div>
      {canEdit ? null : (
        <p className="text-muted-foreground px-5 py-3 text-[13px]">
          These settings are shown read-only. Only someone who may update the company can change them.
        </p>
      )}
    </div>
  );
}
