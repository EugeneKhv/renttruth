import "server-only";
import { executeCatalogBuildingSearch } from "./catalog-search-core";
import { getPostgresPool } from "./postgres";

export function searchBuildingCatalog(request: unknown) {
  return executeCatalogBuildingSearch(request, (sql, parameters) =>
    getPostgresPool().query(sql, parameters));
}
