/**
 * Structural guards for the platform-administrator feature (D-062, which amends D-011). They read the SOURCE TREE, so a
 * future change that quietly spreads the Auth admin key, or exposes the Admin area without its guard, fails here even
 * if every behavioural test still passes.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter((f) => /\.(ts|tsx|mjs)$/.test(f))
  .filter((f) => !f.startsWith("src/generated/"));
const isTest = (f: string) => /\.test\.(ts|tsx)$/.test(f);
const read = (f: string) => readFileSync(path.join(root, f), "utf8");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const sources = files.filter((f) => !isTest(f)).map((f) => ({ file: f, text: read(f), code: stripComments(read(f)) }));

const ADMIN_API = "src/lib/auth/admin-api.server.ts";

describe("the Auth admin key is read in exactly one file (D-062)", () => {
  it("`AUTH_ADMIN_KEY` appears in code only in the environment schema (its declaration) and admin-api.server.ts", () => {
    const hits = sources.filter((s) => /AUTH_ADMIN_KEY/.test(s.code)).map((s) => s.file);
    expect(hits.sort()).toEqual([ADMIN_API, "src/lib/env/schema.ts"]);
  });

  it("it is READ (as a property of the validated environment) only in admin-api.server.ts", () => {
    // `schema.ts` declares and validates the variable and copies it into the typed environment: that is the declaration, not a use.
    const readers = sources
      .filter((s) => s.file !== "src/lib/env/schema.ts")
      .filter((s) =>
        /\.\s*AUTH_ADMIN_KEY\b|\[\s*["']AUTH_ADMIN_KEY["']\s*\]|\{[^}]*\bAUTH_ADMIN_KEY\b[^}]*\}\s*=/.test(s.code),
      )
      .map((s) => s.file);
    expect(readers).toEqual([ADMIN_API]);
  });

  it("nothing reads it straight from process.env, and `process.env` is not used to reach it dynamically", () => {
    for (const s of sources) {
      expect(
        /process\.env\.AUTH_ADMIN_KEY|process\.env\[/.test(s.code) && s.file !== "src/lib/env.server.ts",
        s.file,
      ).toBe(false);
    }
  });

  it("the module never logs and never writes to the console (it handles the key)", () => {
    const code = sources.find((s) => s.file === ADMIN_API)!.code;
    expect(code).not.toMatch(/logger|console\./);
  });

  it("the module is server-only and keeps its four operations (no delete, no factor or session minting)", () => {
    const text = read(ADMIN_API);
    expect(text).toMatch(/^import "server-only";/m);
    const code = stripComments(text);
    expect(code).not.toMatch(/method:\s*"DELETE"|"DELETE"|factors|\/logout|generate_link|\/invite|\/token/i);
    const calls = [
      ...code.matchAll(/await call\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*(`[^`]*`|"[^"]*"|\w+\([^)]*\))/g),
    ].map((m) => `${m[1]} ${m[2]!.trim()}`);
    expect(calls.sort()).toEqual(
      [
        "GET `/admin/users?page=${page}&per_page=${perPage}`",
        'POST "/admin/users"',
        "PUT userPath(userId)",
        "PUT userPath(userId)",
      ].sort(),
    );
  });
});

describe("only reviewed code may import the admin module or the administrator logic", () => {
  const importers = (needle: RegExp) =>
    sources
      .filter((s) => needle.test(s.code))
      .map((s) => s.file)
      .sort();

  it("admin-api.server.ts is imported only by the platform-admin module and the change-password page and action", () => {
    expect(
      importers(/from\s+["'](@\/lib\/auth\/admin-api\.server|\.\/admin-api\.server|\.\.\/auth\/admin-api\.server)["']/),
    ).toEqual([
      "src/app/account/password/actions.ts",
      "src/app/account/password/page.tsx",
      "src/app/admin/users/page.tsx",
      "src/modules/platform-admin/accounts.ts",
      "src/modules/platform-admin/index.ts",
    ]);
  });

  it('no browser-visible ("use client") file imports the admin module, the password flow, the guard or the admin module\'s index', () => {
    const client = sources.filter((s) => /^\s*["']use client["']/m.test(s.text));
    expect(client.length).toBeGreaterThan(5); // the scan really sees client components
    for (const s of client) {
      expect(
        /admin-api\.server|password\.server|platform-admin\.server|@\/modules\/platform-admin|temp-password/.test(
          s.code,
        ),
        s.file,
      ).toBe(false);
    }
  });

  it("the temporary-password generator is used only by the platform-admin module", () => {
    expect(importers(/from\s+["']@\/lib\/auth\/temp-password["']/)).toEqual(["src/modules/platform-admin/index.ts"]);
  });
});

describe("the Admin area is guarded where it matters", () => {
  const adminFiles = sources.filter((s) => s.file.startsWith("src/app/admin/"));

  it("every Admin page and every Admin Server Action file calls requirePlatformAdmin itself (a layout alone is not a guard)", () => {
    const guarded = adminFiles.filter((s) => /(^|\/)(page|actions)\.tsx?$/.test(s.file));
    expect(guarded.map((s) => s.file).sort()).toEqual([
      "src/app/admin/actions.ts",
      "src/app/admin/page.tsx",
      "src/app/admin/users/actions.ts",
      "src/app/admin/users/page.tsx",
    ]);
    for (const s of guarded) expect(s.code, s.file).toMatch(/await requirePlatformAdmin\(/);
  });

  it("every exported Server Action calls requirePlatformAdmin before anything else", () => {
    for (const s of adminFiles.filter((f) => /actions\.ts$/.test(f.file))) {
      const bodies = s.code.split(/export async function /).slice(1);
      expect(bodies.length, s.file).toBeGreaterThan(0);
      for (const body of bodies) {
        const firstStatement = body.slice(body.indexOf("{") + 1).trimStart();
        expect(firstStatement, `${s.file}: ${body.slice(0, 40)}`).toMatch(
          /^const admin = await requirePlatformAdmin\(/,
        );
      }
    }
  });

  it("the layout also guards (so a non-administrator is not even shown the chrome)", () => {
    expect(adminFiles.find((s) => s.file === "src/app/admin/layout.tsx")!.code).toMatch(/await requirePlatformAdmin\(/);
  });

  it("no Admin client component takes an administrator flag or identity from the browser", () => {
    for (const s of adminFiles)
      expect(/formData\.get\(["'](isAdmin|admin|role|userId|actor)["']\)/.test(s.code), s.file).toBe(false);
  });
});

describe("the must-change flag is enforced at the database boundary", () => {
  it("withUser and withTenant both call the guard before opening a transaction", () => {
    const code = stripComments(read("src/lib/db/context.server.ts"));
    expect(code).toMatch(/function assertSettledUser/);
    expect((code.match(/assertSettledUser\(user\)/g) ?? []).length).toBe(2);
    const withUser = code.slice(code.indexOf("export async function withUser"));
    expect(withUser.indexOf("assertSettledUser(user)")).toBeLessThan(withUser.indexOf("$transaction"));
  });
});
