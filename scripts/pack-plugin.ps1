<#
.SYNOPSIS
  Packs the BetterNCM bridge plugin into release/DynamicIslandBridge.plugin.

.DESCRIPTION
  A BetterNCM .plugin file is a zip with manifest.json at its root. This zips
  integrations/betterncm-dynamic-island-bridge for the GitHub release.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\pack-plugin.ps1
#>
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$source = Join-Path $root "integrations\betterncm-dynamic-island-bridge"
$outDir = Join-Path $root "release"
$zip = Join-Path $outDir "DynamicIslandBridge.zip"
$plugin = Join-Path $outDir "DynamicIslandBridge.plugin"

New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Remove-Item -Force -ErrorAction SilentlyContinue $zip, $plugin
Compress-Archive -Path (Join-Path $source "*") -DestinationPath $zip
Move-Item $zip $plugin
$version = (Get-Content (Join-Path $source "manifest.json") -Raw | ConvertFrom-Json).version
Write-Host "Packed plugin $version -> $plugin"
