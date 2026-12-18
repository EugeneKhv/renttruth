import type { Metadata } from "next";
import type { ReactNode } from "react";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = { title: "Administration | RentInside", referrer: "no-referrer" };

export default function AdminLayout({ children }: { children: ReactNode }) {
  return children;
}
