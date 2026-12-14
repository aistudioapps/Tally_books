import type { Metadata } from "next";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { Pagination } from "@/components/ui/data-table";
import { isAdminApiConfigured } from "@/lib/auth/admin-api.server";
import { requirePlatformAdmin } from "@/lib/platform-admin.server";
import { listAccounts, type AuthUserSummary } from "@/modules/platform-admin";
import { CreateAccountForm } from "./create-account-form";
import { ResetPasswordControl } from "./reset-password-control";

export const metadata: Metadata = { title: "Accounts | Administration" };

/** "2026-12-08 09:30 UTC" from an ISO timestamp; "Never" / "-" when there is none. */
function when(iso: string | null, none: string): string {
  if (!iso) return none;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? none : `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function Row({ user }: { user: AuthUserSummary }) {
  const label = user.email ?? "this account";
  return (
    <tr>
      <Td className="max-w-56 break-words">
        {user.fullName ?? <span className="text-muted-foreground">No name</span>}
      </Td>
      <Td className="max-w-64 break-all">{user.email ?? "-"}</Td>
      <Td>
        <div className="flex flex-wrap gap-1.5">
          {user.mustChangePassword ? <Badge variant="warning">Must change password</Badge> : null}
          {user.confirmed ? (
            <Badge variant="neutral">E-mail confirmed</Badge>
          ) : (
            <Badge variant="danger">E-mail not confirmed</Badge>
          )}
        </div>
      </Td>
      <Td className="whitespace-nowrap">{when(user.createdAt, "-")}</Td>
      <Td className="whitespace-nowrap">{when(user.lastSignInAt, "Never")}</Td>
      <Td className="min-w-56">
        <ResetPasswordControl targetId={user.id} label={label} />
      </Td>
    </tr>
  );
}

export default async function AdminUsersPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const admin = await requirePlatformAdmin("/admin/users");
  const { page } = await searchParams;
  const enabled = isAdminApiConfigured();
  const result = enabled ? await listAccounts(admin, page) : null;

  const view = result && result.ok ? result.value : null;
  const pageCount = view && view.userCount !== null ? Math.max(1, Math.ceil(view.userCount / view.perPage)) : 1;

  return (
    <PageContainer className="space-y-6 px-0 pt-5 sm:px-0 sm:pt-6">
      <PageHeader
        title="Accounts"
        description="Create a sign-in account for a person and give them a one-time temporary password. Company roles and invitations are managed inside each company."
      />

      {!enabled ? (
        <Alert variant="warning" role="status">
          Account creation in the app is OFF: the administrator key is not set on the server. Create accounts in the
          Auth dashboard instead, or set the key (see the administrator-accounts runbook).
        </Alert>
      ) : (
        <>
          <section aria-labelledby="create-heading" className="bg-card space-y-3 rounded-lg border p-4 sm:p-5">
            <h2 id="create-heading" className="text-[15px] font-semibold">
              Create an account
            </h2>
            <CreateAccountForm />
          </section>

          {result && !result.ok ? (
            <Alert variant="error" role="alert">
              {result.error}
            </Alert>
          ) : null}

          {view ? (
            <section aria-labelledby="accounts-heading" className="space-y-3">
              <h2 id="accounts-heading" className="text-[15px] font-semibold">
                All accounts{view.userCount !== null ? ` (${view.userCount})` : ""}
              </h2>
              {view.users.length === 0 ? (
                <EmptyState title="No accounts on this page" />
              ) : (
                <TableWrap>
                  <Table className="text-[13px]">
                    <caption className="sr-only">Sign-in accounts</caption>
                    <THead>
                      <tr>
                        <Th>Name</Th>
                        <Th>E-mail</Th>
                        <Th>Status</Th>
                        <Th>Created</Th>
                        <Th>Last sign-in</Th>
                        <Th>Actions</Th>
                      </tr>
                    </THead>
                    <TBody>
                      {view.users.map((user) => (
                        <Row key={user.id} user={user} />
                      ))}
                    </TBody>
                  </Table>
                </TableWrap>
              )}
              <Pagination
                page={view.page}
                pageCount={pageCount}
                hrefFor={(target) => (target === 1 ? "/admin/users" : `/admin/users?page=${target}`)}
                label="Accounts pages"
              />
            </section>
          ) : null}
        </>
      )}
    </PageContainer>
  );
}
