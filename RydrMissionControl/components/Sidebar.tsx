"use client";
import {useWorkspaceRouter as useRouter} from "@/components/WorkspaceContext";

import {WorkspaceLink as Link} from "@/components/WorkspaceContext";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Users,
  Car,
  ShieldCheck,
  Gift,
  Bell,
  GraduationCap,
  Flag,
  ChartNoAxesCombined,
  CreditCard,
  Wallet,
  Inbox,
  Archive,
  Clock,
  FlaskConical,
  Search,
  Settings,
  LogOut,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {WorkspaceSwitcher, useWorkspace} from "./WorkspaceContext";
import { canAccessMissionControlPath, type MissionControlRole } from "@/lib/missionControlAccess";

const CAMPUS_GROWTH_ITEMS = [
  { href: "/campus-growth/agent", label: "Marketing Agent" },
  { href: "/campus-growth/social/workflows", label: "Social Workspace" },
  { href: "/campus-growth/social", label: "Social Connections" },
  { href: "/campus-growth/discovery", label: "AI Discovery" },
  { href: "/campus-growth/outreach", label: "Outreach Inbox" },
  { href: "/campus-growth/organizations", label: "Organizations" },
  { href: "/campus-growth/events", label: "Events" },
  { href: "/campus-growth/ambassadors", label: "Ambassadors" },
  { href: "/campus-growth/campuses", label: "Campuses" },
];

const NAV_ICONS = [
  LayoutDashboard,
  ShieldCheck,
  Users,
  Users,
  Gift,
  Bell,
  ChartNoAxesCombined,
  GraduationCap,
  Flag,
  ChartNoAxesCombined,
  CreditCard,
  Wallet,
  Inbox,
  Archive,
  Car,
  Clock,
  FlaskConical,
  Search,
  Settings,
];
const NAV_ITEMS = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/drivers", label: "Driver Verification" },
  { href: "/drivers/all", label: "Drivers" },
  { href: "/riders", label: "Riders" },
  { href: "/promotions", label: "Promotions" },
  { href: "/notifications", label: "Notifications" },
  { href: "/conversions", label: "Conversions" },
  { href: "/campus-growth", label: "Campus Growth" },
  { href: "/rides", label: "Rides" },
  { href: "/disputes", label: "Disputes" },
  { href: "/reports", label: "Safety Flags" },
  { href: "/analytics", label: "Analytics" },
  { href: "/payment-failures", label: "Payment Failures" },
  { href: "/payouts", label: "Driver Payouts" },
  { href: "/support", label: "Support Inbox" },
  { href: "/account-deletions", label: "Account Deletions" },
  { href: "/vehicle-library", label: "Vehicle Library" },
  { href: "/waitlist", label: "Waitlist" },
  { href: "/beta-testers", label: "Beta Testers" },
  { href: "/search", label: "Search" },
  { href: "/settings", label: "Settings" },
];

export default function Sidebar({
  email,
  role,
}: {
  email: string | null;
  role: MissionControlRole;
}) {
  const workspace = useWorkspace();
  const pathname = usePathname().replace(/^\/workspaces\/(test|live-beta)/, "");
  const router = useRouter();
  const drawer = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const navItems = NAV_ITEMS.filter((item) => canAccessMissionControlPath(role, item.href));

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileOpen) return;
    const focusables = () =>
      Array.from(
        drawer.current?.querySelectorAll<HTMLElement>(
          "a[href],button:not([disabled])",
        ) ?? [],
      );
    focusables()[0]?.focus();
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileOpen(false);
      if (event.key === "Tab") {
        const items = focusables();
        const first = items[0],
          last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      opener.current?.focus();
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [mobileOpen]);

  async function handleSignOut() {
    await fetch("/api/session", { method: "DELETE" });
    const [{ signOut }, { clientAuth }] = await Promise.all([
      import("firebase/auth"),
      import("@/lib/firebaseClient"),
    ]);
    await signOut(clientAuth).catch(() => {});
    router.push("/login");
    router.refresh();
  }

  const navigation = (
    <>
      <div className="flex items-center gap-2 px-5 py-5">
        <div className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-br from-rydr-red to-rydr-burgundy text-xs font-bold text-white">
          R
        </div>
        <div>
          <p className="text-sm font-semibold leading-none text-ink">
            Mission Control
          </p>
          <p className="text-[11px] leading-none text-muted">Rydr Internal</p>
        </div>
      </div>

      <WorkspaceSwitcher/>
      <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
        {navItems.map((item) => {
          const active =
            pathname === item.href ||
            (item.href === "/drivers"
              ? pathname?.startsWith("/drivers/") &&
                !pathname?.startsWith("/drivers/all")
              : item.href !== "/dashboard" &&
                pathname?.startsWith(item.href + "/"));
          const Icon = item.href === "/rides" ? Car : item.href === "/disputes" ? Flag : NAV_ICONS[Math.max(0, NAV_ITEMS.filter(i=>!["/rides","/disputes"].includes(i.href)).indexOf(item))];
          return (
            <div key={item.href}>
              <Link
                href={["/notifications","/conversions"].includes(item.href) ? `/workspaces/live-beta${item.href}` : item.href}
                onClick={["/notifications","/conversions"].includes(item.href) && workspace !== "live-beta" ? event => { event.preventDefault(); window.location.assign(`/workspaces/live-beta${item.href}`); } : undefined}
                aria-current={active ? "page" : undefined}
                className={`mc-nav-link flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition ${
                  active
                    ? "mc-nav-active text-rydr-burgundy"
                    : "text-muted hover:bg-grouped hover:text-ink"
                }`}
              >
                <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
                {item.label}
              </Link>
              {item.href === "/campus-growth" && active && (
                <div className="mt-1 space-y-0.5 border-l border-line pl-3">
                  {CAMPUS_GROWTH_ITEMS.map((child) => {
                    const childActive = pathname === child.href;
                    return (
                      <Link
                        key={child.href}
                        href={child.href}
                        className={`block rounded-md px-3 py-1.5 text-xs font-medium transition ${
                          childActive
                            ? "bg-red-50 text-rydr-red"
                            : "text-muted hover:bg-grouped hover:text-ink"
                        }`}
                      >
                        {child.label}
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      <div className="border-t border-line px-3 py-3">
        <p className="truncate px-2 text-[11px] text-muted">{email}</p>
        <p className="px-2 pt-0.5 text-[10px] font-medium uppercase text-muted">
          {role}
        </p>
        <button
          onClick={handleSignOut}
          className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-xs font-medium text-muted hover:bg-grouped hover:text-ink"
        >
          Sign out
        </button>
      </div>
    </>
  );

  return (
    <>
      <aside className="mc-sidebar sticky top-0 hidden h-screen w-64 flex-shrink-0 flex-col border-r border-line bg-white md:flex">
        {navigation}
      </aside>

      <header className="fixed inset-x-0 top-0 z-40 flex h-16 items-center justify-between border-b border-line bg-white/95 px-4 backdrop-blur md:hidden">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-rydr-red to-rydr-burgundy text-xs font-bold text-white">
            R
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold leading-tight text-ink">
              Mission Control
            </p>
            <p className="truncate text-[11px] leading-tight text-muted">
              Rydr Internal
            </p>
          </div>
        </div>
        <button
          type="button"
          ref={opener}
          onClick={() => setMobileOpen(true)}
          className="flex h-11 w-11 flex-shrink-0 flex-col items-center justify-center gap-1.5 rounded-md border border-line bg-white"
          aria-label="Open navigation menu"
          aria-expanded={mobileOpen}
          aria-controls="mobile-navigation"
        >
          <span className="h-0.5 w-5 rounded-full bg-ink" />
          <span className="h-0.5 w-5 rounded-full bg-ink" />
          <span className="h-0.5 w-5 rounded-full bg-ink" />
        </button>
      </header>

      <button
        type="button"
        aria-label="Close navigation menu"
        aria-hidden={!mobileOpen}
        tabIndex={-1}
        onClick={() => setMobileOpen(false)}
        className={`fixed inset-0 z-40 bg-black/35 transition-opacity md:hidden ${
          mobileOpen
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0"
        }`}
      />
      <aside
        ref={drawer}
        role="dialog"
        aria-modal={mobileOpen || undefined}
        aria-label="Navigation"
        id="mobile-navigation"
        className={`fixed inset-y-0 left-0 z-50 flex w-[min(20rem,88vw)] flex-col border-r border-line bg-white shadow-lg transition-transform duration-200 md:hidden ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
        inert={!mobileOpen}
        aria-hidden={!mobileOpen}
      >
        <div className="absolute right-3 top-3 z-10">
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="relative flex h-10 w-10 items-center justify-center rounded-md border border-line bg-white"
            aria-label="Close navigation menu"
          >
            <span className="absolute h-0.5 w-5 rotate-45 rounded-full bg-ink" />
            <span className="absolute h-0.5 w-5 -rotate-45 rounded-full bg-ink" />
          </button>
        </div>
        {navigation}
      </aside>
    </>
  );
}
