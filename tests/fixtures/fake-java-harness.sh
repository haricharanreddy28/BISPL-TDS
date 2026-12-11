#!/usr/bin/env bash
# TEST HARNESS ONLY. Stands in for `java` so the FVU adapter's control flow can be tested.
# It is NOT the Protean FVU and its output is NOT official validation.
set -eu
mode=""; input=""; outdir=""
for a in "$@"; do
  case "$a" in
    --mode=*) mode="${a#--mode=}" ;;
    --input=*) input="${a#--input=}" ;;
    --outdir=*) outdir="${a#--outdir=}" ;;
  esac
done
case "$mode" in
  success)
    echo "HARNESS: processed $(basename "$input")"
    echo "HARNESS-SUCCESS-MARKER"
    printf 'HARNESS-OUTPUT-FOR-TESTING\n' > "$outdir/validated.fvu"
    exit 0 ;;
  reject)
    echo "HARNESS: error line 3: deductee PAN invalid"
    exit 3 ;;
  no_output)
    echo "HARNESS-SUCCESS-MARKER"
    exit 0 ;;
  hang)
    exec sleep 30 ;;
  *)
    echo "unknown harness mode" >&2; exit 9 ;;
esac
