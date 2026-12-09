import { residencyRequest } from "@/lib/server/residency";

export const runtime = "nodejs";
export async function POST(request: Request, context: RouteContext<"/api/residency/[operation]">) {
  return residencyRequest(request, (await context.params).operation);
}
