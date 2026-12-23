$procs = Get-CimInstance Win32_Process
$byId = @{}
foreach ($p in $procs) { $byId[[int]$p.ProcessId] = $p }
$keep = New-Object 'System.Collections.Generic.HashSet[int]'
$cur = $PID
while ($cur -and $keep.Add($cur)) {
    if ($byId.ContainsKey($cur)) { $cur = [int]$byId[$cur].ParentProcessId } else { break }
}
$procs |
    Where-Object {
        -not $keep.Contains([int]$_.ProcessId) -and (
            ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'apps[\\/]extractor[\\/]dist[\\/]index\.js') -or
            ($_.Name -eq 'cmd.exe' -and ($_.CommandLine -match 'refresh-ytdlp\.cmd"?\s+(daily|once|startup)' -or $_.CommandLine -match 'run-node\.cmd')) -or
            ($_.Name -eq 'wscript.exe' -and $_.CommandLine -match 'start-hidden\.vbs')
        )
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
