export function residencyUploadsAllowed() {
  return process.platform === "linux" && process.env.RENTTRUTH_EVIDENCE_LINUX_ACCEPTED === "1";
}
