"use client";

import { useState, type FormEvent } from "react";

export default function AddressSearch() {
  const [status, setStatus] = useState("");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = new FormData(event.currentTarget).get("address");

    setStatus(
      typeof address === "string" && address.trim()
        ? "Building lookup is not available yet."
        : "Enter a New York City street address.",
    );
  }

  return (
    <form role="search" aria-label="Find a New York City building" onSubmit={handleSubmit} className="mt-4 max-w-xl">
      <label htmlFor="building-address" className="mb-2 block text-sm font-bold">Building address</label>
      <div className="flex flex-col gap-2 rounded-[15px] border border-[#ccd5cb] bg-white p-1.5 shadow-[0_5px_14px_#182f1810] sm:flex-row">
        <input
          id="building-address"
          name="address"
          type="search"
          autoComplete="address-line1"
          required
          maxLength={200}
          placeholder="Enter a NYC street address"
          className="min-h-12 min-w-0 flex-1 rounded-lg px-3 text-base placeholder:text-muted sm:text-sm"
          onChange={() => { if (status) setStatus(""); }}
        />
        <button type="submit" className="flex min-h-12 cursor-pointer items-center justify-center gap-2.5 rounded-[10px] bg-pine px-4 text-sm font-bold text-white hover:bg-[#245940]">
          <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>
          Find a building
        </button>
      </div>
      <p role="status" className="mt-2 min-h-5 text-sm text-pine">{status}</p>
    </form>
  );
}
