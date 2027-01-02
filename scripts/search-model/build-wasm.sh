#!/bin/sh
# reader.c and dots.c -> apps/mcp/src/search/*.wasm. Needs clang and lld with the wasm32 target.
set -e
cd "$(dirname "$0")"
out=../../apps/mcp/src/search
clang --target=wasm32 -O3 -msimd128 -ffast-math -nostdlib -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=16384 \
  -Wl,--initial-memory=5242880 -Wl,--max-memory=5242880 -o $out/reader.wasm reader.c
clang --target=wasm32 -O3 -msimd128 -nostdlib -Wl,--no-entry -Wl,--import-memory -Wl,--strip-all -Wl,-z,stack-size=16384 -o $out/dots.wasm dots.c
chmod 644 $out/reader.wasm $out/dots.wasm
