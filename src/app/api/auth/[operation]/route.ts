import { handleAuthRequest } from "@/lib/server/auth-http";

export const runtime = "nodejs";

export async function POST(request: Request, context: RouteContext<"/api/auth/[operation]">) {
  return handleAuthRequest(request, (await context.params).operation);
}
