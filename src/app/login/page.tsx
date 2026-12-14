import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { PageContainer } from "@/components/ui/page-container";
import { getAuthSettings } from "@/lib/auth/auth-settings.server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getMailStatus } from "@/lib/mail";
import { safeNextPath } from "@/lib/safe-next";
import { BrandPanel } from "./brand";
import { DevDemoHint } from "./dev-demo-hint";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Sign in" };

/** What the e-mailed links (and a finished password reset) say on arrival. Fixed texts: nothing from the URL is shown. */
const NOTICES: Record<string, { variant: "success" | "error"; text: string }> = {
  confirmed: { variant: "success", text: "Your e-mail address is confirmed. You can sign in now." },
  reset: { variant: "success", text: "Your password has been changed. Sign in with the new password." },
  invalid: { variant: "error", text: "That link is not valid any more. Request a new one, or ask your administrator." },
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; dev?: string; confirmed?: string; reset?: string; link?: string }>;
}) {
  const { next, dev, confirmed, reset, link } = await searchParams;
  const destination = safeNextPath(next);
  if (await getVerifiedUser()) redirect(destination);
  // Links appear only when they can work: sign-up when the Auth server itself allows it (one switch, D-062), the reset
  // link when an e-mail relay is configured (the owner sets the same relay in the Auth dashboard; see the runbook).
  const { signupOpen } = await getAuthSettings();
  const canResetByEmail = getMailStatus().configured;
  const notice =
    confirmed === "1" ? NOTICES.confirmed : reset === "1" ? NOTICES.reset : link === "invalid" ? NOTICES.invalid : null;
  return (
    <PageContainer className="space-y-6 sm:py-12">
      {/* Large screens: brand panel and sign-in side by side in one frame. Phones and tablets: the card alone (the top bar carries the brand). */}
      <div className="mx-auto w-full max-w-md lg:grid lg:max-w-none lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:overflow-hidden lg:rounded-lg lg:border lg:bg-card">
        <BrandPanel />
        <section className="bg-card flex flex-col justify-center rounded-lg border p-6 sm:p-8 lg:rounded-none lg:border-0 lg:px-12 lg:py-14">
          <div className="mx-auto w-full max-w-sm space-y-6">
            <div className="space-y-1.5">
              <h1 className="text-xl font-semibold tracking-tight">Sign in to Khata Grid</h1>
              <p className="text-muted-foreground text-sm">
                Use the e-mail address and password of the account created for you.
              </p>
            </div>
            {notice ? (
              <Alert variant={notice.variant} role={notice.variant === "error" ? "alert" : "status"}>
                {notice.text}
              </Alert>
            ) : null}
            <LoginForm next={destination} showForgotPassword={canResetByEmail} />
            <ul className="text-muted-foreground list-disc space-y-2 border-t pt-5 pl-5 text-[13px] leading-5">
              <li>
                <strong className="text-foreground font-medium">Owners and Admins</strong> are asked for a six-digit
                code from an authenticator app after the password (two-step verification).
              </li>
              <li>
                <strong className="text-foreground font-medium">No account yet?</strong>{" "}
                {signupOpen ? (
                  <>
                    <Link href="/signup" className="text-primary font-medium underline underline-offset-2">
                      Create an account
                    </Link>
                    , then ask a company Owner to send you an invitation link.
                  </>
                ) : (
                  "Access is by invitation only: ask a company Owner to send you an invitation link."
                )}
              </li>
            </ul>
          </div>
        </section>
      </div>
      {/* Rendered only by `next dev`; compiled out of production builds (an end-to-end test checks the HTML). */}
      {process.env.NODE_ENV === "development" ? <DevDemoHint problem={dev ?? null} /> : null}
    </PageContainer>
  );
}
