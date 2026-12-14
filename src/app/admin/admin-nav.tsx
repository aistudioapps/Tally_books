"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const ITEMS = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/users", label: "Accounts" },
] as const;

/** Section links of the Admin area. The current page carries `aria-current="page"` and a heavier weight. */
export function AdminNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Administration sections" className="flex flex-wrap gap-1 border-b pb-3">
      {ITEMS.map((item) => {
        const active = item.href === "/admin" ? pathname === "/admin" : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground inline-flex h-11 items-center rounded-md px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-2 aria-[current=page]:font-semibold sm:h-9"
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
