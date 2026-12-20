param(
    [string]$OutDir = "cpp/build"
)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$vcvars = "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path $vcvars)) {
    throw "Visual Studio 2022 vcvars64.bat not found at $vcvars"
}
$cmd = "`"$vcvars`" >nul && cl /nologo /O2 /GL /arch:AVX2 /std:c++17 /EHsc /MD /LD /Fe:$OutDir\meiiie_engine.dll /Fo:$OutDir\ cpp\meiiie_core.cpp cpp\meiiie_capi.cpp"
cmd.exe /c $cmd
exit $LASTEXITCODE
