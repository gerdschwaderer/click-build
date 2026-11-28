"""Pack the official LDraw parts library into small gzip packets for Sequence Planner.

usage: python tools/pack_library.py LDRAW_DIR OUT_DIR

LDRAW_DIR holds parts/ and p/ (e.g. a checkout of the LDraw complete library).
Writes OUT_DIR/index.json ({"packets": n, "map": {name: packet}}) and OUT_DIR/pNNN.json.gz,
each a gzip of a JSON object {name: file text}. Comments other than the title line, BFC
statements and optional lines (type 5) are dropped. Names are as referenced from other files:
"3001.dat", "s/3001s01.dat", "stud.dat", "48/1-4cyli.dat". The LDraw library is CCAL 2.0.
"""
import gzip
import json
import os
import sys
from pathlib import Path

TARGET = 1_400_000      # raw bytes per packet (about 250-350 KB gzipped)


def slim(text):
    lines = text.splitlines()
    out = [lines[0] if lines else "0"]
    for l in lines[1:]:
        s = l.strip()
        if s[:2] in ("1 ", "2 ", "3 ", "4 "):
            out.append(" ".join(s.split()))
    return "\n".join(out)


def main():
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    dst.mkdir(parents=True, exist_ok=True)
    files = {}
    # precedence as in legocrash.ldparts._read_part: parts/, p/, parts/s/, p/48/
    for base, prefix in ((src / "p" / "48", "48/"), (src / "p" / "8", "8/"), (src / "parts" / "s", "s/"), (src / "p", ""), (src / "parts", "")):
        for f in sorted(base.glob("*.dat")):
            files[prefix + f.name.lower()] = f
    def sortkey(n):
        b = n.split("/")[-1]
        prim = n.startswith(("48/", "8/")) or (files[n].parent.name == "p")
        return (prim, b.split(".")[0].rstrip("abcdefghijklmnopqrstuvwxyz0123456789")[:0] + b, n)
    names = sorted(files, key=sortkey)
    mp, packet, size, k = {}, {}, 0, 0
    def flush():
        nonlocal packet, size, k
        if packet:
            (dst / f"p{k:03d}.json.gz").write_bytes(gzip.compress(json.dumps(packet, separators=(",", ":")).encode(), 9))
            k += 1
            packet, size = {}, 0
    for n in names:
        t = slim(files[n].read_text(encoding="utf-8", errors="replace"))
        packet[n] = t
        mp[n] = k
        size += len(t)
        if size > TARGET:
            flush()
    flush()
    (dst / "index.json").write_text(json.dumps({"packets": k, "map": mp}, separators=(",", ":")))
    tot = sum(f.stat().st_size for f in dst.glob("p*.json.gz"))
    print(len(mp), "files in", k, "packets,", f"{tot/1e6:.1f} MB gz, index {(dst/'index.json').stat().st_size/1e6:.2f} MB")


if __name__ == "__main__":
    main()
