import { describe, expect, it, vi } from "vitest";
import { healthResponse } from "./health";
import { GET } from "./route";

describe("GET /api/health", () => {
  it("returns 200 with a fixed body and no-store caching", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("exposes nothing but the status field (no versions, env or timestamps)", async () => {
    const body = (await GET().json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["status"]);
  });
});

describe("the failure path (D-062)", () => {
  it("a healthy check never calls the alert hook and keeps the exact contract", async () => {
    const onFailure = vi.fn();
    const response = healthResponse({ probe: () => undefined, onFailure });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("a failing check answers 503 with a fixed body (never the error), no-store, and alerts once", async () => {
    const onFailure = vi.fn();
    const response = healthResponse({
      probe: () => {
        throw new Error("database password is hunter2");
      },
      onFailure,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: "error" });
    expect(text).not.toContain("hunter2");
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("a broken alert hook does not change the answer", async () => {
    const response = healthResponse({
      probe: () => {
        throw new Error("x");
      },
      onFailure: () => {
        throw new Error("alert broke");
      },
    });
    expect(response.status).toBe(503);
  });
});
