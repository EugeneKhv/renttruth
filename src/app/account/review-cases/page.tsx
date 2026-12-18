import { notFound } from "next/navigation";
import { requireStaffSession } from "@/lib/server/staff-session";
import AccountPage from "../../account-page";
import CaseworkQueue from "./casework-queue";

export const metadata = { title: "Review cases | RentInside" };

export const dynamic = "force-dynamic";

export default async function ReviewCases({ searchParams }: PageProps<"/account/review-cases">) {
  const session = await requireStaffSession();
  const queues = [
    ...(session.policy.permissions.includes("moderation.queue") ? ["reports", "appeals", "responses"] : []),
    ...(session.policy.permissions.includes("accounts.manage") ? ["authority"] : []),
  ];
  if (!queues.length) notFound();
  const query = await searchParams;
  const queue = queues.find(name => name === query.queue) ?? queues[0];
  return <AccountPage title="Review cases">
    <CaseworkQueue sessionId={session.session.id} queue={queue} pageInput={query.page}
      queueHref={"/account/review-cases?queue=" + queue + "&page="} queues={queues} />
  </AccountPage>;
}
