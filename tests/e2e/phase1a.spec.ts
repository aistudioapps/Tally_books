/**
 * Phase 1A end to end (AC-10): company creation, financial years, roles/permissions, audit viewer, invitations with
 * delivery disabled, and cross-tenant refusal for every new route. Real browser, production build, real Auth, real
 * PostgreSQL. Each journey uses brand-new Auth users so nothing depends on (or exhausts limits of) the demo data.
 */
import { expect, test } from "@playwright/test";
import {
  company,
  createCompanyAs,
  initDemo,
  mainText,
  newUser,
  signInAndWait,
  signInWith,
  watchForProblems,
} from "./support/helpers";

test.beforeAll(initDemo);

test.describe("company creation and the audit trail", () => {
  test("a new user creates a company, becomes its Owner, and the audit log shows who did what", async ({ page }) => {
    const problems = watchForProblems(page);
    const u = await newUser("founder");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    await expect(page.getByText("You are not an active member of any company yet.")).toBeVisible();

    const name = `Acme ${Date.now()}`;
    const id = await createCompanyAs(page, name, u.email, `${name} Private Limited`);
    await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible(); // the dashboard's title is the company name
    // the member list (the creator is the Owner) lives on the Settings page now
    await page.goto(`/companies/${id}/settings`);
    await expect(page.getByRole("cell", { name: "Owner" })).toBeVisible();
    await page.goto(`/companies/${id}`);
    const nav = page.getByRole("navigation", { name: "Company sections" });
    for (const link of ["Dashboard", "Members", "Roles", "Financial years", "Audit log", "Settings"]) {
      await expect(nav.getByRole("link", { name: link })).toBeVisible();
    }

    // the company is in the list
    await page.goto("/companies");
    await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();

    // profile edit (Owner has company.update), on the Settings page
    await page.goto(`/companies/${id}/settings`);
    await page.getByLabel("Company name").fill(`${name} Renamed`);
    await page.getByRole("button", { name: "Save profile" }).click();
    await expect(page.getByRole("status")).toHaveText("Profile saved.");
    await expect(page.getByRole("heading", { name: `${name} Renamed`, level: 1 })).toBeVisible();

    // audit viewer: the creation and the rename, by this user; no e-mail address anywhere on the page
    await page.goto(`/companies/${id}/audit`);
    const audit = page.getByRole("table");
    await expect(audit.getByRole("row").filter({ hasText: "companies insert" })).toHaveCount(1);
    await expect(audit.getByRole("row").filter({ hasText: "memberships insert" })).toHaveCount(1);
    await expect(audit.getByRole("row").filter({ hasText: "companies update" })).toContainText("name");
    expect(await audit.innerText()).not.toContain(u.email); // personal data is excluded from audit images

    expect(problems).toEqual([]);
  });
});

test.describe("financial years", () => {
  test("suggest, create, refuse an overlap, lock, and re-open only with a reason", async ({ page }) => {
    const problems = watchForProblems(page);
    const u = await newUser("fy");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const fyName = `FY Co ${Date.now()}`;
    const id = await createCompanyAs(page, fyName, u.email, `${fyName} Private Limited`);
    await page.goto(`/companies/${id}/financial-years`);
    await expect(page.getByText("No financial years yet.")).toBeVisible();

    const label = await page.getByLabel("Label").inputValue();
    expect(label).toMatch(/^\d{4}-\d{2}$/); // April-March suggestion
    expect(await page.getByLabel("First day").inputValue()).toMatch(/^\d{4}-04-01$/);
    expect(await page.getByLabel("Last day (inclusive)").inputValue()).toMatch(/^\d{4}-03-31$/);
    await page.getByRole("button", { name: "Create financial year" }).click();
    const years = page.getByRole("list", { name: "Financial years" });
    await expect(years.getByText(label, { exact: true })).toBeVisible();
    await expect(years.getByText("open", { exact: true })).toBeVisible();

    // the same dates again overlap (and the label is taken): refused with a fixed message
    await page.getByRole("button", { name: "Create financial year" }).click();
    await expect(page.locator("main").getByRole("alert")).toContainText(/overlaps|conflicts/);

    await page.getByRole("button", { name: `Lock ${label}` }).click();
    await expect(years.getByText("locked", { exact: true })).toBeVisible();

    await page.getByLabel(`Reason for re-opening ${label} (required)`).fill("Correcting an omitted receipt for May");
    await page.getByRole("button", { name: `Re-open ${label}` }).click();
    await expect(years.getByText("open", { exact: true })).toBeVisible();

    await page.goto(`/companies/${id}/audit?entity=financial_years`);
    await expect(page.getByRole("row").filter({ hasText: "financial_years insert" })).toHaveCount(1);
    await expect(page.getByRole("row").filter({ hasText: "financial_years update" })).toHaveCount(2);
    expect(problems).toEqual([]);
  });
});

test.describe("invitations with delivery disabled", () => {
  test("Owner invites, gets a one-time link, the invitee accepts after signing in; reuse and wrong accounts are refused identically", async ({
    browser,
  }) => {
    test.setTimeout(150_000); // five sign-ins and three browser contexts
    const owner = await newUser("owner");
    const invitee = await newUser("invitee");
    const stranger = await newUser("stranger");

    // each person signs in once so their app user exists (first verified sign-in provisions it)
    for (const u of [invitee, stranger]) {
      const ctx = await browser.newContext();
      const p = await ctx.newPage();
      await signInWith(p, u.email, u.password);
      await expect(p).toHaveURL(/\/companies$/);
      await ctx.close();
    }

    const ownerCtx = await browser.newContext();
    const ownerPage = await ownerCtx.newPage();
    const problems = watchForProblems(ownerPage);
    await signInWith(ownerPage, owner.email, owner.password);
    await expect(ownerPage).toHaveURL(/\/companies$/);
    const inviteName = `Invite Co ${Date.now()}`;
    const id = await createCompanyAs(ownerPage, inviteName, owner.email, `${inviteName} Private Limited`);

    const invite = async (email: string, role: string): Promise<string> => {
      await ownerPage.goto(`/companies/${id}/members`);
      await ownerPage.getByLabel("E-mail address").fill(email);
      await ownerPage.getByLabel("Role", { exact: true }).selectOption({ label: role });
      await ownerPage.getByRole("button", { name: "Create invitation" }).click();
      await expect(ownerPage.getByRole("status")).toContainText("E-mail delivery is not enabled");
      const link = await ownerPage.getByLabel("One-time invitation link").inputValue();
      expect(link).toMatch(/^\/invitations\/accept#t=[A-Za-z0-9_-]{43}$/);
      return link;
    };

    const link = await invite(invitee.email, "Viewer");
    const token = link.split("#t=")[1]!;
    await expect(ownerPage.getByRole("list", { name: "Pending invitations" })).toContainText(invitee.email);

    // the token is nowhere in the server-rendered page, the audit log, or any later page of the inviter
    await ownerPage.goto(`/companies/${id}/audit`);
    expect(await ownerPage.content()).not.toContain(token);
    await expect(ownerPage.getByRole("row").filter({ hasText: "invitation.link_issued" })).toHaveCount(1);
    await expect(ownerPage.getByRole("row").filter({ hasText: "invitations insert" })).toHaveCount(1);

    // 1) a WRONG account opens the link: one generic refusal, and the token is NOT consumed
    const strangerCtx = await browser.newContext();
    const strangerPage = await strangerCtx.newPage();
    await signInWith(strangerPage, stranger.email, stranger.password);
    await expect(strangerPage).toHaveURL(/\/companies$/);
    await strangerPage.goto(link);
    await expect(strangerPage).toHaveURL(/\/invitations\/accept$/); // the fragment left the address bar at once
    await strangerPage.getByRole("button", { name: "Accept invitation" }).click();
    const refusal = strangerPage.getByRole("alert").or(strangerPage.getByRole("status")).first();
    await expect(refusal).toContainText("not valid for this account, has expired, or has already been used");
    await strangerCtx.close();

    // 2) the rightful invitee opens the link while signed OUT, is sent to sign in, then accepts
    const inviteeCtx = await browser.newContext();
    const inviteePage = await inviteeCtx.newPage();
    const inviteeProblems = watchForProblems(inviteePage);
    await inviteePage.goto(link);
    await expect(inviteePage).toHaveURL(/\/invitations\/accept$/);
    expect(inviteePage.url()).not.toContain(token);
    await inviteePage.getByRole("link", { name: "Sign in to accept the invitation" }).click();
    await expect(inviteePage).toHaveURL(/\/login\?next=(%2F|\/)invitations(%2F|\/)accept$/);
    await inviteePage.getByLabel("E-mail address").fill(invitee.email);
    await inviteePage.getByLabel("Password").fill(invitee.password);
    await inviteePage.getByRole("button", { name: "Sign in" }).click();
    await expect(inviteePage).toHaveURL(/\/invitations\/accept$/);
    await expect(inviteePage.getByRole("main").getByText(invitee.email)).toBeVisible();
    await inviteePage.getByRole("button", { name: "Accept invitation" }).click();
    await expect(inviteePage).toHaveURL(new RegExp(`/companies/${id}$`));

    // a Viewer sees members and financial years but not roles, audit or any admin control
    const nav = inviteePage.getByRole("navigation", { name: "Company sections" });
    await expect(nav.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Financial years" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Roles" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Audit log" })).toHaveCount(0);
    await inviteePage.goto(`/companies/${id}/audit`);
    await expect(
      inviteePage
        .getByRole("heading", { name: "Page not found" })
        .or(inviteePage.getByText(/not found/i))
        .first(),
    ).toBeVisible();

    // 3) the token is spent: using it again is the same refusal
    await inviteePage.goto(link);
    await inviteePage.getByRole("button", { name: "Accept invitation" }).click();
    await expect(inviteePage.getByRole("status")).toContainText(
      "not valid for this account, has expired, or has already been used",
    );

    // 4) the Owner changes the invitee's role; the new permissions apply at once; then suspends them
    //    (the first sign-in recorded the invitee's name, so the members list labels the controls by name: D-063)
    await ownerPage.goto(`/companies/${id}/members`);
    await expect(ownerPage.getByRole("row").filter({ hasText: invitee.email })).toContainText("Viewer");
    await ownerPage.getByLabel(`Role of ${invitee.fullName}`, { exact: true }).selectOption({ label: "Auditor" });
    await ownerPage.getByRole("button", { name: `Change role of ${invitee.fullName}` }).click();
    await expect(ownerPage.getByRole("status").first()).toHaveText("Role updated.");
    await inviteePage.goto(`/companies/${id}`);
    await expect(
      inviteePage.getByRole("navigation", { name: "Company sections" }).getByRole("link", { name: "Audit log" }),
    ).toBeVisible();
    await ownerPage.getByRole("button", { name: `Suspend ${invitee.fullName}` }).click();
    await expect(ownerPage.getByRole("status").filter({ hasText: "Member suspended." })).toBeVisible();
    await inviteePage.goto(`/companies/${id}`);
    await expect(inviteePage.getByRole("heading", { name: "Sign in" })).not.toBeVisible();
    await expect(inviteePage.getByText(/not found/i).first()).toBeVisible(); // suspended: the same 404 as a stranger

    // 5) the Owner cannot be left without an Owner, and cannot change their own membership
    await ownerPage.goto(`/companies/${id}/members`);
    await expect(ownerPage.getByText("You cannot change your own membership")).toBeVisible();

    expect(problems).toEqual([]);
    // the only console noise allowed is the browser's own line for the two DELIBERATE 404 navigations above
    expect(inviteeProblems.filter((p) => !/status of 404/.test(p))).toEqual([]);
    expect(inviteeProblems.filter((p) => /status of 404/.test(p))).toHaveLength(2);
    await ownerCtx.close();
    await inviteeCtx.close();
  });
});

test.describe("permissions and cross-tenant refusal on every new route", () => {
  test("an Accountant (bob at Sharma) sees no administration controls, and forbidden pages are the same 404 as a missing company", async ({
    page,
  }) => {
    await signInAndWait(page, "bob");
    const sharma = company("sharma").id;
    await page.goto(`/companies/${sharma}/settings`);
    const nav = page.getByRole("navigation", { name: "Company sections" });
    await expect(nav.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Audit log" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save profile" })).toHaveCount(0); // no company.update

    await page.goto(`/companies/${sharma}/members`);
    await expect(page.getByLabel("E-mail address")).toHaveCount(0); // no members.invite
    await expect(page.getByRole("columnheader", { name: "Actions" })).toHaveCount(0); // no members.manage

    await page.goto(`/companies/${sharma}/financial-years`);
    await expect(page.getByRole("button", { name: "Create financial year" })).toHaveCount(0); // no fy.manage

    await page.goto(`/companies/${sharma}/roles`);
    await expect(page.getByRole("button", { name: "Create role" })).toHaveCount(0); // no roles.manage

    // a permission the role lacks gives exactly the page a nonexistent company gives
    await page.goto(`/companies/${crypto.randomUUID()}/audit`);
    const missing = await mainText(page);
    await page.goto(`/companies/${sharma}/audit`);
    expect(await mainText(page)).toBe(missing);
  });

  test("another company's members, roles, financial years and audit log are the same 404 for everyone outside it", async ({
    page,
  }) => {
    await signInAndWait(page, "alice"); // Owner of Sharma only
    const patel = company("patel").id;
    await page.goto(`/companies/${crypto.randomUUID()}/members`);
    const missing = await mainText(page);
    for (const section of ["", "/members", "/roles", "/financial-years", "/audit"]) {
      await page.goto(`/companies/${patel}${section}`);
      expect(await mainText(page), section || "overview").toBe(missing);
    }
  });

  test("the new pages fit a 360 px screen without sideways scrolling", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await signInAndWait(page, "alice");
    const sharma = company("sharma").id;
    for (const section of ["", "/members", "/roles", "/financial-years", "/audit"]) {
      await page.goto(`/companies/${sharma}${section}`);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, section || "overview").toBeLessThanOrEqual(0);
    }
  });
});
