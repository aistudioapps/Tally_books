import type { Metadata } from "next";
import { Icon } from "@/components/icons";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { getVerifiedUser, redirectIfPasswordChangeRequired } from "@/lib/auth/session.next.server";
import { AcceptInvitation } from "./accept-invitation";

export const metadata: Metadata = { title: "Accept invitation" };

/**
 * Public on purpose: a visitor who is not signed in must be able to open the link, stash the token and be sent to
 * sign in. Nothing about the invitation (company, role, inviter) is revealed here; that is only known once the token
 * is redeemed by the right account.
 */
export default async function AcceptInvitationPage() {
  const user = await getVerifiedUser();
  redirectIfPasswordChangeRequired(user); // a temporary password must be replaced first (D-062)
  return (
    <PageContainer narrow className="max-w-md sm:py-12">
      <Card className="rounded-lg">
        <CardHeader className="flex flex-col items-center gap-3 text-center">
          <span
            aria-hidden="true"
            className="bg-accent text-accent-foreground grid size-11 place-items-center rounded-lg"
          >
            <Icon name="mail" className="size-5" />
          </span>
          <h1 className="text-xl font-semibold tracking-tight">Accept an invitation</h1>
          <CardDescription className="max-w-sm">
            Join a company on Khata Grid with the account the invitation was sent to.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <AcceptInvitation signedInAs={user?.email ?? null} />
        </CardContent>
      </Card>
    </PageContainer>
  );
}
