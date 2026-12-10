import { handleBlockRequest } from "@/lib/server/city-data/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ bin: string; block: string }> };

async function handle(request: Request, context: Context) {
  return handleBlockRequest(request, await context.params);
}

export { handle as GET, handle as POST };
