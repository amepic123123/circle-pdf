"""Download the pinned PDF libraries, check them, and keep only the files Circle uses."""
import base64
import hashlib
import io
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path

VENDOR = Path(__file__).resolve().parent.parent / "web" / "vendor"
PACKAGES = {
    "pdfjs": (
        "https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz",
        "vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==",
        {"legacy/build/pdf.min.mjs": "pdf.min.mjs", "legacy/build/pdf.worker.min.mjs": "pdf.worker.min.mjs",
         "legacy/web/": "", "cmaps/": "cmaps/", "standard_fonts/": "standard_fonts/", "wasm/": "wasm/",
         "iccs/": "iccs/", "LICENSE": "LICENSE"},
    ),
    "pdf-lib": (
        "https://registry.npmjs.org/pdf-lib/-/pdf-lib-1.17.1.tgz",
        "V/mpyJAoTsN4cnP31vc0wfNA1+p20evqqnap0KLoRUN0Yk/p3wN52DOEsL4oBFcLdb76hlpKPtzJIgo67j/XLw==",
        {"dist/pdf-lib.min.js": "pdf-lib.min.js", "LICENSE.md": "LICENSE.md"},
    ),
}


def install(name, url, sha512, wanted):
    target = VENDOR / name
    stamp = target / ".source"
    if stamp.exists() and stamp.read_text() == url:
        print(f"{name}: already installed")
        return
    print(f"{name}: downloading {url}")
    with urllib.request.urlopen(url, timeout=120) as resp:
        blob = resp.read()
    if base64.b64encode(hashlib.sha512(blob).digest()).decode() != sha512:
        sys.exit(f"{name}: the download is damaged or was changed. Run setup.sh again.")
    shutil.rmtree(target, ignore_errors=True)
    with tarfile.open(fileobj=io.BytesIO(blob)) as tar:
        for member in tar:
            path = member.name.removeprefix("package/")
            source = next((s for s in wanted if path == s or (s.endswith("/") and path.startswith(s))), None)
            if not source or not member.isfile() or ".." in path or path.endswith((".map", ".mts")):
                continue
            out = target / (wanted[source] + path.removeprefix(source) if source.endswith("/") else wanted[source])
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(tar.extractfile(member).read())
    stamp.write_text(url)


if __name__ == "__main__":
    for name, package in PACKAGES.items():
        install(name, *package)
    print("PDF libraries are ready.")
