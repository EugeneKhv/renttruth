import { requireStaffSession } from "@/lib/server/staff-session";
import AccountPage from "../../account-page";
import ModerationQueue from "./moderation-queue";

export const metadata = { title: "Review moderation | RentInside" };

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ReviewModeration({ searchParams }: PageProps<"/account/review-moderation">) {
  const session = await requireStaffSession("moderation.queue");
  return <AccountPage title="Review moderation">
    <ModerationQueue sessionId={session.session.id} query={await searchParams} path="/account/review-moderation" />
  </AccountPage>;
}
