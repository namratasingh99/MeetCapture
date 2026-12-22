$ErrorActionPreference = "Stop"

$companionDir = $PSScriptRoot
$manifestPath = Join-Path $companionDir "com.meetcapture.controls.json"
$cmdPath = Join-Path $companionDir "meetcapture-controls.cmd"
$regKeyPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.meetcapture.controls"

if (Test-Path $regKeyPath) {
    Remove-Item -Path $regKeyPath -Force
    Write-Host "Removed HKCU registry key: $regKeyPath"
} else {
    Write-Host "HKCU registry key not present: $regKeyPath"
}

if (Test-Path $manifestPath) {
    Remove-Item -Path $manifestPath -Force
    Write-Host "Removed generated manifest: $manifestPath"
}

if (Test-Path $cmdPath) {
    Remove-Item -Path $cmdPath -Force
    Write-Host "Removed generated wrapper: $cmdPath"
}

Write-Host "MeetCapture Native Companion uninstalled cleanly." -ForegroundColor Green
