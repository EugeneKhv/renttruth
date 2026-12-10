"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ChangeEvent } from "react";
import { binId } from "@/lib/nyc-search";
import type { SearchResult } from "@/lib/nyc-search";

type ListedResult = Extract<SearchResult, { kind: "matches" | "ambiguous" }>;
type Suggestion = { bin: string; address: string };

function isSuggestion(value: unknown): value is Suggestion {
  return typeof value === "object" && value !== null && "bin" in value && "address" in value &&
    typeof value.bin === "string" && binId(value.bin) === value.bin && typeof value.address === "string";
}

function cancelAutocomplete(request: { controller: AbortController; timer: number } | null) {
  if (!request) return;
  window.clearTimeout(request.timer);
  request.controller.abort();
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
  const form = useRef<HTMLFormElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const [writingReview, setWritingReview] = useState(false);
  const [address, setAddress] = useState("");
  const [status, setStatus] = useState("");
  const [suggestionStatus, setSuggestionStatus] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ListedResult | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const autocomplete = useRef<{ controller: AbortController; timer: number } | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const navigationStarted = useRef(false);
  const popupOpen = suggestions.length > 0;

  const closeSuggestions = useCallback(() => {
    cancelAutocomplete(autocomplete.current);
    autocomplete.current = null;
    setSuggestions(current => current.length ? [] : current);
    setActiveSuggestion(-1);
    setSuggestionStatus("");
  }, []);

  useEffect(() => {
    function dismissOnOutsidePress(event: PointerEvent) {
      if (event.target instanceof Node && !form.current?.contains(event.target)) closeSuggestions();
    }
    document.addEventListener("pointerdown", dismissOnOutsidePress, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOnOutsidePress, true);
      cancelAutocomplete(autocomplete.current);
      searchRequest.current?.abort();
    };
  }, [closeSuggestions]);

  useEffect(() => {
    function updateIntent() {
      const review = window.location.hash === "#write-review";
      setWritingReview(review);
      if (review) addressInput.current?.focus({ preventScroll: true });
    }
    updateIntent();
    window.addEventListener("hashchange", updateIntent);
    return () => window.removeEventListener("hashchange", updateIntent);
  }, []);

  function buildingHref(bin: string) {
    return (writingReview ? "/account/reviews/" : "/buildings/") + bin;
  }

  function handleAddressChange(event: ChangeEvent<HTMLInputElement>) {
    if (searchRequest.current || navigationStarted.current) return;
    const query = event.currentTarget.value;
    closeSuggestions();
    setAddress(query);
    setStatus("");
    setResult(null);
    if (query.trim().length < 3) return;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSuggestionStatus("Loading address suggestions…");
      try {
        const response = await fetch("/api/address-autocomplete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query }),
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (controller.signal.aborted) return;
        if (response.status === 429) {
          setSuggestionStatus("Address suggestions are busy. You can still submit your search.");
          return;
        }
        const data = await response.json() as { kind?: string; matches?: Suggestion[] };
        if (controller.signal.aborted) return;
        if (response.ok && data.kind === "matches" && Array.isArray(data.matches) && data.matches.every(isSuggestion)) {
          const items = data.matches.slice(0, 8);
          setSuggestions(items);
          setSuggestionStatus(items.length ? `${items.length} address suggestion${items.length === 1 ? "" : "s"} available.` : "No address suggestions.");
        } else if ((response.ok && data.kind === "empty") || (response.status === 400 && data.kind === "invalid")) {
          setSuggestionStatus("No address suggestions.");
        } else {
          setSuggestionStatus("Address suggestions are temporarily unavailable.");
        }
      } catch {
        if (!controller.signal.aborted) {
          setSuggestionStatus("Address suggestions are temporarily unavailable.");
        }
      } finally {
        if (autocomplete.current?.controller === controller) autocomplete.current = null;
      }
    }, 250);
    autocomplete.current = { controller, timer };
  }

  function openBuilding(bin: string) {
    navigationStarted.current = true;
    setPending(true);
    setStatus(writingReview ? "Opening the review page…" : "Opening building page…");
    router.push(buildingHref(bin));
  }

  function chooseSuggestion(suggestion: Suggestion) {
    if (searchRequest.current || navigationStarted.current) return;
    closeSuggestions();
    openBuilding(suggestion.bin);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !popupOpen) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = event.key === "ArrowDown"
        ? (activeSuggestion + 1) % suggestions.length
        : activeSuggestion <= 0 ? suggestions.length - 1 : activeSuggestion - 1;
      setActiveSuggestion(index);
      document.getElementById(`address-option-${suggestions[index].bin}`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    } else if (event.key === "Enter" && activeSuggestion >= 0) {
      event.preventDefault();
      chooseSuggestion(suggestions[activeSuggestion]);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (searchRequest.current || navigationStarted.current) return;
    const controller = new AbortController();
    searchRequest.current = controller;
    const address = new FormData(event.currentTarget).get("address");
    closeSuggestions();
    setResult(null);
    setPending(true);
    setStatus("Searching published buildings…");

    try {
      const response = await fetch("/api/building-search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 429) {
        setStatus(messages.busy);
        return;
      }
      const data = await response.json() as SearchResult;
      if (controller.signal.aborted) return;
      if (response.ok && (data.kind === "matches" || data.kind === "ambiguous") && data.matches.every(isSuggestion)) {
        if (data.kind === "matches" && data.matches.length === 1 && !data.incomplete) {
          openBuilding(data.matches[0].bin);
          return;
        }
        setResult(data);
        const count = data.matches.length;
        setStatus(data.incomplete
          ? `${count} matching buildings shown. Some matches could not be listed. Choose a building.`
          : `${count} matching building${count === 1 ? "" : "s"}. Choose a building.`);
      } else {
        setStatus(messages[data.kind] ?? messages.unavailable);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus(error instanceof DOMException && error.name === "TimeoutError" ? messages.timeout : messages.unavailable);
      }
    } finally {
      searchRequest.current = null;
      if (!controller.signal.aborted && !navigationStarted.current) setPending(false);
    }
  }

  return (
    <form id="write-review" ref={form} role="search" aria-label="Find a New York City building" onSubmit={handleSubmit}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) closeSuggestions();
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape" && (popupOpen || autocomplete.current)) {
          event.preventDefault();
          closeSuggestions();
        } else if (event.key === "Tab") closeSuggestions();
      }}
      className="mt-4 max-w-xl scroll-mt-4">
      {writingReview && <p id="review-search-hint" className="mb-2 text-sm text-pine">Find your building to write a review.</p>}
      <label htmlFor="building-address" className="mb-2 block text-sm font-bold">Building address</label>
      <div className="flex flex-col gap-2 rounded-[15px] border border-control bg-white p-1.5 shadow-[0_5px_14px_#182f1810] sm:flex-row">
        <input
          id="building-address"
          ref={addressInput}
          aria-describedby={writingReview ? "review-search-hint" : undefined}
          name="address"
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={popupOpen}
          aria-controls={popupOpen ? "address-suggestions" : undefined}
          aria-activedescendant={popupOpen && activeSuggestion >= 0 ? `address-option-${suggestions[activeSuggestion].bin}` : undefined}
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
      <p role="status" className="mt-2 min-h-5 text-sm text-pine">{status || suggestionStatus}</p>
      {popupOpen && (
        <ul id="address-suggestions" role="listbox" aria-label="Address suggestions" className="mt-2 max-h-52 divide-y divide-line overflow-y-auto rounded-xl border border-line bg-white shadow-[0_8px_24px_#182f1818]">
          {suggestions.map((suggestion, index) => (
            <li key={suggestion.bin} role="presentation">
              <button
                id={`address-option-${suggestion.bin}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === activeSuggestion}
                className={`block w-full cursor-pointer px-4 py-3 text-left text-sm first:rounded-t-xl last:rounded-b-xl ${index === activeSuggestion ? "bg-mint" : "hover:bg-mint"}`}
                onPointerDown={(event) => event.preventDefault()}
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
              <Link prefetch={false} href={buildingHref(match.bin)} className="block px-4 py-3 text-sm hover:bg-mint first:rounded-xl">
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
