param(
    [string]$Zig = "zig",
    [string]$OutPath = "web/meiiie.wasm"
)
& $Zig c++ -target wasm32-wasi -O3 -msimd128 -std=c++17 -fno-exceptions -fno-rtti -mexec-model=reactor '-Wl,--export-dynamic' '-Wl,--strip-all' '-Wl,--gc-sections' '-Wl,--max-memory=2147483648' '-Wl,--initial-memory=67108864' -o $OutPath cpp/meiiie_core.cpp cpp/meiiie_capi.cpp
exit $LASTEXITCODE
