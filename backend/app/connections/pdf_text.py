"""Bounded, text-only PDF worker. Bytes in, extracted lines out, no file paths."""

import io
import json
import logging
import sys


def main():
    # Suppress parser diagnostics, which can contain excerpts of statements.
    logging.disable(logging.CRITICAL)
    if sys.platform == "linux":
        import resource

        resource.setrlimit(resource.RLIMIT_AS, (256 * 1024**2, 256 * 1024**2))
        resource.setrlimit(resource.RLIMIT_CPU, (8, 9))

    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(sys.stdin.buffer.read(5_000_001)), strict=False)
    if reader.is_encrypted:
        return 2
    if not 1 <= len(reader.pages) <= 40:
        return 3
    result = []
    size = 0
    for page in reader.pages:
        try:
            text = page.extract_text(extraction_mode="layout", layout_mode_space_vertically=False)
        except Exception:  # noqa: BLE001 — a broken layout can still have a valid text layer
            text = ""
        if not text.strip():
            text = page.extract_text()
        size += len(text)
        if size > 750_000:
            return 3
        result.append(text)
    sys.stdout.buffer.write(json.dumps(result).encode())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
