import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const marker = Buffer.from("SYNTHETIC_METADATA");

export async function verifyEvidencePipeline(processEvidence, evidenceFormat) {
  for (const format of ["PDF", "PNG", "JPEG"]) {
    const { stdout } = await run("/usr/bin/python3", ["-c",
      "from PIL import Image; import io, sys; b=io.BytesIO(); Image.new('RGB',(32,24),'white').save(b,sys.argv[1],comment=b'SYNTHETIC_METADATA',author='SYNTHETIC_METADATA'); sys.stdout.buffer.write(b.getvalue())",
      format,
    ], { encoding: "buffer", timeout: 10_000, maxBuffer: 1024 * 1024 });
    const clean = await processEvidence(stdout, evidenceFormat(stdout));
    if (clean.mediaType !== (format === "PDF" ? "application/pdf" : "image/png") || clean.contents.includes(marker)) {
      throw new Error("The evidence smoke check failed");
    }
  }
  const corrupt = Buffer.from("%PDF-1.7 synthetic invalid document");
  const accepted = await processEvidence(corrupt, evidenceFormat(corrupt)).then(() => true, () => false);
  if (accepted) throw new Error("The evidence smoke check accepted a corrupt document");
}
