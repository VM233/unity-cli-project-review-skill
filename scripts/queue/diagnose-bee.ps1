# Invoked only for an explicit diagnostic. Use PowerShell's own Roslyn.
# Never run project code, emit a DLL or touch Unity's outputs.
$ErrorActionPreference='Stop'

function Read-DiagnosticSource([string]$File) {
    [IO.File]::ReadAllText($File)
}

function Measure-ConsumerErrors($Plan) {
    $parser=[Microsoft.CodeAnalysis.CSharp.CSharpCommandLineParser]::Default
    $parse=$parser.GetType().GetMethods() | Where-Object {
        $_.Name -eq 'Parse' -and $_.ReturnType.Name -eq 'CSharpCommandLineArguments'
    }
    $metadata=[Collections.Generic.List[Microsoft.CodeAnalysis.MetadataReference]]::new()
    foreach($file in $Plan.references) {
        # Keep no reference file open while another Editor finishes a build.
        $image=[IO.File]::ReadAllBytes($file)
        $metadata.Add([Microsoft.CodeAnalysis.MetadataReference]::CreateFromImage([Collections.Generic.IEnumerable[byte]]$image))
    }
    $compiled=@{}
    $issues=[Collections.Generic.List[object]]::new()
    $total=0
    foreach($module in $Plan.modules) {
        $name=$module.name
        $flags=[string[]](@('-target:library',"-out:$name.dll")+$module.flags)
        $parsed=$parse.Invoke($parser,[object[]]@($flags,$PSScriptRoot,$null,$null))
        if($parsed.Errors.Where({$_.Severity -eq 'Error'}).Count){throw 'Unsupported C# options.'}
        $references=[Collections.Generic.List[Microsoft.CodeAnalysis.MetadataReference]]::new()
        foreach($index in $module.metadata){$references.Add($metadata[$index])}
        foreach($dependency in $module.rebound){$references.Add($compiled[$dependency].ToMetadataReference())}
        $trees=[Collections.Generic.List[Microsoft.CodeAnalysis.SyntaxTree]]::new()
        foreach($source in $module.sources){
            $text=Read-DiagnosticSource $source.file
            $trees.Add([Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree]::ParseText([string]$text,$parsed.ParseOptions,$source.name))
        }
        $options=$parsed.CompilationOptions.WithConcurrentBuild($false)
        $compilation=[Microsoft.CodeAnalysis.CSharp.CSharpCompilation]::Create($name,$trees,$references,$options)
        $compiled[$name]=$compilation
        foreach($issue in $compilation.GetDiagnostics()){
            if($issue.Severity -ne 'Error'){continue}
            $total++
            if($issues.Count -ge 256 -or !$issue.Location.IsInSource){continue}
            $span=$issue.Location.GetLineSpan()
            if(!$span.Path.StartsWith('Assets/')){continue}
            $issues.Add(@{assembly=$name;code=$issue.Id;path=$span.Path;line=$span.StartLinePosition.Line+1;column=$span.StartLinePosition.Character+1})
        }
    }
    @{total=$total;items=$issues.ToArray();omitted=$total-$issues.Count;analyzers=$false;generators=$false}
}

if($MyInvocation.InvocationName -eq '.'){return}
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$gate=[Threading.Mutex]::new($false,'Local\VMUnityDownstreamPreview')
$owns=$false
try {
    try {$owns=$gate.WaitOne(0)} catch [Threading.AbandonedMutexException] {$owns=$true}
    if(!$owns){'{"skipped":"diagnostic-busy"}';return}
    $inputPlan=[Console]::In.ReadToEnd() | ConvertFrom-Json -AsHashtable
    Measure-ConsumerErrors $inputPlan | ConvertTo-Json -Compress -Depth 6
} finally {
    if($owns){$gate.ReleaseMutex()}
    $gate.Dispose()
}
