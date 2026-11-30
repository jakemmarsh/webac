# Prints "pid,type,workingSetMB" for every Chromium process (under ms-playwright) that is a descendant of
# -RootPid (the node process that launched the browser, so another tool's or the owner's browser is never
# listed). Walks Win32_Process ParentProcessId. Used by perf-profile-full.ts.
param([Parameter(Mandatory = $true)][int]$RootPid)
$all = Get-CimInstance Win32_Process
$keep = @{ $RootPid = $true }
do {
  $grew = $false
  foreach ($p in $all) {
    if (-not $keep.ContainsKey([int]$p.ProcessId) -and $keep.ContainsKey([int]$p.ParentProcessId)) { $keep[[int]$p.ProcessId] = $true; $grew = $true }
  }
} while ($grew)
$all | Where-Object { $keep.ContainsKey([int]$_.ProcessId) -and $_.ExecutablePath -like '*ms-playwright*' } | ForEach-Object {
  $ty = 'browser'
  if ($_.CommandLine -match '--type=([a-z-]+)') { $ty = $Matches[1] }
  "$($_.ProcessId),$ty,$([math]::Round($_.WorkingSetSize / 1MB))"
}
