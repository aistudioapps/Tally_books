import type { ReactNode } from "react";
import { requirePlatformAdmin } from "@/lib/platform-admin.server";
import { AdminNav } from "./admin-nav";

/**
 * The platform Admin area (D-062): no company context. The guard here only avoids drawing the chrome for a person who is
 * not an administrator; a layout does not control whether its pages render, so EVERY page and Server Action calls
 * `requirePlatformAdmin()` itself. Everyone who is not a signed-in, e-mail-confirmed, two-step-verified administrator
 * gets the same 404 as a page that does not exist.
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  await requirePlatformAdmin();
  return (
    <div className="mx-auto w-full max-w-5xl px-4 pt-6 sm:px-6 sm:pt-8">
      <AdminNav />
      {children}
    </div>
  );
}
