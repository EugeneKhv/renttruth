"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { SearchResult } from "@/lib/nyc-search";

type ListedResult = Extract<SearchResult, { kind: "matches" | "ambiguous" }>;

const messages: Record<string, string> = {
  invalid: "Enter a NYC street address with a building number.",
  busy: "Search is busy. Please try again in a moment.",
  empty: "No published building matches this address. Check the street number or add a borough or ZIP code.",
  unverified: "No published building matches this address. Try a more specific address.",
  timeout: "The building catalog took too long to respond. Please try again.",
  unavailable: "The building catalog is temporarily unavailable. Please try again later.",
};

export default function AddressSearch() {
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ListedResult | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const address = new FormData(event.currentTarget).get("address");
    setResult(null);
    setPending(true);
    setStatus("Searching published buildings…");

    try {
      const response = await fetch("/api/building-search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json() as SearchResult;
      if (response.ok && (data.kind === "matches" || data.kind === "ambiguous")) {
        if (data.kind === "matches" && data.matches.length === 1 && !data.incomplete) {
          router.push(`/buildings/${data.matches[0].bin}`);
          setStatus("Opening building page…");
          return;
        }
        setResult(data);
        setStatus(data.incomplete
          ? "Some matching buildings could not be listed. Choose from these results."
          : data.kind === "ambiguous"
            ? "Several published buildings match. Choose one."
            : "Choose a building.");
      } else {
        setStatus(messages[data.kind] ?? messages.unavailable);
      }
    } catch (error) {
      setStatus(error instanceof DOMException && error.name === "TimeoutError" ? messages.timeout : messages.unavailable);
    } finally {
      setPending(false);
    }
  }

  return (
    <form role="search" aria-label="Find a New York City building" onSubmit={handleSubmit} className="mt-4 max-w-xl">
      <label htmlFor="building-address" className="mb-2 block text-sm font-bold">Building address</label>
      <div className="flex flex-col gap-2 rounded-[15px] border border-[#ccd5cb] bg-white p-1.5 shadow-[0_5px_14px_#182f1810] sm:flex-row">
        <input
          id="building-address"
          name="address"
          type="search"
          autoComplete="off"
          required
          maxLength={200}
          readOnly={pending}
          placeholder="Enter a NYC street address"
          className="min-h-12 min-w-0 flex-1 rounded-lg px-3 text-base placeholder:text-muted sm:text-sm"
          onChange={() => { setStatus(""); setResult(null); }}
        />
        <button type="submit" disabled={pending} className="flex min-h-12 cursor-pointer items-center justify-center gap-2.5 rounded-[10px] bg-pine px-4 text-sm font-bold text-white hover:bg-[#245940] disabled:cursor-wait disabled:opacity-75">
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>
          Find a building
        </button>
      </div>
      <p role="status" className="mt-2 min-h-5 text-sm text-pine">{status}</p>
      {result && (
        <ul aria-label="Matching buildings" className="mt-2 divide-y divide-line rounded-xl border border-line bg-white">
          {result.matches.map((match) => (
            <li key={match.bin}>
              <Link prefetch={false} href={`/buildings/${match.bin}`} className="block px-4 py-3 text-sm hover:bg-mint first:rounded-xl">
                <span className="block font-bold text-pine">{match.address}</span>
                <span className="text-muted">BIN {match.bin} · {match.housing === "registered" ? "HPD registration on record" : "Residential use unknown"}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
