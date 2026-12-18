import type { Metadata } from "next";
import { connection } from "next/server";
import AccountNavigation, { SiteFooter } from "./account-navigation";
import "./globals.css";

export const metadata: Metadata = {
  title: "RentInside | Know the building before you sign the lease",
  description: "Independent renter information for New York City apartment buildings, informed by verified residents and official city records.",
  applicationName: "RentInside",
  openGraph: {
    type: "website",
    siteName: "RentInside",
    locale: "en_US",
    title: "RentInside | Know the building before you sign the lease",
    description: "Independent renter information for New York City apartment buildings, informed by verified residents and official city records.",
  },
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Every page is rendered per request so that Next can put the nonce of the CSP (src/proxy.ts) on its scripts.
  await connection();
  return (
    <html lang="en-US" className="antialiased">
      <body id="page-top">
        <a href="#main-content" className="skip-link">Skip to main content</a>
        <AccountNavigation />
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
