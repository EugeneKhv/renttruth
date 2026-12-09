"""Sanitize one evidence document in the networkless Linux sandbox."""

import io
import re
import resource
import subprocess
import sys
import warnings
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageOps

MAX_BYTES = 10_000_000
MAX_PAGES = 10
Image.MAX_IMAGE_PIXELS = 20_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)
resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024,) * 2)
resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES,) * 2)
resource.setrlimit(resource.RLIMIT_CPU, (25, 30))


def run(args, capture=False):
    return subprocess.run(
        args, check=True, timeout=12, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ).stdout


def clean_image(source, allowed):
    with Image.open(source, formats=allowed) as probe:
        if getattr(probe, "n_frames", 1) != 1:
            raise ValueError("Multiple frames")
        probe.verify()
    source.seek(0)
    with Image.open(source, formats=allowed) as picture:
        upright = ImageOps.exif_transpose(picture).convert("RGBA")
        with Image.new("RGBA", upright.size, "white") as white:
            white.alpha_composite(upright)
            return white.convert("RGB")


def clean_pdf(raw, output):
    original = output.parent / "input.pdf"
    original.write_bytes(raw)
    run(["qpdf", "--check", str(original)])
    info = run(["pdfinfo", str(original)], capture=True)
    pages = re.search(rb"^Pages:\s+(\d+)\s*$", info, re.MULTILINE)
    if (not pages or not 1 <= int(pages[1]) <= MAX_PAGES
            or not re.search(rb"^Encrypted:\s+no\s*$", info, re.MULTILINE)):
        raise ValueError("Invalid PDF document")
    prefix = output.parent / "page"
    run(["pdftoppm", "-scale-to", "1800", "-png", str(original), str(prefix)])
    rendered = sorted(prefix.parent.glob("page-*.png"), key=lambda page: int(page.stem.removeprefix("page-")))
    if len(rendered) != int(pages[1]):
        raise ValueError("Incomplete PDF rendering")
    images = []
    try:
        for page in rendered:
            with page.open("rb") as stream:
                images.append(clean_image(stream, ["PNG"]))
        images[0].save(output, "PDF", save_all=True, append_images=images[1:],
                       title="", author="", creator="", producer="", subject="",
                       keywords="", creationDate=None, modDate=None)
    finally:
        for image in images:
            image.close()


def main():
    media = sys.argv[1]
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    if not 0 < len(raw) <= MAX_BYTES:
        raise ValueError("Size limit")
    with TemporaryDirectory(dir="/tmp") as directory:
        output = Path(directory) / "output"
        if media == "application/pdf":
            clean_pdf(raw, output)
        else:
            if media not in {"image/png", "image/jpeg"}:
                raise ValueError("Unsupported format")
            with clean_image(io.BytesIO(raw), ["PNG" if media == "image/png" else "JPEG"]) as image:
                image.save(output, "PNG")
        if not 0 < output.stat().st_size <= MAX_BYTES:
            raise ValueError("Output size limit")
        sys.stdout.buffer.write(output.read_bytes())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
