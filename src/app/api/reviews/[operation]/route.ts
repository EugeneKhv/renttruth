import { reviewRequest } from "@/lib/server/review-editor";

export const runtime = "nodejs";

export async function POST(request: Request, context: RouteContext<"/api/reviews/[operation]">) {
  return reviewRequest(request, (await context.params).operation);
}
