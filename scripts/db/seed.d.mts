export declare const DEMO_COMPANIES: { key: string; id: string; name: string; legalName: string }[];
export declare const DEMO_USERS: { key: string; email: string; fullName: string }[];
export declare const SYSTEM_ROLES: string[];
export declare const DEMO_MEMBERSHIPS: [string, string, string, string][];
export declare function seedDemo(): Promise<{ users: Record<string, string>; companies: Record<string, string> }>;
export declare function ensureAuthUser(
  user: { key: string; email: string; fullName: string },
  password: string,
): Promise<string>;
export declare function authAdmin(
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }>;
export declare function mintServiceRoleJwt(ttlSeconds?: number, issuer?: string): string;
