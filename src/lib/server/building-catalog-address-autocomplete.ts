import "server-only";
import { executeCatalogAddressAutocomplete } from "./catalog-address-autocomplete-core";
import { getPostgresPool } from "./postgres";

export function autocompleteBuildingAddresses(request: unknown) {
  return executeCatalogAddressAutocomplete(request, (sql, parameters) =>
    getPostgresPool().query(sql, parameters));
}
