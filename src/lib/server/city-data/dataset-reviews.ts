/**
 * Cache decisions are made per dataset, not per portal. A dataset is listed here only after its own metadata was
 * read (2026-12-16): published by the official agency, no dataset-specific licence, copyright or use restriction,
 * on top of the Open NY portal terms that allow reuse. A new dataset of the same portal is NOT covered.
 * Other portals (NYC Open Data, Health Data NY) have no entries: their blocks are never cached by default.
 */
export const reviewedDatasets: Record<string, readonly string[]> = {
  "ny-open-data": ["39hk-dx4f", "i9wp-a4ja", "2ucp-7wg5", "9a8c-vfzj"],
};

const prefix = "dataset-review:2026-12-16:";

/** The cache basis of a block: it names the datasets that were reviewed for the block's source. */
export function datasetReviewBasis(datasetIds: readonly string[]) {
  return `${prefix}${[...datasetIds].sort().join(",")}`;
}

/** True when `basis` is a dataset review and every named dataset is reviewed for `sourceId`. */
export function datasetReviewCovers(sourceId: string, basis: string) {
  if (!basis.startsWith(prefix)) return false;
  const ids = basis.slice(prefix.length).split(",").filter(Boolean);
  const reviewed = reviewedDatasets[sourceId] ?? [];
  return ids.length > 0 && ids.every(id => reviewed.includes(id));
}

export const isDatasetReviewBasis = (basis?: string) => basis?.startsWith(prefix) === true;
