// The HPD building register (kj4p-ruqc) is read by four blocks for the same BIN. They all ask for this one request,
// so a building view reads the register once instead of four times; the gateway shares the answer for a short time
// (in memory only, then forgotten). Each block still slices to its own row limit and judges completeness by it.
export const hpdBuildingsDataset = "kj4p-ruqc";
export const registerRows = 50;
export const registerShareMs = 20_000;
export const registerSelect = "bin,buildingid,boroid,block,lot,legalstories,legalclassa,legalclassb,dobbuildingclass,managementprogram,lifecycle,recordstatus";
export const registerQuery = (bin: string) => ({ select: registerSelect, where: `bin='${bin}'` });
export const registerSharing = { urlRows: registerRows, shareMs: registerShareMs };
