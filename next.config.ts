import path from "node:path";
import type { NextConfig } from "next";
import { staticSecurityHeaders } from "./src/lib/security-headers";

/**
 * Next.js configuration (Next.js 16, App Router, Turbopack by default).
 *
 * Minimal. Static security headers are added here (Q3); the nonce CSP is in src/proxy.ts; environment
 * validation runs at boot from src/instrumentation.ts. Only NODE_ENV (framework-set) is read here.
 *
 * NOT enabled on purpose:
 * - `cacheComponents` / "use cache": tenant-scoped data must not be cached until a feature
 *   spec justifies it, with the tenant in the key and a cross-tenant test (architecture §8a).
 * - `experimental.agentFeedback`: not authorised by the project owner.
 */
const projectRoot = path.resolve(__dirname);
// NODE_ENV is set by the Next.js CLI (`next dev` / `next build` / `next start`), not by a secret.
const isProduction = process.env.NODE_ENV === "production";

const nextConfig: NextConfig = {
  // Static security headers on every response (API routes included). The per-request nonce CSP is in src/proxy.ts.
  async headers() {
    return [{ source: "/:path*", headers: staticSecurityHeaders(isProduction).map((h) => ({ ...h })) }];
  },
  reactStrictMode: true,
  // The production build type-checks the application only (tsconfig.build.json): test files and the shared test data in
  // `tests/` are not part of it. A Vercel build removes `tests/` (`.vercelignore`) and failed on a test file that imports
  // from it (2026-12-10). `pnpm typecheck` still checks everything with tsconfig.json.
  typescript: { tsconfigPath: "tsconfig.build.json" },
  // Do not advertise the framework in an `X-Powered-By` response header.
  poweredByHeader: false,
  // The parent folder of this repository contains an unrelated project with its own
  // package.json / lockfile / next.config. Pin the roots explicitly so Next.js never
  // infers a workspace root outside this repository.
  turbopack: { root: projectRoot },
  outputFileTracingRoot: projectRoot,
  experimental: {
    // Development only: do NOT persist Turbopack's incremental cache to `.next/dev/cache`. On 2026-11-30 that
    // on-disk cache was corrupted ("Cache corruption detected: checksum mismatch ... .sst") while several tools used
    // the project at the same time, and `next dev` aborted. Without the cache a restart recompiles pages on first
    // visit (a few seconds slower); nothing else changes, and production builds are unaffected (they have their own
    // setting, `turbopackFileSystemCacheForBuild`). Re-enable if cold starts become a problem and only one process
    // ever uses the project.
    turbopackFileSystemCacheForDev: false,
  },
};

export default nextConfig;
