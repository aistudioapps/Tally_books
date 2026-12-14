import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { signOutAction } from "@/app/logout/actions";
import { CommandPalette, CommandPaletteProvider, CommandPaletteTrigger } from "@/components/command-palette";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { isPlatformAdmin } from "@/lib/platform-admin.server";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Khata Grid", template: "%s | Khata Grid" },
  description: "Multi-company accounting and inventory (Tally-style, India-first).",
  // Pre-production accounting application: keep it out of search indexes until launch.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

/** Brand mark: a small ledger-grid glyph (inline SVG, decorative) next to the product name. */
function Brand() {
  return (
    <Link
      href="/"
      className="focus-visible:ring-ring -ml-1 flex shrink-0 items-center gap-2 rounded-md px-1 py-1 outline-none focus-visible:ring-2"
    >
      <span aria-hidden="true" className="bg-primary text-primary-foreground grid size-7 place-items-center rounded-md">
        <svg
          viewBox="0 0 24 24"
          className="size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <rect x="4" y="4" width="16" height="16" rx="3" />
          <path d="M4 10h16M10 10v10" />
        </svg>
      </span>
      <span className="text-[15px] font-semibold tracking-tight">Khata Grid</span>
    </Link>
  );
}

/** Up to two initials from an e-mail address ("priya.shah@…" gives "PS", "alice@…" gives "AL"). */
function initialsOf(email: string | null | undefined): string {
  const local = (email ?? "").split("@")[0] ?? "";
  const parts = local.split(/[._\-+]+/).filter(Boolean);
  const letters = parts.length >= 2 ? [parts[0]![0], parts[1]![0]] : [...(parts[0] ?? "")].slice(0, 2);
  const text = letters.join("").toUpperCase();
  return text || "?";
}

/** Text link of the top bar: icon only below `lg` (the accessible name is always the `aria-label`). */
const BAR_LINK =
  "text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring inline-flex size-10 items-center justify-center gap-1.5 rounded-md text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 lg:h-8 lg:w-auto lg:px-2.5";

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // Render per request: Next.js can only stamp the per-request CSP nonce (src/proxy.ts) on dynamically
  // rendered pages, and accounting data must never be statically cached across users anyway.
  await connection();
  const user = await getVerifiedUser();
  // The Administration entry exists ONLY for platform administrators (D-062); /admin still answers 404 to everyone else.
  const showAdministration = isPlatformAdmin(user);
  return (
    <html lang="en" className="font-sans">
      <body className="flex min-h-dvh flex-col">
        <CommandPaletteProvider>
          {/* Keyboard users can jump past the header straight to the content. */}
          <a
            href="#main-content"
            className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:ring-2 focus:ring-ring"
          >
            Skip to main content
          </a>
          <header className="bg-card sticky top-0 z-40 h-12 border-b print:hidden">
            <div className="flex h-full items-center gap-2 px-3 sm:px-4">
              <Brand />
              {user ? (
                <div className="ml-auto flex min-w-0 items-center gap-0.5 sm:gap-1.5">
                  <CommandPaletteTrigger />
                  {/* Icon-only below lg (a tip names them); the text label takes over from lg, so the tip is hidden there. */}
                  <Tooltip content="Companies" contentClassName="lg:hidden">
                    <Link href="/companies" aria-label="Companies" className={`${BAR_LINK} ml-0.5 sm:ml-1`}>
                      <Icon name="building" className="size-4 lg:hidden" />
                      <span className="hidden lg:inline">Companies</span>
                    </Link>
                  </Tooltip>
                  <Tooltip content="Two-step verification" contentClassName="lg:hidden">
                    <Link href="/account/mfa" aria-label="Two-step verification" className={BAR_LINK}>
                      <Icon name="shield" className="size-4 lg:hidden" />
                      <span className="hidden lg:inline">Two-step verification</span>
                    </Link>
                  </Tooltip>
                  {/* Account links: from sm up (a 360px top bar has no room for more icons; the pages are reachable by URL). */}
                  <span className="hidden sm:contents">
                    <Tooltip content="Change password" contentClassName="lg:hidden">
                      <Link href="/account/password" aria-label="Change password" className={BAR_LINK}>
                        <Icon name="lock" className="size-4 lg:hidden" />
                        <span className="hidden lg:inline">Change password</span>
                      </Link>
                    </Tooltip>
                    {showAdministration ? (
                      <Tooltip content="Administration" contentClassName="lg:hidden">
                        <Link href="/admin" aria-label="Administration" className={BAR_LINK}>
                          <Icon name="settings" className="size-4 lg:hidden" />
                          <span className="hidden lg:inline">Administration</span>
                        </Link>
                      </Tooltip>
                    ) : null}
                  </span>
                  <span aria-hidden="true" className="bg-border mx-1 hidden h-5 w-px sm:block" />
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="bg-accent text-accent-foreground hidden size-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold sm:grid"
                    >
                      {initialsOf(user.email)}
                    </span>
                    <span
                      className="text-muted-foreground sr-only min-w-0 text-[13px] md:not-sr-only md:inline-block md:max-w-44 md:truncate lg:max-w-60"
                      data-testid="signed-in-as"
                    >
                      {user.email ?? "Signed in"}
                    </span>
                  </span>
                  <form action={signOutAction}>
                    <Tooltip content="Sign out" contentClassName="lg:hidden">
                      <Button
                        type="submit"
                        variant="outline"
                        aria-label="Sign out"
                        className="size-10 px-0 sm:ml-1 lg:h-8 lg:w-auto lg:px-3 lg:text-[13px]"
                      >
                        <Icon name="log-out" className="size-4" />
                        <span className="hidden lg:inline">Sign out</span>
                      </Button>
                    </Tooltip>
                  </form>
                </div>
              ) : null}
            </div>
          </header>
          <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col outline-none">
            {children}
          </main>
          <footer className="text-muted-foreground bg-card border-t print:hidden">
            <p className="px-4 py-3 text-xs sm:px-6">
              Pre-production software. Not yet approved for production use; accounting defaults are provisional until
              your Chartered Accountant confirms them.
            </p>
          </footer>
          {user ? <CommandPalette /> : null}
        </CommandPaletteProvider>
      </body>
    </html>
  );
}
