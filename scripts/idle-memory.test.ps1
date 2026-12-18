#requires -Version 7.0
# Synthetic identity checks. The only real paging operation targets this
# dedicated test host, never a discovered Editor or worker process.
$ErrorActionPreference='Stop'
. (Join-Path -Path $PSScriptRoot -ChildPath 'queue\idle-memory.ps1')
function Assert-IdleCase([bool]$Passed, [string]$Message) {
    if (!$Passed) { throw "Failed case $Message" }
}
$main = @{
    Name='Unity.exe'; ExecutablePath='D:\Engine Test\Editor\Unity.exe'
    ProcessId=45; SessionId=9; CreationDate=[datetime]::new(2025,1,1)
}
$root = 'D:\Project Test'
$child = @{
    Name='Unity.exe'; ExecutablePath=$main.ExecutablePath
    ProcessId=47; ParentProcessId=45; SessionId=9; CreationDate=$main.CreationDate.AddHours(1)
    CommandLine='"D:\Engine Test\Editor\Unity.exe" "-adb2" "-batchMode" "-noUpm" "-name" "AssetImportWorkerHW0" "-projectPath" "D:/Project Test" "-logFile" "Logs/AssetImportWorkerHW0.log" "-parentPid" "45" "-name" "other-value"'
}
Assert-IdleCase ((Get-WorkerKind $main $child $root) -eq 'import') 'import in the selected project'
# Never survey the machine for the paired projection tests.
& {
    $firstMain=$main.Clone()
    $firstMain.SessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId
    $firstMain.ParentProcessId=1
    $firstMain.CommandLine='"D:\Engine Test\Editor\Unity.exe" -projectPath "D:\Project Test"'
    $one=$child.Clone()
    $one.SessionId=$firstMain.SessionId
    $one.WorkingSetSize=512MB
    $one.UserModeTime=$one.KernelModeTime=$one.ReadTransferCount=$one.WriteTransferCount=0
    $secondMain=$firstMain.Clone()
    $secondMain.ProcessId=66
    $secondMain.CommandLine=$firstMain.CommandLine.Replace('Project Test','Other Project')
    $two=$one.Clone()
    $two.ProcessId=67
    $two.ParentProcessId=66
    $two.CommandLine=$one.CommandLine.Replace('Project Test','Other Project').Replace('"45"','"66"')
    $editors=@(@{pid=45;root=$root},@{pid=66;root='D:\Other Project'})
    $queries=[Collections.Generic.List[string]]::new()
    $inventory=@($one,$two,$secondMain,$firstMain)
    function Get-CimInstance($ClassName,$Filter,$OperationTimeoutSec,$Property) {
        $queries.Add($Filter)
        return $inventory
    }
    $sample=Get-IdleSample $editors
    Assert-IdleCase ($sample.Count -eq 2 -and $queries.Count -eq 1 -and $queries[0] -like '*ParentProcessId=45*ParentProcessId=66*') 'single query for two editors'
    $two.ParentProcessId=45
    Assert-IdleCase ((Get-IdleSample $editors).Count -eq 1) 'wrong parent is not another candidate'
    $two.ParentProcessId=66
    $inventory+=@($one)*32
    Assert-IdleCase ((Get-IdleSample $editors).Count -eq 1) 'over-budget parent excluded'
    $inventory+=@($one)*34
    Assert-IdleCase ((Get-IdleSample $editors).Count -eq 0) 'truncated inventory excluded'
    $editors[1].pid=45
    Assert-IdleCase ((Get-IdleSample $editors).Count -eq 0 -and $queries.Count -eq 4) 'repeated PID not surveyed'
}
foreach ($field in @('ParentProcessId','SessionId','CreationDate','ExecutablePath')) {
    $other=$child.Clone()
    $other[$field]=@{ParentProcessId=76;SessionId=2;CreationDate=$main.CreationDate.AddSeconds(-1);ExecutablePath='D:\other\Unity.exe'}[$field]
    Assert-IdleCase ($null -eq (Get-WorkerKind $main $other $root)) $field
}
foreach ($term in @('AssetImportWorkerHW0','-adb2','-batchMode','-projectPath','-parentPid','-logFile')) {
    $other=$child.Clone()
    $other.CommandLine=$child.CommandLine.Replace($term,'other')
    Assert-IdleCase ($null -eq (Get-WorkerKind $main $other $root)) $term
}
Assert-IdleCase ($null -eq (Get-WorkerKind $main $child "$root 2")) 'similarly named project'
$child.CommandLine += ' -projectPath "D:\Project Test"'
Assert-IdleCase ($null -eq (Get-WorkerKind $main $child $root)) 'duplicate project identity'
$child.Name='dotnet.exe'
$child.ExecutablePath='D:\Engine Test\Editor\Data\DotNetSdk\dotnet.exe'
$child.CommandLine='"D:\Engine Test\Editor\Data\DotNetSdk\dotnet.exe" --roll-forward Major "D:\Engine Test\Editor\Data\Tools\Burst\Client\bcl\bcl.dll" +persistentserver "--cache-directory=D:\Project Test\Library\BurstCache" --target-framework=NetFramework'
Assert-IdleCase ((Get-WorkerKind $main $child $root) -eq 'burst') 'Burst in the selected project'
foreach ($term in @('bcl.dll','+persistentserver','BurstCache','dotnet.exe','Project Test','--cache-directory=')) {
    $other=$child.Clone()
    $other.CommandLine=$child.CommandLine.Replace($term,'other')
    Assert-IdleCase ($null -eq (Get-WorkerKind $main $other $root)) $term
}
$observation=@{key='45/1/47/2/burst';reads=10;writes=20;cpu=4000}
Assert-IdleCase (Test-QuietWorker $observation $observation) 'quiet interval'
foreach ($field in @('reads','writes','cpu','key')) {
    $other=$observation.Clone()
    $other[$field]=@{reads=11;writes=21;cpu=504001;key='45/1/47/3/burst'}[$field]
    Assert-IdleCase (!(Test-QuietWorker $observation $other)) "changed $field"
}
$first=@{}
$second=@{}
$final=@{}
foreach ($name in @('importA','importB','burstA','burstB','burstC')) {
    $first[$name]=@{key=$name;kind=$name.Substring(0,$name.Length-1);bytes=1GB;reads=12;writes=20;cpu=0}
    $second[$name]=$first[$name].Clone()
    $final[$name]=$first[$name].Clone()
}
$second['burstA'].bytes=2GB
$second['burstC'].reads++
$final['importA'].cpu=781250
$final['importB'].writes++
$ordered=@(Get-QuietCandidates $first $second)
Assert-IdleCase ($ordered.Count -eq 4 -and $ordered[0].kind -eq 'import' -and $ordered[1].kind -eq 'import') 'preferred workers before checks'
$confirmed=@(Get-QuietCandidates $first $second $final)
Assert-IdleCase ($confirmed.Count -eq 2 -and $confirmed[0].key -eq 'burstA' -and $confirmed[1].key -eq 'burstB') 'quiet alternatives survive while both importers become busy'
$final.Remove('burstA')
Assert-IdleCase (@(Get-QuietCandidates $first $second $final).Count -eq 1) 'workers that disappeared are excluded'
$testArgs=[Environment]::GetCommandLineArgs()
if ($MyInvocation.InvocationName -ne '.' -and $testArgs -icontains '-NonInteractive' -and
    $testArgs -icontains '-File' -and [IO.Path]::GetFullPath($testArgs[-1]) -ieq $PSCommandPath) {
    $testHost=[Diagnostics.Process]::GetCurrentProcess()
    try {
        Assert-IdleCase (![IdlePages]::MatchesIo($testHost.SafeHandle,[uint64]::MaxValue,[uint64]::MaxValue)) 'native I/O mismatch'
        $before=$testHost.WorkingSet64
        $completed=[IdlePages]::EmptyWorkingSet($testHost.SafeHandle)
        $testHost.Refresh()
        Assert-IdleCase $completed 'OS memory request to own host'
        [pscustomobject]@{ passed=$true; testHost=$testHost.Id; beforeBytes=$before; afterBytes=$testHost.WorkingSet64 }
    } finally { $testHost.Dispose() }
}
