/**
 * Administrator-created accounts, temporary passwords and the forced password change (D-062), production build. Real
 * Auth (GoTrue), real database, no mocks.
 *
 * It relies on `PLATFORM_ADMIN_EMAILS` (the demo Alice) and `AUTH_ADMIN_KEY` being present in `.env.local`, which
 * `pnpm db:dev-env` writes. Without them /admin is a 404 for everybody and the first test fails at its first assertion.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { initDemo, mainText, signInAndWait, signInWith, watchForProblems } from "./support/helpers";

test.beforeAll(initDemo);

const NEW_PASSWORD = () => `Chosen-by-me-${randomUUID().slice(0, 12)}`;

test.describe("administrator-created accounts", () => {
  test("an administrator creates an account; the person must choose their own password before anything else", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const problems = watchForProblems(page);
    const email = `created-${randomUUID().slice(0, 8)}@demo.example.test`;
    const fullName = "E2E Created Person";

    // 1. Alice (a listed platform administrator, two-step verified) opens Administration and creates the account.
    await signInAndWait(page, "alice");
    await page.getByRole("link", { name: "Administration" }).click();
    await expect(page).toHaveURL((u) => u.pathname === "/admin");
    await expect(page.getByRole("heading", { name: "Administration", level: 1 })).toBeVisible();
    await page
      .getByRole("navigation", { name: "Administration sections" })
      .getByRole("link", { name: "Accounts" })
      .click();
    await expect(page).toHaveURL((u) => u.pathname === "/admin/users");

    await page.getByLabel("E-mail address").fill(email);
    await page.getByLabel("Full name").fill(fullName);
    const created = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/admin/users",
    );
    await page.getByRole("button", { name: "Create account" }).click();
    const response = await created;
    // The one-time password travels in this response: it must never be cached anywhere.
    expect(response.headers()["cache-control"] ?? "").toMatch(/no-store/);

    const panel = page.getByRole("status").filter({ has: page.getByTestId("temporary-password") });
    await expect(panel).toContainText(`Account created for ${fullName}`);
    const temporaryPassword = (await page.getByTestId("temporary-password").innerText()).trim();
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(16);
    expect(page.url()).not.toContain(temporaryPassword); // never in the URL

    // The list now shows the account with the "must change password" badge.
    const row = page.getByRole("row", { name: new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
    await expect(row).toContainText("Must change password");
    await expect(row).toContainText(fullName);

    // The page does not scroll sideways at the phone width either.
    await page.setViewportSize({ width: 360, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
      0,
    );
    await page.setViewportSize({ width: 1280, height: 720 });

    // 2. The new person signs in (fresh browser context) with the temporary password and is held on /account/password.
    const personCtx = await browser.newContext();
    const person = await personCtx.newPage();
    const personProblems = watchForProblems(person);
    await signInWith(person, email, temporaryPassword);
    await person.waitForURL((u) => u.pathname === "/account/password", { timeout: 30_000 });
    await expect(person.getByRole("heading", { name: "Choose your own password", level: 1 })).toBeVisible();

    // Nothing else is reachable while the flag is set: the application pages send them back here.
    for (const path of ["/companies", "/companies/new", "/"]) {
      await person.goto(path);
      await expect(person, path).toHaveURL((u) => u.pathname === "/account/password");
    }
    // ... and /admin is the generic 404 (not an administrator).
    expect((await person.goto("/admin"))?.status()).toBe(404);

    // A wrong temporary password and a too-short new one are refused with a clear message.
    await person.goto("/account/password");
    await person.getByLabel("Temporary password").fill("not-the-temporary-password");
    await person.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD());
    await person.getByLabel("Confirm new password").fill("something-else-entirely");
    await person.getByRole("button", { name: "Change password" }).click();
    await expect(person.locator("form").getByRole("alert")).toBeVisible();
    await expect(person).toHaveURL((u) => u.pathname === "/account/password");

    // 3. The right one, with a new password of their own: released, and Continue leads into the application.
    const chosen = NEW_PASSWORD();
    await person.getByLabel("Temporary password").fill(temporaryPassword);
    await person.getByLabel("New password", { exact: true }).fill(chosen);
    await person.getByLabel("Confirm new password").fill(chosen);
    await person.getByRole("button", { name: "Change password" }).click();
    await expect(person.getByRole("status").filter({ hasText: "Your password was changed" })).toBeVisible();
    await person.getByRole("link", { name: "Continue" }).click();
    await expect(person).toHaveURL((u) => u.pathname === "/companies");
    // The top bar shows the signed-in e-mail address (the name is shown in the members list and in the audit log).
    await expect(person.getByTestId("signed-in-as")).toContainText(email);

    // The administrator list no longer flags the account.
    await page.reload();
    await expect(row).not.toContainText("Must change password");

    // The person is not an administrator: Administration is a generic 404 for them, with no menu entry either.
    expect((await person.goto("/admin"))?.status()).toBe(404);
    expect((await person.goto("/admin/users"))?.status()).toBe(404);
    await person.goto("/companies");
    await expect(person.getByRole("link", { name: "Administration" })).toHaveCount(0);

    // 4. The temporary password is dead; the chosen one works in yet another context.
    const again = await browser.newContext();
    const retry = await again.newPage();
    await signInWith(retry, email, temporaryPassword);
    await expect(retry.locator("form").getByRole("alert")).toBeVisible();
    await expect(retry).toHaveURL((u) => u.pathname === "/login");
    await signInWith(retry, email, chosen);
    await expect(retry).toHaveURL((u) => u.pathname === "/companies");

    await personCtx.close();
    await again.close();
    expect(problems.filter((p) => !/404|Failed to load resource/.test(p))).toEqual([]);
    expect(personProblems.filter((p) => !/404|Failed to load resource|401|400/.test(p))).toEqual([]);
  });

  test("an administrator issues a new temporary password; the old password stops working and the person must change again", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const email = `reset-${randomUUID().slice(0, 8)}@demo.example.test`;
    const fullName = "E2E Reset Person";

    await signInAndWait(page, "alice");
    await page.goto("/admin/users");
    await page.getByLabel("E-mail address").fill(email);
    await page.getByLabel("Full name").fill(fullName);
    await page.getByRole("button", { name: "Create account" }).click();
    const first = (await page.getByTestId("temporary-password").innerText()).trim();

    // Issuing a new one is a two-step action: the confirm step names the account.
    await page.reload();
    const row = page.getByRole("row", { name: new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
    await row.getByRole("button", { name: /Issue new temporary password/ }).click();
    await expect(row).toContainText(`Replace the password of ${email}?`);
    await row.getByRole("button", { name: "Confirm: issue new password" }).click();
    const second = (await row.getByTestId("temporary-password").innerText()).trim();
    expect(second).not.toBe(first);

    const personCtx = await browser.newContext();
    const person = await personCtx.newPage();
    await signInWith(person, email, first);
    await expect(person.locator("form").getByRole("alert")).toBeVisible(); // the first temporary password no longer signs in
    await expect(person).toHaveURL((u) => u.pathname === "/login");
    await signInWith(person, email, second);
    await person.waitForURL((u) => u.pathname === "/account/password", { timeout: 30_000 });
    await personCtx.close();
  });

  test("everyone who is not an administrator gets the same 404 as a page that does not exist", async ({
    page,
    browser,
  }) => {
    // Signed out.
    const missing = await page.goto("/admin-does-not-exist");
    expect(missing?.status()).toBe(404);
    const baseline = await mainText(page);
    for (const path of ["/admin", "/admin/users"]) {
      const out = await page.goto(path);
      expect(out?.status(), `signed out ${path}`).toBe(404);
      expect(await mainText(page), `signed out ${path}`).toBe(baseline);
    }

    // Signed in, but not listed: Carol (a Viewer; no two-step verification needed).
    const carolCtx = await browser.newContext();
    const carol = await carolCtx.newPage();
    await signInAndWait(carol, "carol");
    for (const path of ["/admin", "/admin/users"]) {
      const out = await carol.goto(path);
      expect(out?.status(), `carol ${path}`).toBe(404);
      expect(await mainText(carol), `carol ${path}`).toBe(baseline);
    }
    await carol.goto("/companies");
    await expect(carol.getByRole("link", { name: "Administration" })).toHaveCount(0);
    await carolCtx.close();
  });
});
