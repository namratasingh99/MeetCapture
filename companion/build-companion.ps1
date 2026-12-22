param(
    [string]$OutExe = (Join-Path $PSScriptRoot "meetcapture-controls.exe")
)

$ErrorActionPreference = "Stop"

$winRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
$cscCandidates = Get-ChildItem (Join-Path $winRoot "Microsoft.NET\Framework64\v4*\csc.exe") -ErrorAction SilentlyContinue | Sort-Object FullName -Descending
if (-not $cscCandidates) {
    $cscCandidates = Get-ChildItem (Join-Path $winRoot "Microsoft.NET\Framework\v4*\csc.exe") -ErrorAction SilentlyContinue | Sort-Object FullName -Descending
}
if (-not $cscCandidates) {
    throw "Could not find .NET Framework 4.x csc.exe on this system."
}

$csc = $cscCandidates[0].FullName
$src = Join-Path $PSScriptRoot "Program.cs"

Write-Host "Building $OutExe using $csc ..."
& $csc /nologo /utf8output /target:winexe /optimize+ /out:$OutExe `
    /r:System.dll `
    /r:System.Drawing.dll `
    /r:System.Windows.Forms.dll `
    /r:System.Web.Extensions.dll `
    $src

if ($LASTEXITCODE -ne 0) {
    throw "Build failed with exit code $LASTEXITCODE"
}

Write-Host "Built successfully: $OutExe"
