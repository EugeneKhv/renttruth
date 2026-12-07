import "server-only";
import { executeCatalogBuildingProfile } from "./catalog-profile-core";
import { getPostgresPool } from "./postgres";

export function getCatalogBuildingProfile(bin: unknown) {
  return executeCatalogBuildingProfile(bin, (sql, parameters) =>
    getPostgresPool().query(sql, parameters));
}
