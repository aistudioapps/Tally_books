import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { isAdminApiConfigured } from "@/lib/auth/admin-api.server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { safeNextPath } from "@/lib/safe-next";
import { PasswordForm } from "./password-form";

export const metadata: Metadata = { title: "Change password" };

/**
 * Change your own password (D-062). Reachable by every signed-in user; an account that carries the administrator's
 * "must change password" flag can reach NOTHING else until this is done (the database boundary refuses it).
 */
export default async function PasswordPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { next } = await searchParams;
  const destination = safeNextPath(next);
  const forced = user.mustChangePassword;
  // A flagged account is released with the administrator key; without it the change cannot complete (do not loop).
  const cannotRelease = forced && !isAdminApiConfigured();

  return (
    <PageContainer narrow className="max-w-lg sm:py-12">
      <Card className="rounded-lg">
        <CardHeader className="flex flex-col items-center gap-3 text-center">
          <span
            aria-hidden="true"
            className="bg-accent text-accent-foreground grid size-11 place-items-center rounded-lg"
          >
            <Icon name="lock" className="size-5" />
          </span>
          <h1 className="text-xl font-semibold tracking-tight">
            {forced ? "Choose your own password" : "Change password"}
          </h1>
          <CardDescription className="max-w-sm">
            {forced
              ? "You signed in with a temporary password from your administrator. It works once: choose a password only you know to continue."
              : "Choose a new password. Your other signed-in devices will be signed out."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {cannotRelease ? (
            <Alert variant="warning" role="alert">
              Your password cannot be changed from here yet. Contact your administrator: they need to finish setting up
              this server. Until then your account stays locked.
            </Alert>
          ) : (
            <PasswordForm next={destination} forced={forced} />
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}
