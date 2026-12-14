import "server-only";

/**
 * Public surface of the database boundary (D-035). The Prisma client itself is deliberately NOT exported:
 * every tenant-scoped operation goes through `withUser` / `withTenant`. `Tx` is a type only.
 */
export { provisionUser, withTenant, withUser, type TenantTransactionOptions, type Tx } from "./context.server";
