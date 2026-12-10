<#
.SYNOPSIS
  Samples memory and CPU of the Dynamic Island process tree.

.DESCRIPTION
  Finds the running app (packaged exe or `electron .` started from this repo),
  walks its whole child-process tree every -SampleSeconds, and reports per
  process name: distinct PIDs seen (process churn), average/peak working set,
  average private bytes, and CPU seconds consumed during the window.

  Short-lived children (for example one-shot powershell.exe/tasklist.exe) can
  finish between samples, so pair this with ISLAND_COUNT_SPAWNS=1, which logs
  exact spawn counts to island-startup.log every minute.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\measure-usage.ps1 -Label idle -DurationSeconds 120
#>
param(
  [string]$Label = "sample",
  [int]$DurationSeconds = 120,
  [double]$SampleSeconds = 2,
  [int]$RootProcessId = 0,
  [int]$WarmupSeconds = 0,
  [string]$OutDir = (Join-Path $PSScriptRoot "..\perf-results")
)

$ErrorActionPreference = "Stop"

if ($WarmupSeconds -gt 0) {
  Write-Host "Waiting $WarmupSeconds s for the app to settle..."
  Start-Sleep -Seconds $WarmupSeconds
}

function Get-ProcessTable {
  $table = @{}
  Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, WorkingSetSize, PrivatePageCount, KernelModeTime, UserModeTime |
    ForEach-Object { $table[[int]$_.ProcessId] = $_ }
  return $table
}

function Find-AppRoots($table) {
  $candidates = @($table.Values | Where-Object {
    ($_.ExecutablePath -like "*Dynamic Island for Windows*") -or
    ($_.Name -eq "electron.exe" -and $_.CommandLine -like "*dynamic-island-for-windows*" -and $_.CommandLine -notlike "*--type=*")
  })
  $candidateIds = @{}
  $candidates | ForEach-Object { $candidateIds[[int]$_.ProcessId] = $true }
  return @($candidates | Where-Object { -not $candidateIds.ContainsKey([int]$_.ParentProcessId) } | ForEach-Object { [int]$_.ProcessId })
}

function Get-TreeIds($table, [int[]]$roots) {
  $children = @{}
  foreach ($proc in $table.Values) {
    $parent = [int]$proc.ParentProcessId
    if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.Generic.List[int] }
    $children[$parent].Add([int]$proc.ProcessId)
  }

  $result = New-Object System.Collections.Generic.HashSet[int]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $roots | ForEach-Object { $queue.Enqueue($_) }
  while ($queue.Count -gt 0) {
    $id = $queue.Dequeue()
    if (-not $table.ContainsKey($id) -or -not $result.Add($id)) { continue }
    if ($children.ContainsKey($id)) { $children[$id] | ForEach-Object { $queue.Enqueue($_) } }
  }
  return $result
}

$table = Get-ProcessTable
$roots = if ($RootProcessId -gt 0) { @($RootProcessId) } else { Find-AppRoots $table }
if (-not $roots.Count) {
  throw "Dynamic Island is not running. Start the packaged app (release\win-unpacked) or 'npm start' first."
}

Write-Host "Measuring '$Label' for $DurationSeconds s (root PID: $($roots -join ', '))..."

$firstCpu = @{}   # pid -> 100ns ticks at first sighting
$lastCpu = @{}    # pid -> 100ns ticks at last sighting
$pidName = @{}
$samples = New-Object System.Collections.Generic.List[object]
$deadline = (Get-Date).AddSeconds($DurationSeconds)
$sampleCount = 0

while ((Get-Date) -lt $deadline) {
  $table = Get-ProcessTable
  $treeIds = Get-TreeIds $table $roots
  if (-not $treeIds.Count) { throw "The app exited during measurement." }

  $perName = @{}
  foreach ($id in $treeIds) {
    $proc = $table[$id]
    $name = [string]$proc.Name
    $cpu = [double]$proc.KernelModeTime + [double]$proc.UserModeTime
    if (-not $firstCpu.ContainsKey($id)) { $firstCpu[$id] = $cpu }
    $lastCpu[$id] = $cpu
    $pidName[$id] = $name

    if (-not $perName.ContainsKey($name)) { $perName[$name] = @{ Ws = 0.0; Private = 0.0 } }
    $perName[$name].Ws += [double]$proc.WorkingSetSize
    $perName[$name].Private += [double]$proc.PrivatePageCount
  }

  $samples.Add($perName)
  $sampleCount++
  Start-Sleep -Milliseconds ([int]($SampleSeconds * 1000))
}

$names = $pidName.Values | Sort-Object -Unique
$rows = foreach ($name in $names) {
  $ids = @($pidName.Keys | Where-Object { $pidName[$_] -eq $name })
  $wsValues = @($samples | ForEach-Object { if ($_.ContainsKey($name)) { $_[$name].Ws } else { 0 } })
  $privValues = @($samples | ForEach-Object { if ($_.ContainsKey($name)) { $_[$name].Private } else { 0 } })
  $cpuTicks = ($ids | ForEach-Object { $lastCpu[$_] - $firstCpu[$_] } | Measure-Object -Sum).Sum

  [pscustomobject]@{
    Name = $name
    DistinctPids = $ids.Count
    AvgWorkingSetMB = [math]::Round((($wsValues | Measure-Object -Average).Average) / 1MB, 1)
    PeakWorkingSetMB = [math]::Round((($wsValues | Measure-Object -Maximum).Maximum) / 1MB, 1)
    AvgPrivateMB = [math]::Round((($privValues | Measure-Object -Average).Average) / 1MB, 1)
    CpuSeconds = [math]::Round($cpuTicks / 1e7, 2)
    CpuPctOneCore = [math]::Round(($cpuTicks / 1e7) / $DurationSeconds * 100, 2)
  }
}

$total = [pscustomobject]@{
  Name = "TOTAL"
  DistinctPids = ($rows | Measure-Object -Property DistinctPids -Sum).Sum
  AvgWorkingSetMB = [math]::Round(($rows | Measure-Object -Property AvgWorkingSetMB -Sum).Sum, 1)
  PeakWorkingSetMB = [math]::Round(($rows | Measure-Object -Property PeakWorkingSetMB -Sum).Sum, 1)
  AvgPrivateMB = [math]::Round(($rows | Measure-Object -Property AvgPrivateMB -Sum).Sum, 1)
  CpuSeconds = [math]::Round(($rows | Measure-Object -Property CpuSeconds -Sum).Sum, 2)
  CpuPctOneCore = [math]::Round(($rows | Measure-Object -Property CpuPctOneCore -Sum).Sum, 2)
}

$report = @($rows | Sort-Object AvgWorkingSetMB -Descending) + $total
$report | Format-Table -AutoSize | Out-String -Width 200 | Write-Host

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outFile = Join-Path $OutDir "$stamp-$Label.json"
[pscustomobject]@{
  label = $Label
  durationSeconds = $DurationSeconds
  sampleSeconds = $SampleSeconds
  samples = $sampleCount
  rows = $report
} | ConvertTo-Json -Depth 4 | Set-Content -Path $outFile -Encoding UTF8
Write-Host "Saved $outFile"
Write-Host "Note: DistinctPids counts only processes alive at a sample; check 'spawn-count' lines in island-startup.log for exact spawn totals."
