param(
    [string]$Zig = "zig",
    [string]$OutPath = "web/meiiie.wasm"
)
& $Zig c++ -target wasm32-wasi -O3 -msimd128 -std=c++17 -fno-exceptions -fno-rtti -mexec-model=reactor -DMEIIIE_NO_THREADS '-Wl,--export-dynamic' '-Wl,--strip-all' '-Wl,--gc-sections' '-Wl,-z,stack-size=1048576' '-Wl,--initial-memory=2097152' '-Wl,--max-memory=1610612736' -o $OutPath cpp/meiiie_core.cpp cpp/meiiie_capi.cpp
exit $LASTEXITCODE
