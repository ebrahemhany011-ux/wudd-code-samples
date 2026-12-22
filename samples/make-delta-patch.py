#!/usr/bin/env python3
"""
make-delta-patch.py

The build-side half of DeltaPatch.kt: turn two builds into one small patch.

The applier is the interesting part; this script exists so the format is
complete and testable end to end.

The one design decision worth explaining is how the old file is indexed. A
fixed-size block diff looks obvious and fails badly in practice: insert one byte
near the start of a file and every later block is shifted, so nothing matches
again and the "patch" ends up as large as the new file. Instead, cut points are
chosen by the content itself, using a rolling checksum (the same idea rsync
uses). A region that did not change produces the same cut points in both files
no matter how far it moved, so it is copied from the old file and never sent.

Usage:
    python3 make-delta-patch.py old.apk new.apk update.patch

Then, on the device, DeltaPatch.apply(old.apk, update.patch, new.apk) must
produce a file whose sha256 matches new.apk. That is the only test that matters.
"""

from __future__ import annotations

import gzip
import hashlib
import struct
import sys

MAGIC = b"DIFSMPL1"
OP_END = 0
OP_COPY = 1
OP_LITERAL = 2

WINDOW = 32          # bytes of context for the rolling checksum
MASK = (1 << 12) - 1  # cut when the checksum's low bits are zero -> ~4 KB chunks
MIN_CHUNK = 1 << 10   # never emit a chunk smaller than 1 KB
MAX_CHUNK = 1 << 16   # never let a chunk run past 64 KB
MOD = 65521           # adler-style modulus


def sha256_file(path: str) -> bytes:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.digest()


def chunk_bounds(data: bytes) -> list[int]:
    """Content-defined cut points: identical content yields identical bounds."""
    bounds = [0]
    length = len(data)
    if length <= MIN_CHUNK:
        return [0, length]

    a = 0
    b = 0
    for index in range(WINDOW):
        a = (a + data[index]) % MOD
        b = (b + (WINDOW - index) * data[index]) % MOD

    start = 0
    position = WINDOW
    while position < length:
        if (b & MASK) == 0 and position - start >= MIN_CHUNK:
            bounds.append(position)
            start = position
        elif position - start >= MAX_CHUNK:
            bounds.append(position)
            start = position

        # roll the window one byte forward
        outgoing = data[position - WINDOW]
        incoming = data[position]
        a = (a - outgoing + incoming) % MOD
        b = (b - WINDOW * outgoing + a) % MOD
        position += 1

    if bounds[-1] != length:
        bounds.append(length)
    return bounds


def build_patch(old_path: str, new_path: str, patch_path: str) -> None:
    with open(old_path, "rb") as handle:
        old_data = handle.read()
    with open(new_path, "rb") as handle:
        new_data = handle.read()

    old_bounds = chunk_bounds(old_data)
    index: dict[bytes, int] = {}
    for start, end in zip(old_bounds, old_bounds[1:]):
        index.setdefault(hashlib.sha1(old_data[start:end]).digest(), start)

    new_bounds = chunk_bounds(new_data)
    ops: list[tuple] = []
    for start, end in zip(new_bounds, new_bounds[1:]):
        chunk = new_data[start:end]
        offset = index.get(hashlib.sha1(chunk).digest())
        if offset is not None and old_data[offset : offset + len(chunk)] == chunk:
            ops.append((OP_COPY, offset, len(chunk)))
        else:
            ops.append((OP_LITERAL, chunk))

    # Adjacent copies that continue each other in both files collapse into one,
    # which keeps the patch header small.
    merged: list[tuple] = []
    for op in ops:
        if (
            op[0] == OP_COPY
            and merged
            and merged[-1][0] == OP_COPY
            and merged[-1][1] + merged[-1][2] == op[1]
        ):
            merged[-1] = (OP_COPY, merged[-1][1], merged[-1][2] + op[2])
        else:
            merged.append(op)

    header = (
        MAGIC
        + sha256_file(old_path)
        + sha256_file(new_path)
        + struct.pack(">q", len(new_data))
    )
    body = bytearray()
    for op in merged:
        if op[0] == OP_COPY:
            body += bytes([OP_COPY]) + struct.pack(">qi", op[1], op[2])
        else:
            body += bytes([OP_LITERAL]) + struct.pack(">i", len(op[1])) + op[1]
    body += bytes([OP_END])

    with gzip.open(patch_path, "wb", compresslevel=9) as out:
        out.write(header)
        out.write(body)

    patch_size = len(open(patch_path, "rb").read())
    print(
        f"old {len(old_data)} bytes, new {len(new_data)} bytes, "
        f"patch {patch_size} bytes, {len(merged)} ops"
    )


if __name__ == "__main__":
    if len(sys.argv) != 4:
        print(__doc__)
        raise SystemExit(2)
    build_patch(sys.argv[1], sys.argv[2], sys.argv[3])
