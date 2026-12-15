import "server-only";

/**
 * A user whose identity was ESTABLISHED by asking the Auth server (`getUser`, D-034) in this request.
 * The database layer (`withUser` / `withTenant`) accepts nothing else, so a user id taken from a request
 * body, a cookie, a query string or a client claim cannot become a database identity.
 *
 * The brand is enforced at RUNTIME as well as in types: only objects issued here are in the registry, so a
 * hand-built `{ id }` (or an `as VerifiedUser` cast) is rejected by `isVerifiedUser`.
 *
 * `issueVerifiedUser` may be called ONLY by `session.server.ts` (a structural test fails otherwise).
 */
export type AssuranceLevel = "aal1" | "aal2";

export interface VerifiedUser {
  readonly id: string;
  readonly email: string | null;
  readonly emailConfirmed: boolean;
  /**
   * The authentication assurance level of THIS session's access token: `aal2` after two-step verification (TOTP),
   * `aal1` after a password only, `null` when unknown. Read from a token the Auth server has just verified (getUser),
   * used for friendly decisions in the application; the database independently reads the same claim from the
   * token it verifies itself (D-047) and enforces it (D-048).
   */
  readonly aal: AssuranceLevel | null;
  /**
   * True while the account carries the administrator-set "must change password" flag (D-062): `app_metadata.
   * must_change_password === true` in the user the Auth server just returned. `app_metadata` can be written only with the
   * service key, never by the user (the Auth server answers 403 to a self-update). A flagged user may reach only
   * `/account/password` and sign-out; `withUser` / `withTenant` REFUSE them (fail closed, see src/lib/db).
   */
  readonly mustChangePassword: boolean;
}

const issued = new WeakSet<object>();
/** The access token behind each VerifiedUser. Kept OUT of the object so it cannot be logged or serialised by accident. */
const tokens = new WeakMap<object, string>();

function decodeAal(token: string | null | undefined): AssuranceLevel | null {
  if (!token) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      aal?: unknown;
    };
    return payload.aal === "aal1" || payload.aal === "aal2" ? payload.aal : null;
  } catch {
    return null;
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The display name the Auth server holds for each verified user (kept OUT of the user object, like the token). */
const names = new WeakMap<object, string>();

/**
 * A person's display name as the audit trail will record it (CA answer, D-063): text only, control and format characters
 * removed, whitespace collapsed, 1-120 characters, otherwise null. The Auth `user_metadata` it comes from is writable by
 * the user, so this is a LABEL for people to read next to the user id, never an identity: nothing authorises on it.
 */
export function normalizeDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "") return null;
  return Array.from(cleaned).slice(0, 120).join("").trim() || null;
}

export function issueVerifiedUser(fields: {
  id: string;
  email: string | null;
  emailConfirmed: boolean;
  accessToken?: string | null;
  /** The assurance level when it is NOT carried by the access token (Neon Auth: the token is an opaque session, the level
   *  comes from the signed two-step token). Absent = read from the token as before. */
  aal?: AssuranceLevel | null;
  /** Only the boolean `true` flags the user (the caller reads `app_metadata.must_change_password` strictly); default false. */
  mustChangePassword?: boolean;
  /** The Auth `user_metadata.full_name` as received (any type); normalised by `normalizeDisplayName`. */
  fullName?: unknown;
}): VerifiedUser {
  const id = fields.id.toLowerCase();
  if (!UUID.test(id)) throw new TypeError("A verified user id must be a UUID.");
  const user: VerifiedUser = Object.freeze({
    id,
    email: fields.email,
    emailConfirmed: fields.emailConfirmed,
    aal: fields.aal !== undefined ? fields.aal : decodeAal(fields.accessToken),
    mustChangePassword: fields.mustChangePassword === true,
  });
  issued.add(user);
  if (fields.accessToken) tokens.set(user, fields.accessToken);
  const name = normalizeDisplayName(fields.fullName);
  if (name) names.set(user, name);
  return user;
}

/** The verified user's display name for the audit trail, or null. See `normalizeDisplayName`. */
export function displayNameOf(user: VerifiedUser): string | null {
  assertVerifiedUser(user);
  return names.get(user) ?? null;
}

/** The access token to hand to the DATABASE for its own verification (D-047). Only src/lib/db may use it. */
export function accessTokenOf(user: VerifiedUser): string | null {
  assertVerifiedUser(user);
  return tokens.get(user) ?? null;
}

export function isVerifiedUser(value: unknown): value is VerifiedUser {
  return typeof value === "object" && value !== null && issued.has(value);
}

export function assertVerifiedUser(value: unknown): asserts value is VerifiedUser {
  if (!isVerifiedUser(value)) throw new TypeError("A VerifiedUser issued by getVerifiedUser() is required.");
}
