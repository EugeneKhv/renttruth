import type { Metadata } from "next";
import AccountNavigation from "./account-navigation";
import "./globals.css";

export const metadata: Metadata = {
  title: "RentTruth | Know the building before you sign the lease",
  description: "Independent renter information for New York City apartment buildings, informed by verified residents and official city records.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="antialiased">
      <body>
        <AccountNavigation />
        {children}
      </body>
    </html>
  );
}
