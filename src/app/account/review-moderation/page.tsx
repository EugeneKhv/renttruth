import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { readAccountSession } from "@/lib/server/auth-account";
import { loadModerationQueue } from "@/lib/server/review-editor";
import AccountPage from "../../account-page";
import ModerationCard from "./moderation-card";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const filters = [["pending", "Pending"], ["published", "Published"], ["decided", "Decided"]];
const href = (filter: string, page: number) => "/account/review-moderation?filter=" + filter + "&page=" + page;

export default async function ReviewModeration({ searchParams }: PageProps<"/account/review-moderation">) {
  const session = await readAccountSession(await headers()).catch(() => null);
  if (!session || session.policy.method !== "totp" || !session.policy.permissions.includes("moderation.queue")) notFound();
  const query = await searchParams;
  const filter = filters.find(([key]) => key === query.filter)?.[0] ?? "pending";
  const page = typeof query.page === "string" && /^[1-9][0-9]{0,3}$/.test(query.page) ? Math.min(Number(query.page), 1000) : 1;
  const items = await loadModerationQueue(session.session.id, filter, page).catch(() => null);

  return <AccountPage title="Review moderation">
    <nav aria-label="Moderation filters" className="mt-5 flex flex-wrap gap-3 text-sm font-semibold">
      {filters.map(([key, label]) => <Link key={key} href={href(key, 1)} prefetch={false}
        aria-current={key === filter ? "page" : undefined} className="rounded-xl border border-line px-3 py-2 text-pine">
        {label}
      </Link>)}
    </nav>
    <div className="mt-5 space-y-4">
      {items === null ? <p>The moderation queue is temporarily unavailable.</p>
        : items.length ? items.slice(0, 20).map(item => <ModerationCard key={item.revision_id + ":" + item.status} item={item} />)
          : <p>No reviews on this page.</p>}
    </div>
    {items && (page > 1 || items.length > 20) && <nav aria-label="Moderation pages" className="mt-5 flex flex-wrap items-center gap-3 text-sm">
      {page > 1 && <Link href={href(filter, page - 1)} prefetch={false} className="text-pine underline">Previous page</Link>}
      <span>Page {page}</span>
      {items.length > 20 && page < 1000 && <Link href={href(filter, page + 1)} prefetch={false} className="text-pine underline">Next page</Link>}
    </nav>}
  </AccountPage>;
}
