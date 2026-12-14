/**
 * E-mail sign-up and password reset (D-062), end to end on the DEFAULT local stack: real browser, production build, real
 * Auth service, real PostgreSQL. The default stack is invitation-only (the Auth server has sign-up disabled), so this file
 * proves the safe default: no sign-up door, one neutral answer for "forgot password", links from e-mails that fail the
 * same way every time, and a reset page an ordinary session cannot use.
 *
 * The full sign-up / reset round trip with REAL e-mail (sign-up enabled Auth server + mail sink) is covered by
 * `tests/db/email-signup.test.ts`; it needs the second Auth server and so is not part of the browser suite.
 */
import { expect, test } from "@playwright/test";
import {
  COOKIE_ACCESS,
  COOKIE_REFRESH,
  initDemo,
  mainText,
  newUser,
  sessionCookies,
  signInAndWait,
} from "./support/helpers";

test.beforeAll(initDemo);

test.describe("sign-up is closed by default", () => {
  test("the sign-in page offers no way to create an account and says access is by invitation", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("link", { name: "Create an account" })).toHaveCount(0);
    await expect(page.getByText("Access is by invitation only")).toBeVisible();
  });

  test("/signup and /signup/check-email are plain 404s (nothing says a sign-up feature exists)", async ({
    request,
  }) => {
    for (const path of ["/signup", "/signup/check-email"]) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(404);
    }
  });
});

test.describe("forgot password gives one neutral answer", () => {
  test("a known address and an unknown address get exactly the same page", async ({ page }) => {
    const known = await newUser("forgot");
    const answers: string[] = [];
    for (const email of [known.email, `nobody-${Date.now()}@demo.example.test`]) {
      await page.goto("/forgot-password");
      await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
      await page.getByLabel("E-mail address").fill(email);
      await page.getByRole("button", { name: "Send reset link" }).click();
      await expect(page).toHaveURL(/\/forgot-password\/sent$/);
      await expect(page.getByRole("heading", { name: "Check your e-mail" })).toBeVisible();
      answers.push(await mainText(page));
    }
    expect(answers[0]).toBe(answers[1]);
    expect(answers[0]).toContain("If an account exists for that address");
    for (const text of answers) expect(text).not.toContain("@");
  });

  test("a malformed address is the only thing reported, and it says nothing about accounts", async ({ page }) => {
    await page.goto("/forgot-password");
    await page.getByLabel("E-mail address").fill("not-an-address");
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    await expect(page.getByText("Enter a valid e-mail address.")).toBeVisible();
  });
});

test.describe("links from e-mails", () => {
  test("an invented, malformed or wrong-purpose link fails the same way every time, sets no session, redirects only to fixed places", async ({
    request,
    context,
  }) => {
    const bad = [
      "/auth/confirm",
      "/auth/confirm?token_hash=abc&type=signup",
      `/auth/confirm?token_hash=${"a".repeat(40)}&type=signup`,
      `/auth/confirm?token_hash=${"a".repeat(40)}&type=recovery`,
      `/auth/confirm?token_hash=${"a".repeat(40)}&type=magiclink`,
      `/auth/confirm?token_hash=${"a".repeat(40)}&type=recovery&next=https://evil.example/`,
      "/auth/confirm?token_hash=../../etc/passwd&type=recovery",
    ];
    for (const path of bad) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(303);
      expect(response.headers().location, path).toBe("/login?link=invalid");
      expect(response.headers()["cache-control"], path).toContain("no-store");
      expect(response.headers()["set-cookie"], path).toBeUndefined();
    }
    const cookies = await sessionCookies(context);
    expect(cookies.access).toBeUndefined();
    expect(cookies.refresh).toBeUndefined();
  });

  test("the browser lands on the sign-in page with a fixed message and nothing from the URL in it", async ({
    page,
  }) => {
    await page.goto(`/auth/confirm?token_hash=${"b".repeat(40)}&type=recovery`);
    await expect(page).toHaveURL(/\/login\?link=invalid$/);
    await expect(page.getByRole("alert").filter({ hasText: "That link is not valid any more" })).toBeVisible();
    expect(await page.content()).not.toContain("b".repeat(40));
  });

  test("the notices for a confirmed address and a finished reset are fixed texts; an unknown value shows nothing", async ({
    page,
  }) => {
    await page.goto("/login?confirmed=1");
    await expect(page.getByText("Your e-mail address is confirmed. You can sign in now.")).toBeVisible();
    await page.goto("/login?reset=1");
    await expect(page.getByText("Your password has been changed.")).toBeVisible();
    await page.goto("/login?link=<script>alert(1)</script>");
    await expect(page.getByRole("heading", { name: "Sign in to Khata Grid" })).toBeVisible();
    await expect(page.getByText("That link is not valid any more")).toHaveCount(0);
    await expect(page.getByText("Your e-mail address is confirmed")).toHaveCount(0);
  });
});

test.describe("choosing a new password needs a link, not just a session", () => {
  test("a signed-out visitor sees only the generic message", async ({ page }) => {
    await page.goto("/reset-password");
    await expect(page.getByText("This page is only available from the link in a password-reset e-mail")).toBeVisible();
    await expect(page.getByLabel("New password")).toHaveCount(0);
  });

  test("an ORDINARY signed-in session cannot reach the form (a stolen session cannot change a password it does not know)", async ({
    page,
    context,
  }) => {
    await signInAndWait(page, "carol");
    const before = await sessionCookies(context);
    expect(before.access?.name).toBe(COOKIE_ACCESS);
    await page.goto("/reset-password");
    await expect(page.getByText("This page is only available from the link in a password-reset e-mail")).toBeVisible();
    await expect(page.getByLabel("New password")).toHaveCount(0);
    await expect(page.getByLabel("Confirm new password")).toHaveCount(0);
    // Looking at the page changed nothing about the session.
    const after = await sessionCookies(context);
    expect(after.access?.value).toBe(before.access?.value);
    expect(after.refresh?.name).toBe(COOKIE_REFRESH);
  });

  test("a signed-in person who opens /forgot-password is sent to their companies (not offered a reset)", async ({
    page,
  }) => {
    await signInAndWait(page, "carol");
    await page.goto("/forgot-password");
    await expect(page).toHaveURL(/\/companies$/);
  });
});
