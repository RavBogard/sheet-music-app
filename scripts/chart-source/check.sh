#!/bin/bash
# usage: check.sh <workdir>     The folder holds chart.pdf and out.musicxml.
# Needs: node (npx tsx), python3 with pymupdf.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
D="$(cd "$1" && pwd)"
echo "== bars add up?"
(cd "$HERE/../.." && npx tsx "$HERE/check-bars.ts" "$D/out.musicxml" 2>&1 | cut -c1-900)
echo "== against the PDF's own drawing data"
python3 -I "$HERE/vcheck.py" "$D/chart.pdf" "$D/out.musicxml" --json "$D/vcheck.json" 2>&1 | grep -v "MuPDF error\|^$"
