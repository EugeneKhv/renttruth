import { autocompleteBuildingAddresses } from "@/lib/server/building-catalog-address-autocomplete";
import { clientKeyOrNull } from "@/lib/server/client-address";
import { createClientGate } from "@/lib/server/client-gate";
import type { AddressAutocompleteResult } from "@/lib/server/catalog-address-autocomplete-core";

// Eight shared slots; one network may hold three of them and type 300 times a minute (fast typing, shared networks).
const gate = createClientGate({ slots: 8, perClientSlots: 3, perMinute: 300 });
const MAX_BODY_BYTES = 512;
const MAX_BODY_READ_MS = 3_000;

export const runtime = "nodejs";

type JsonBodyResult =
  | { kind: "body"; value: unknown }
  | { kind: "invalid" | "timeout" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cancelBodyReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  void reader.cancel().catch((error: unknown) => {
    console.error("Unable to cancel address autocomplete request body", error);
  });
}

async function readJsonBody(request: Request): Promise<JsonBodyResult> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return { kind: "invalid" };
  }
  const contentLength = request.headers.get("content-length");
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_BODY_BYTES)) {
    return { kind: "invalid" };
  }
  if (!request.body) return { kind: "invalid" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const deadline = Date.now() + MAX_BODY_READ_MS;
  try {
    while (true) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new DOMException("Request body read timed out", "TimeoutError")),
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") {
          cancelBodyReader(reader);
          return { kind: "timeout" };
        }
        throw error;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      const { done, value } = chunk;
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        cancelBodyReader(reader);
        return { kind: "invalid" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { kind: "body", value: JSON.parse(new TextDecoder().decode(body)) };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "invalid" };
    throw error;
  }
}

export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const entry = gate.enter(clientKeyOrNull(request, "autocomplete:"));
  if (!entry.ok) {
    return Response.json({ kind: entry.reason === "busy" ? "busy" : "limited" }, {
      status: 429, headers: { ...headers, "Retry-After": String(entry.retryAfter) },
    });
  }
  try {
    const parsedBody = await readJsonBody(request);
    if (parsedBody.kind === "timeout") {
      return Response.json({ kind: "timeout" }, { status: 408, headers: { ...headers, "Retry-After": "1" } });
    }
    if (parsedBody.kind !== "body") {
      return Response.json({ kind: "invalid", matches: [] }, { status: 400, headers });
    }

    const body = parsedBody.value;
    if (!isRecord(body) || Object.keys(body).some((key) => key !== "query") || typeof body.query !== "string") {
      return Response.json({ kind: "invalid", matches: [] }, { status: 400, headers });
    }

    const result: AddressAutocompleteResult = await autocompleteBuildingAddresses(body);
    const status = result.kind === "invalid" ? 400 : result.kind === "unavailable" ? 503 : 200;
    return Response.json(result, { status, headers });
  } finally {
    entry.release();
  }
}
