import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { getMfaPageState, redirectIfPasswordChangeRequired } from "@/lib/auth/session.next.server";
import { safeNextPath } from "@/lib/safe-next";
import { MfaPanel } from "./mfa-panel";

export const metadata: Metadata = { title: "Two-step verification" };

export default async function MfaPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const state = await getMfaPageState();
  if (!state) redirect("/login");
  redirectIfPasswordChangeRequired(state.user); // a temporary password must be replaced first (D-062)
  const { next } = await searchParams;
  const destination = safeNextPath(next);
  const done = state.user.aal === "aal2";
  return (
    <PageContainer narrow className="max-w-lg sm:py-12">
      <Card className="rounded-lg">
        <CardHeader className="flex flex-col items-center gap-3 text-center">
          <span
            aria-hidden="true"
            className="bg-accent text-accent-foreground grid size-11 place-items-center rounded-lg"
          >
            <Icon name="shield" className="size-5" />
          </span>
          <h1 className="text-xl font-semibold tracking-tight">Two-step verification</h1>
          <CardDescription className="max-w-sm">
            A second check on top of your password, so that nobody else can open your companies even if they learn it.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {done ? (
            <div className="space-y-4">
              <Alert variant="success" role="status">
                This session is two-step verified.
              </Alert>
              <Link
                href={destination}
                className={buttonVariants({ variant: "outline", className: "h-11 w-full sm:h-9" })}
              >
                Continue
              </Link>
            </div>
          ) : (
            <MfaPanel verifiedFactorId={state.verifiedFactorId} next={destination} />
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}
