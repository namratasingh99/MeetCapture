param(
    [string]$ExtensionId = "",
    [switch]$SkipBuild,
    [switch]$ForcePythonWrapper
)

$ErrorActionPreference = "Stop"

$companionDir = $PSScriptRoot
$exePath = Join-Path $companionDir "meetcapture-controls.exe"
$pyPath = Join-Path $companionDir "meetcapture_controls.py"
$cmdPath = Join-Path $companionDir "meetcapture-controls.cmd"
$manifestPath = Join-Path $companionDir "com.meetcapture.controls.json"
$buildScript = Join-Path $companionDir "build-companion.ps1"
$regKeyPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.meetcapture.controls"

if (-not $SkipBuild -or -not (Test-Path $exePath)) {
    & $buildScript -OutExe $exePath
}

if (-not (Test-Path $exePath)) {
    throw "Companion executable missing: $exePath"
}

# Attempt to auto-detect unpacked MeetCapture extension ID from Chrome user profiles if not supplied
if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    $repoRoot = (Resolve-Path (Join-Path $companionDir "..")).Path.ToLowerInvariant().Replace('/', '\')
    $chromeUserData = Join-Path $env:LOCALAPPDATA "Google\Chrome\User Data"
    if (Test-Path $chromeUserData) {
        $prefFiles = Get-ChildItem -Path $chromeUserData -Filter "Preferences" -Recurse -Depth 2 -ErrorAction SilentlyContinue
        foreach ($pf in $prefFiles) {
            try {
                $json = Get-Content -Path $pf.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
                $settingsMap = $json.extensions.settings
                if ($settingsMap) {
                    foreach ($prop in $settingsMap.PSObject.Properties) {
                        $extObj = $prop.Value
                        $extPath = if ($extObj.path) { [string]$extObj.path } else { "" }
                        $extName = if ($extObj.manifest -and $extObj.manifest.name) { [string]$extObj.manifest.name } else { "" }
                        $normPath = $extPath.ToLowerInvariant().Replace('/', '\')
                        if ($normPath -eq $repoRoot -or ($extName -like "MeetCapture*" -and $extPath)) {
                            $ExtensionId = $prop.Name
                            break
                        }
                    }
                }
            } catch {
                # Ignore unreadable preference files
            }
            if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) { break }
        }
    }
}

if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    Write-Host ""
    Write-Host "Could not auto-detect MeetCapture's Chrome Extension ID." -ForegroundColor Yellow
    Write-Host "Open chrome://extensions in Chrome, enable Developer Mode, and copy MeetCapture's 32-character ID."
    $ExtensionId = (Read-Host "Enter MeetCapture Chrome Extension ID").Trim()
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
    throw "Invalid Chrome Extension ID '$ExtensionId'. Expected 32 lowercase letters in [a-p]."
}

# Verify whether OS Application Control / Smart App Control allows running the unsigned C# .exe
$exeAllowed = $false
if (-not $ForcePythonWrapper) {
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $exePath
        $psi.Arguments = "--check"
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $proc.WaitForExit(3000) | Out-Null
        if ($proc.ExitCode -eq 0) {
            $exeAllowed = $true
        }
    } catch {
        Write-Warning "Direct .exe check blocked ($($_.Exception.Message))."
        $exeAllowed = $false
    }
}

$hostTargetPath = $exePath
if (-not $exeAllowed) {
    $pythonwCmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if (-not $pythonwCmd) {
        $pyCmd = Get-Command python.exe -ErrorAction SilentlyContinue
        if ($pyCmd) {
            $candidate = Join-Path (Split-Path $pyCmd.Source -Parent) "pythonw.exe"
            if (Test-Path $candidate) { $pythonwCmd = @{ Source = $candidate } }
        }
    }
    if (-not $pythonwCmd -or -not (Test-Path $pyPath)) {
        throw "Windows Application Control blocked '$exePath' (unsigned binary) and signed pythonw.exe fallback was not found."
    }
    $cmdBody = "@echo off`r`n`"$($pythonwCmd.Source)`" `"$pyPath`"`r`n"
    [System.IO.File]::WriteAllText($cmdPath, $cmdBody, [System.Text.Encoding]::ASCII)
    $hostTargetPath = $cmdPath
    Write-Host "Windows Smart App Control detected; configured signed pythonw.exe launcher: $cmdPath" -ForegroundColor Yellow
}

$allowedOrigin = "chrome-extension://$ExtensionId/"
$hostManifest = [ordered]@{
    name            = "com.meetcapture.controls"
    description     = "MeetCapture Native Always-on-Top Floating Controls (Excluded from Screen Capture)"
    path            = $hostTargetPath
    type            = "stdio"
    allowed_origins = @($allowedOrigin)
}

$jsonText = $hostManifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))

if (-not (Test-Path $regKeyPath)) {
    New-Item -Path $regKeyPath -Force | Out-Null
}
Set-ItemProperty -Path $regKeyPath -Name "(default)" -Value $manifestPath

$written = Get-Content -Path $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($written.name -ne "com.meetcapture.controls" -or $written.path -ne $hostTargetPath -or $written.allowed_origins[0] -ne $allowedOrigin) {
    throw "Native Messaging manifest validation failed after writing $manifestPath"
}

$regValue = (Get-ItemProperty -Path $regKeyPath).'(default)'
if ($regValue -ne $manifestPath) {
    throw "Registry verification failed at $regKeyPath"
}

Write-Host ""
Write-Host "MeetCapture Native Companion installed cleanly (HKCU, no admin required):" -ForegroundColor Green
Write-Host "  Host Binary     : $hostTargetPath"
Write-Host "  Host Manifest   : $manifestPath"
Write-Host "  Allowed Origin  : $allowedOrigin"
Write-Host "  Registry (HKCU) : $regKeyPath -> $regValue"
