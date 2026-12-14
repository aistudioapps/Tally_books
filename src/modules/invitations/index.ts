import "server-only";
import { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { getServerEnv } from "@/lib/env.server";
import { withUser } from "@/lib/db";
import { logger } from "@/lib/logger.server";
import { kgTokenOf, refused, type ActionResult } from "@/lib/kg-errors";
import { readInCompany, writeInCompany } from "@/lib/tenant.server";
import { createDelivery, type InvitationDelivery } from "./delivery";
import { generateInvitationToken, hashInvitationToken, invitationLink, isWellFormedToken } from "./token";

/** Default lifetime of an invitation (the database caps it at 30 days). PROVISIONAL, owner-configurable later. */
export const INVITATION_TTL_HOURS = 168;

const log = logger.child({ module: "invitations" });

let delivery: InvitationDelivery | undefined;
function getDelivery(): InvitationDelivery {
  if (!delivery) {
    const env = getServerEnv();
    delivery = createDelivery(env.INVITATION_DELIVERY, env.NODE_ENV);
  }
  return delivery;
}

export interface PendingInvitation {
  id: string;
  email: string;
  roleName: string;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

/** Pending invitations of the company (needs `members.invite`; the token hash is not even readable by the app role). */
export async function listPendingInvitations(
  user: VerifiedUser,
  companyIdHint: string,
): Promise<PendingInvitation[] | null> {
  return readInCompany(user, companyIdHint, "members.invite", async ({ tx }) => {
    const rows = await tx.$queryRaw<
      { id: string; email: string; role_name: string; created_at: string; expires_at: string; expired: boolean }[]
    >`
      SELECT i.id::text AS id, i.email, r.name AS role_name,
             to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') AS created_at,
             to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"') AS expires_at,
             i.expires_at <= clock_timestamp() AS expired
        FROM app.invitations i JOIN app.roles r ON r.id = i.role_id
       WHERE i.status = 'pending' ORDER BY i.created_at DESC`;
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      roleName: r.role_name,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      expired: r.expired,
    }));
  });
}

export const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().min(3).max(320).email(),
  roleId: z.string().uuid(),
});

export interface InvitationIssued {
  id: string;
  delivered: boolean;
  /** The one-time link, shown to the INVITER only when nothing was delivered. Never stored, never logged. */
  link: string | null;
}

export async function createInvitation(
  user: VerifiedUser,
  companyIdHint: string,
  input: z.infer<typeof inviteSchema>,
): Promise<ActionResult<InvitationIssued>> {
  const { token, hash } = generateInvitationToken();
  const result = await writeInCompany(user, companyIdHint, "members.invite", async ({ tx }) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_invitation(${input.email}, ${input.roleId}::uuid, ${hash}, ${INVITATION_TTL_HOURS}::int)::text AS id`;
    const id = rows[0]!.id;
    const [info] = await tx.$queryRaw<
      { company_name: string; role_name: string; inviter_name: string | null; expires_at: Date }[]
    >`
      SELECT (SELECT name FROM app.companies WHERE id = app.current_company_id()) AS company_name,
             (SELECT name FROM app.roles WHERE id = ${input.roleId}::uuid) AS role_name,
             (SELECT full_name FROM app.users WHERE id = app.current_user_id()) AS inviter_name,
             (SELECT expires_at FROM app.invitations WHERE id = ${id}::uuid) AS expires_at`;
    return { id, info: info! };
  });
  if (!result.ok) return result;

  const link = invitationLink(token, getServerEnv().APP_ORIGIN);
  let delivered = false;
  try {
    const outcome = await getDelivery().deliver({
      to: input.email,
      companyName: result.value.info.company_name,
      roleName: result.value.info.role_name,
      inviterName: result.value.info.inviter_name,
      link,
      expiresAt: result.value.info.expires_at,
      invitationId: result.value.id, // not secret: only for the failure log line and the administrator alert
    });
    delivered = outcome.delivered;
  } catch {
    log.warn("invitations.delivery_failed", { invitationId: result.value.id }); // never the link, the e-mail or the error text
  }
  // The audit trail records THAT a link was issued and whether it was delivered, never the link or the recipient.
  await writeInCompany(user, companyIdHint, null, async ({ tx }) => {
    const details = JSON.stringify({ delivered, provider: getDelivery().id });
    await tx.$executeRaw`
      SELECT app.record_audit_event('invitation.link_issued', 'invitations', ${result.value.id}, ${details}::jsonb)`;
  });
  return { ok: true, value: { id: result.value.id, delivered, link: delivered ? null : link } };
}

export async function revokeInvitation(
  user: VerifiedUser,
  companyIdHint: string,
  invitationId: string,
): Promise<ActionResult> {
  const id = z.string().uuid().safeParse(invitationId);
  if (!id.success) return refused("kg_not_found");
  return writeInCompany(user, companyIdHint, "members.invite", async ({ tx }) => {
    await tx.$executeRaw`SELECT app.revoke_invitation(${id.data}::uuid)`;
    return undefined;
  });
}

/**
 * Redeem a token for the SIGNED-IN user. Every failure (malformed, unknown, expired, revoked, used, wrong account,
 * inviter no longer allowed, suspended member) is the same refusal, and a wrong account does not consume the token.
 * The token is hashed here; the database only ever sees the hash.
 */
export async function acceptInvitation(user: VerifiedUser, token: unknown): Promise<ActionResult<string>> {
  if (!isWellFormedToken(token)) return refused("kg_invitation_invalid");
  // The e-mail must be CONFIRMED at the Auth server and is passed fresh from `getUser`; the database requires it to
  // equal the invited and the stored address (an e-mail changed in Auth after first sign-in cannot redeem anything).
  if (!user.emailConfirmed || !user.email) return refused("kg_invitation_invalid");
  const authEmail = user.email;
  const hash = hashInvitationToken(token);
  try {
    const companyId = await withUser(user, async (tx) => {
      const rows = await tx.$queryRaw<
        { company: string }[]
      >`SELECT app.accept_invitation(${hash}, ${authEmail})::text AS company`;
      return rows[0]!.company;
    });
    return { ok: true, value: companyId };
  } catch (error) {
    const known = kgTokenOf(error);
    if (known === "kg_invitation_invalid" || known === "kg_not_authenticated") return refused(known);
    throw error;
  }
}
