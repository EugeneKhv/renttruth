"use client";

import dynamic from "next/dynamic";
import { useCallback, useMemo, useState } from "react";
import type { MapConfig } from "@/lib/map-config";
import { mapCategories, mapPlaces, type MapPoint } from "@/lib/map-places";
import type { BlockEnvelope } from "@/lib/server/city-data/contract";

// Loaded only when the map is first shown: the library, its stylesheet and the map code are not part of the page until then.
const MapCanvas = dynamic(() => import("./map-canvas"), { ssr: false, loading: () => <p role="status" className="mt-3 text-sm text-muted">Loading the map…</p> });

export function NeighborhoodMap({ config, building, loaded, crimeArea }: {
  config: MapConfig; building: MapPoint; loaded: Record<string, BlockEnvelope>; crimeArea: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const places = useMemo(() => mapPlaces(loaded), [loaded]);
  const visible = useMemo(() => places.filter(place => !hidden[place.category]), [places, hidden]);
  const fail = useCallback((message: string) => setError(message), []);
  if (config.mode === "off") return null;
  const present = mapCategories.filter(category => places.some(place => place.category === category.id));
  return <section aria-labelledby="neighborhood-map" className="mt-8 ui-card p-5 sm:p-7">
    <h2 id="neighborhood-map" className="display scroll-mt-4 text-2xl">Map</h2>
    <p className="mt-2 text-sm text-muted">
      The map only draws places that are already listed in the sections above; it asks no source for more. Everything it shows is also listed above as text.
      {config.mode === "local" && " This is a test map with a plain background: it has no streets."}
    </p>
    {!open
      ? <button type="button" className="mt-3 ui-secondary" onClick={() => setOpen(true)}>Show map</button>
      : <>
        <button type="button" className="mt-3 ui-secondary" onClick={() => { setOpen(false); setError(null); }}>Hide map</button>
        {error && <p role="alert" className="mt-2 ui-notice">{error}</p>}
        <MapCanvas config={config} building={building} places={visible} showArea={crimeArea && !hidden.area} onError={fail} />
        <p className="mt-1 text-xs text-muted">Dark dot with a yellow ring: the building. Use the arrow keys to move the map and + and − to zoom. Pins are positions from the sources; parks are approximate.</p>
        <fieldset className="mt-3">
          <legend className="font-semibold">Show on the map</legend>
          {present.length === 0 && <p className="text-sm text-muted">Load a section above (for example Public Transportation) and its places appear here.</p>}
          <div className="mt-1 flex flex-wrap gap-x-5">
            {present.map(category => <label key={category.id} className="inline-flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={!hidden[category.id]} onChange={() => setHidden(current => ({ ...current, [category.id]: !current[category.id] }))} />
              <span aria-hidden="true" className="inline-block size-3 rounded-full" style={{ background: category.color }} />{category.label}
            </label>)}
            {crimeArea && <label className="inline-flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={!hidden.area} onChange={() => setHidden(current => ({ ...current, area: !current.area }))} />
              <span aria-hidden="true" className="inline-block h-0 w-4 border-t-2 border-dashed border-black" />Area of the neighborhood crime statistics (about 500 m)
            </label>}
          </div>
        </fieldset>
        {crimeArea && <p className="mt-1 text-xs text-muted">The dashed circle only shows the approximate radius used for the neighborhood crime statistics. No crime locations are drawn.</p>}
      </>}
  </section>;
}
