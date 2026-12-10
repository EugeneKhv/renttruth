import type { Metadata } from "next";
import AccountNavigation, { SiteFooter } from "./account-navigation";
import "./globals.css";

export const metadata: Metadata = {
  title: "RentTruth | Know the building before you sign the lease",
  description: "Independent renter information for New York City apartment buildings, informed by verified residents and official city records.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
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
