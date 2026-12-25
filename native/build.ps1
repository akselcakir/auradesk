$ErrorActionPreference = 'Stop'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$fw = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$winmd = 'C:\Windows\System32\WinMetadata'

$src = Join-Path $PSScriptRoot 'AuraHelper.cs'
$out = Join-Path $PSScriptRoot 'AuraHelper.exe'

$args = @(
    '/nologo',
    '/optimize+',
    '/platform:x64',
    "/out:$out",
    "/r:$fw\System.Web.Extensions.dll",
    "/r:$fw\System.Runtime.dll",
    "/r:$winmd\Windows.Media.winmd",
    "/r:$winmd\Windows.Foundation.winmd",
    "/r:$winmd\Windows.Storage.winmd",
    $src
)

& $csc @args
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}
Write-Host "Built $out successfully."
