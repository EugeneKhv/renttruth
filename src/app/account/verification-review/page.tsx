import { requireStaffSession } from "@/lib/server/staff-session";
import { residencyUploadsAllowed } from "@/lib/server/residency";
import AccountPage from "../../account-page";
import VerificationPanel from "../verification-panel";

export const metadata = { title: "Assigned residency checks | RentInside" };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function VerificationReview() {
  await requireStaffSession("residency.verify");
  return <AccountPage title="Assigned verifications">
    <VerificationPanel staff uploadsEnabled={residencyUploadsAllowed()} />
  </AccountPage>;
}
