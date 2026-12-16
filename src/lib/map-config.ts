/**
 * Map configuration, decided by the operator through the environment. Pure and free of "server-only" so tests can read it.
 *
 *  - off (default): no map button is shown.
 *  - local: a built-in plain background without any tiles; markers, the building and the 500 m circle are drawn from the
 *    data already loaded. It makes no map request at all (for tests and for operation without a tile source).
 *  - style: a MapLibre style URL chosen by the operator. It needs the attribution text, the explicit confirmation
 *    RENTTRUTH_MAP_TERMS_CONFIRMED=yes that the operator checked the terms of that tile source, and the https origins the
 *    map may contact (RENTTRUTH_MAP_ALLOWED_ORIGINS, default: the origin of the style URL). Every request of the map
 *    (style, tiles, sprites, glyphs, images) is checked against that list; anything else is blocked. No free public tile
 *    server has been confirmed for production use; see docs/CITY_DATA_ARCHITECTURE.md.
 */
export type MapConfig =
  | { mode: "off" }
  | { mode: "local" }
  | { mode: "style"; styleUrl: string; attribution: string; allowedOrigins: string[] };

const httpsOrigin = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
};

export function readMapConfig(environment: Record<string, string | undefined>): MapConfig {
  const mode = environment.RENTTRUTH_MAP?.trim().toLowerCase();
  if (mode === "local") return { mode: "local" };
  if (mode !== "style") return { mode: "off" };
  const styleUrl = environment.RENTTRUTH_MAP_STYLE_URL?.trim() ?? "";
  const attribution = environment.RENTTRUTH_MAP_ATTRIBUTION?.trim() ?? "";
  const styleOrigin = httpsOrigin(styleUrl);
  if (!styleOrigin || !attribution || attribution.length > 200 || environment.RENTTRUTH_MAP_TERMS_CONFIRMED?.trim().toLowerCase() !== "yes") return { mode: "off" };
  const listed = (environment.RENTTRUTH_MAP_ALLOWED_ORIGINS ?? "").split(",").map(item => item.trim()).filter(Boolean);
  const origins = listed.length ? listed.map(httpsOrigin) : [styleOrigin];
  // One bad entry turns the map off: a typo must never widen or silently narrow the list.
  if (origins.some(origin => origin === null)) return { mode: "off" };
  const allowedOrigins = [...new Set(origins as string[])];
  if (!allowedOrigins.includes(styleOrigin)) return { mode: "off" };
  return { mode: "style", styleUrl, attribution, allowedOrigins };
}

/** True for a request the map may make: data and blob URLs of the library itself and https URLs of an allowed origin. */
export function isAllowedMapUrl(url: string, allowedOrigins: readonly string[]) {
  if (url.startsWith("data:") || url.startsWith("blob:")) return true;
  const origin = httpsOrigin(url);
  return origin !== null && allowedOrigins.includes(origin);
}
