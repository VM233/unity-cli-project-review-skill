#requires -Version 7.0
# Windows paging only. No Unity commands, process suspension or termination.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class IdlePages {
    [DllImport("psapi.dll", SetLastError=true)]
    public static extern bool EmptyWorkingSet(SafeProcessHandle process);

    [StructLayout(LayoutKind.Sequential)]
    struct Counters {
        public ulong ReadOperations, WriteOperations, OtherOperations;
        public ulong ReadBytes, WriteBytes, OtherBytes;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessIoCounters(SafeProcessHandle process, out Counters counters);

    public static bool MatchesIo(SafeProcessHandle process, ulong reads, ulong writes) {
        Counters counters;
        return GetProcessIoCounters(process, out counters) &&
            counters.ReadBytes == reads && counters.WriteBytes == writes;
    }

    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CommandLineToArgvW(string line, out int count);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr pointer);

    public static string[] Arguments(string line) {
        int count;
        IntPtr words = CommandLineToArgvW(line, out count);
        if (words == IntPtr.Zero) throw new InvalidOperationException();
        try {
            if (count > 512) throw new InvalidOperationException();
            string[] values = new string[count];
            for (int i=0; i<count; i++)
                values[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(words, i * IntPtr.Size));
            return values;
        } finally { LocalFree(words); }
    }
}
"@

function Get-ExactOption([string[]]$Words, [string]$Option) {
    $value = $null
    for ($i = 1; $i -lt $Words.Length; $i++) {
        if ($Words[$i] -ieq $Option) {
            if ($null -ne $value -or $i+1 -ge $Words.Length) { return $null }
            $value = $Words[$i+1]
        }
    }
    return $value
}

function Test-BoundPath([string]$Value, [string]$Expected) {
    return [IO.Path]::IsPathFullyQualified($Value) -and
        [IO.Path]::GetFullPath($Value).TrimEnd('\') -ieq [IO.Path]::GetFullPath($Expected).TrimEnd('\')
}

function Get-WorkerKind($Main, $Child, [string]$Root) {
    if ($Child.ParentProcessId -ne $Main.ProcessId -or $Child.CreationDate -lt $Main.CreationDate -or
        $Child.SessionId -ne $Main.SessionId -or !$Child.CommandLine -or !$Child.ExecutablePath) { return }
    $words = [IdlePages]::Arguments($Child.CommandLine)
    if (!(Test-BoundPath $words[0] $Child.ExecutablePath)) { return }
    # Unity can append a second -name. Bind the importer prefix and its
    # exact per-worker log, plus the dedicated parent and project arguments.
    if ($Child.Name -ieq 'Unity.exe' -and (Test-BoundPath $Child.ExecutablePath $Main.ExecutablePath) -and
        $words -icontains '-batchmode' -and $words -icontains '-adb2' -and
        $words.Length -gt 5 -and $words[4] -ieq '-name' -and $words[5] -cmatch '^AssetImportWorker(?:HW)?[0-9]+$' -and
        (Get-ExactOption $words '-logFile') -ceq "Logs/$($words[5]).log" -and
        (Get-ExactOption $words '-parentPid') -ceq [string]$Main.ProcessId -and
        (Test-BoundPath (Get-ExactOption $words '-projectPath') $Root)) { return 'import' }
    if ($Child.Name -ine 'dotnet.exe' -or $words.Length -lt 7 -or $words[1] -cne '--roll-forward' -or
        $words[2] -cne 'Major' -or $words[4] -cne '+persistentserver') { return }
    $data = [IO.Path]::Combine([IO.Path]::GetDirectoryName($Main.ExecutablePath),'Data')
    $cache = @($words | Where-Object { $_ -like '--cache-directory*' })
    if ((Test-BoundPath $Child.ExecutablePath "$data\DotNetSdk\dotnet.exe") -and
        (Test-BoundPath $words[3] "$data\Tools\Burst\Client\bcl\bcl.dll") -and $cache.Count -eq 1 -and
        $cache[0].StartsWith('--cache-directory=') -and
        (Test-BoundPath $cache[0].Substring(18) "$Root\Library\BurstCache")) { return 'burst' }
}

function Get-IdleSample($Editors) {
    $sample = @{}
    $parents = @($Editors | ForEach-Object { [int]$_.pid })
    if ($parents.Count -lt 1 -or $parents.Count -gt 2 -or @($parents | Where-Object { $_ -le 0 }).Count -or
        ($parents.Count -eq 2 -and $parents[0] -eq $parents[1])) { return $sample }
    # One bounded inventory per observation, even for a pair. Never pair
    # one project's children with the other project's main process.
    $filter = ($parents | ForEach-Object {
        "(ProcessId=$_ OR (ParentProcessId=$_ AND (Name='Unity.exe' OR Name='dotnet.exe')))"
    }) -join ' OR '
    $limit = 33 * $parents.Count
    $all = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -OperationTimeoutSec 5 -Property Name,ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine,SessionId,KernelModeTime,UserModeTime,ReadTransferCount,WriteTransferCount,WorkingSetSize | Select-Object -First ($limit+1))
    if ($all.Count -gt $limit) { return $sample }
    foreach ($editor in $Editors) {
        $parent = [int]$editor.pid
        $rows = @($all | Where-Object { $_.ProcessId -eq $parent -or $_.ParentProcessId -eq $parent })
        if ($rows.Count -gt 33) { continue }
        $main = $rows | Where-Object ProcessId -EQ $parent
        if (!$main -or $main.Name -ine 'Unity.exe' -or !$main.ExecutablePath -or !$main.CommandLine -or
            !$main.CreationDate -or $main.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { continue }
        $argv = [IdlePages]::Arguments($main.CommandLine)
        if ($argv -icontains '-batchmode' -or $argv -icontains '-parentPid' -or
            !(Test-BoundPath (Get-ExactOption $argv '-projectPath') $editor.root)) { continue }
        foreach ($child in $rows) {
            if ($child.ProcessId -eq $parent -or $child.WorkingSetSize -lt 256MB -or !$child.CreationDate -or
                $null -in @($child.KernelModeTime,$child.UserModeTime,$child.ReadTransferCount,$child.WriteTransferCount)) { continue }
            $kind = Get-WorkerKind $main $child $editor.root
            if (!$kind) { continue }
            $key = "$parent/$($main.CreationDate.Ticks)/$($child.ProcessId)/$($child.CreationDate.Ticks)/$kind"
            $sample[$key] = @{
                id=[int]$child.ProcessId; parent=$parent; kind=$kind; key=$key; path=$child.ExecutablePath
                born=$child.CreationDate.ToUniversalTime().Ticks; bytes=[long]$child.WorkingSetSize
                cpu=[long]$child.KernelModeTime + [long]$child.UserModeTime
                reads=$child.ReadTransferCount; writes=$child.WriteTransferCount
            }
        }
    }
    return $sample
}

function Test-QuietWorker($First, $Next) {
    return $null -ne $First -and $null -ne $Next -and $First.key -ceq $Next.key -and
        $First.reads -eq $Next.reads -and $First.writes -eq $Next.writes -and
        $Next.cpu -ge $First.cpu -and $Next.cpu-$First.cpu -le 500000
}

function Get-QuietCandidates($First, $Next, $Final=$null) {
    # Keep the full bounded sample through the last Editor identity read.
    # Higher-priority importers can become busy while the CLI responds.
    $Next.Values | Where-Object {
        (Test-QuietWorker $First[$_.key] $_) -and
        ($null -eq $Final -or (Test-QuietWorker $First[$_.key] $Final[$_.key]))
    } | Sort-Object -Property @{Expression={$_.kind -eq 'import'};Descending=$true},@{Expression={$_.bytes};Descending=$true}
}

function Send-MemoryEvent($Item) {
    [Console]::WriteLine(($Item | ConvertTo-Json -Compress -Depth 4))
}

function Invoke-IdleMemory {
    $request = [Console]::ReadLine() | ConvertFrom-Json
    $editors = @($request.editors)
    if ($editors.Count -lt 1 -or $editors.Count -gt 2) { throw 'Invalid group.' }
    $first = Get-IdleSample $editors
    if (!$first.Count) { Send-MemoryEvent @{event='done';eligible=0}; return }
    Start-Sleep -Seconds 6
    $next = Get-IdleSample $editors
    $eligible = @(Get-QuietCandidates $first $next)
    if ($eligible.Count) {
        Send-MemoryEvent @{event='ready'; eligible=$eligible.Count}
        if ([Console]::ReadLine() -cne 'verify') { return }
        $final = Get-IdleSample $editors
        $eligible = @(Get-QuietCandidates $first $next $final)
        $offered = 0
        foreach ($item in $eligible) {
            if ($offered -ge 2) { break }
            $process = [Diagnostics.Process]::GetProcessById($item.id)
            try {
                # Hold the original OS handle throughout approval. Never reopen by PID.
                $handle = $process.SafeHandle
                if ($process.HasExited -or [Math]::Abs($process.StartTime.ToUniversalTime().Ticks-$item.born) -gt 9 -or
                    !(Test-BoundPath $process.MainModule.FileName $item.path)) { continue }
                $before = $process.WorkingSet64
                if ($before -lt 256MB -or $process.TotalProcessorTime.Ticks-$first[$item.key].cpu -gt 500000 -or
                    ![IdlePages]::MatchesIo($handle,$item.reads,$item.writes)) { continue }
                $clock = [Diagnostics.Stopwatch]::StartNew()
                $offered++
                Send-MemoryEvent @{event='offer'; parent=$item.parent; id=$item.id; kind=$item.kind; bytes=$before}
                $reply = [Console]::ReadLine()
                if ($reply -ceq 'skip') { continue }
                if ($reply -cne 'release' -or $clock.ElapsedMilliseconds -gt 250 -or $process.HasExited) { return }
                # A worker can accept an import while its offer is in flight.
                if ($process.TotalProcessorTime.Ticks-$first[$item.key].cpu -gt 500000 -or
                    ![IdlePages]::MatchesIo($handle,$item.reads,$item.writes) -or $clock.ElapsedMilliseconds -gt 250) {
                    Send-MemoryEvent @{event='result'; id=$item.id; ok=$false; changed=$true; bytes=$process.WorkingSet64}
                    continue
                }
                $ok = [IdlePages]::EmptyWorkingSet($handle)
                $process.Refresh()
                Send-MemoryEvent @{event='result'; id=$item.id; ok=$ok; bytes=$process.WorkingSet64}
            } finally { $process.Dispose() }
        }
    }
    Send-MemoryEvent @{event='done'; observed=$first.Count; eligible=$eligible.Count}
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-IdleMemory }
    catch { Send-MemoryEvent @{event='unavailable'}; exit 1 }
}
