"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ChangeEvent } from "react";
import type { SearchResult } from "@/lib/nyc-search";

type ListedResult = Extract<SearchResult, { kind: "matches" | "ambiguous" }>;
type Suggestion = { bin: string; address: string };

function isSuggestion(value: unknown): value is Suggestion {
  return typeof value === "object" && value !== null && "bin" in value && "address" in value &&
    typeof value.bin === "string" && typeof value.address === "string";
}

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
  const [address, setAddress] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ListedResult | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const queryRef = useRef("");
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (address.trim().length < 3) return;

    const query = address;
    const timer = window.setTimeout(async () => {
      const controller = new AbortController();
      controllerRef.current = controller;
      setStatus("Loading address suggestions…");
      try {
        const response = await fetch("/api/address-autocomplete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query }),
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await response.json() as { kind?: string; matches?: Suggestion[] };
        if (controller.signal.aborted || queryRef.current !== query) return;
        if (response.ok && data.kind === "matches" && Array.isArray(data.matches) && data.matches.every(isSuggestion)) {
          setSuggestions(data.matches.slice(0, 8));
          setStatus(data.matches.length ? "Address suggestions available." : "No address suggestions.");
        } else if (data.kind === "empty") {
          setSuggestions([]);
          setStatus("No address suggestions.");
        } else if (data.kind === "invalid") {
          setSuggestions([]);
          setStatus("No address suggestions.");
        } else {
          setSuggestions([]);
          setStatus("Address suggestions are temporarily unavailable.");
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (queryRef.current === query) {
          setSuggestions([]);
          setStatus("Address suggestions are temporarily unavailable.");
        }
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controllerRef.current?.abort();
    };
  }, [address]);

  function handleAddressChange(event: ChangeEvent<HTMLInputElement>) {
    const nextAddress = event.currentTarget.value;
    queryRef.current = nextAddress;
    controllerRef.current?.abort();
    setAddress(nextAddress);
    setSuggestions([]);
    setActiveSuggestion(-1);
    setStatus("");
    setResult(null);
  }

  function chooseSuggestion(suggestion: Suggestion) {
    controllerRef.current?.abort();
    setSuggestions([]);
    setActiveSuggestion(-1);
    router.push(`/buildings/${suggestion.bin}`);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!suggestions.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveSuggestion((current) => (current + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveSuggestion((current) => (current <= 0 ? suggestions.length - 1 : current - 1));
    } else if (event.key === "Escape") {
      setSuggestions([]);
      setActiveSuggestion(-1);
    } else if (event.key === "Enter" && activeSuggestion >= 0) {
      event.preventDefault();
      chooseSuggestion(suggestions[activeSuggestion]);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const address = new FormData(event.currentTarget).get("address");
    controllerRef.current?.abort();
    setSuggestions([]);
    setActiveSuggestion(-1);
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
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={suggestions.length > 0}
          aria-controls="address-suggestions"
          aria-activedescendant={activeSuggestion >= 0 ? `address-option-${suggestions[activeSuggestion].bin}` : undefined}
          autoComplete="off"
          required
          maxLength={200}
          readOnly={pending}
          placeholder="Enter a NYC street address"
          className="min-h-12 min-w-0 flex-1 rounded-lg px-3 text-base placeholder:text-muted sm:text-sm"
          value={address}
          onChange={handleAddressChange}
          onKeyDown={handleInputKeyDown}
        />
        <button type="submit" disabled={pending} className="flex min-h-12 cursor-pointer items-center justify-center gap-2.5 rounded-[10px] bg-pine px-4 text-sm font-bold text-white hover:bg-[#245940] disabled:cursor-wait disabled:opacity-75">
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>
          Find a building
        </button>
      </div>
      <p role="status" className="mt-2 min-h-5 text-sm text-pine">{status}</p>
      {suggestions.length > 0 && (
        <ul id="address-suggestions" role="listbox" aria-label="Address suggestions" className="mt-2 divide-y divide-line rounded-xl border border-line bg-white shadow-[0_8px_24px_#182f1818]">
          {suggestions.map((suggestion, index) => (
            <li key={suggestion.bin}>
              <button
                id={`address-option-${suggestion.bin}`}
                type="button"
                role="option"
                aria-selected={index === activeSuggestion}
                className={`block w-full cursor-pointer px-4 py-3 text-left text-sm first:rounded-t-xl last:rounded-b-xl ${index === activeSuggestion ? "bg-mint" : "hover:bg-mint"}`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActiveSuggestion(index)}
                onClick={() => chooseSuggestion(suggestion)}
              >
                <span className="block font-bold text-pine">{suggestion.address}</span>
                <span className="text-muted">BIN {suggestion.bin}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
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
