import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const config = JSON.parse(readFileSync(path.join(ROOT, "vercel.json"), "utf8")) as Record<string, unknown>;
const raw = readFileSync(path.join(ROOT, "vercel.json"), "utf8");

describe("vercel.json (prepared, not deployed; D-018)", () => {
  it("never deploys on a Git push", () => {
    expect(config.git).toEqual({ deploymentEnabled: false });
    expect(config.github).toBeUndefined(); // the deprecated switch must not creep back in
  });

  it("runs the exact, frozen build and pins the Mumbai region (D-012)", () => {
    expect(config.framework).toBe("nextjs");
    expect(config.installCommand).toBe("pnpm install --frozen-lockfile");
    expect(config.buildCommand).toBe("pnpm run build");
    expect(config.regions).toEqual(["bom1"]);
  });

  it("contains no environment values, secrets, cron jobs, redirects, rewrites or headers (security headers live in src/proxy.ts)", () => {
    for (const key of ["env", "build", "crons", "redirects", "rewrites", "headers", "functions"]) {
      expect(config[key], key).toBeUndefined();
    }
    expect(raw).not.toMatch(/eyJ|postgres(ql)?:\/\/|secret|password|service_role|sb_secret|NEXT_PUBLIC/i);
  });

  it("only the known keys are present (a new key needs a review)", () => {
    expect(Object.keys(config).sort()).toEqual(
      ["$schema", "buildCommand", "framework", "git", "installCommand", "regions"].sort(),
    );
  });

  it(".vercelignore keeps environment files and infrastructure out of uploads", () => {
    const ignore = readFileSync(path.join(ROOT, ".vercelignore"), "utf8");
    for (const line of [".env", ".env.*", "!.env.example", "infra/", "tests/", ".githooks/"]) {
      expect(ignore.split(/\r?\n/)).toContain(line);
    }
  });
});

describe("the production build does not need the tests folder (a Vercel build removes it; 2026-12-10)", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
  const isTestFile = (f: string) => /\.(test|fixture)\.tsx?$/.test(f);

  it("the build type-checks the application only, through tsconfig.build.json", () => {
    expect(readFileSync(path.join(ROOT, "next.config.ts"), "utf8")).toContain('tsconfigPath: "tsconfig.build.json"');
    const build = JSON.parse(readFileSync(path.join(ROOT, "tsconfig.build.json"), "utf8")) as {
      extends: string;
      include: string[];
      exclude: string[];
    };
    expect(build.extends).toBe("./tsconfig.json");
    expect(build.include.every((p) => !p.startsWith("tests") && !p.startsWith("**"))).toBe(true);
    expect(build.exclude).toEqual(expect.arrayContaining(["**/*.test.ts", "**/*.test.tsx"]));
  });

  it("no application file under src/ (apart from test and fixture files) imports from the tests folder", () => {
    const offenders = walk(path.join(ROOT, "src"))
      .filter((f) => /\.tsx?$/.test(f) && !isTestFile(f))
      .filter((f) => /from\s+["'][./]*\/?tests\//.test(readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });
});
