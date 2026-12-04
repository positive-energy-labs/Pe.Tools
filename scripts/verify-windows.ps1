param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('build', 'test-plan', 'test', 'catalog-check', 'sdk-feed')]
    [string]$Mode,
    [string]$Branch,
    [Parameter(Mandatory = $true)]
    [string]$Revision,
    [string]$Target,
    [string]$Option
)
$ErrorActionPreference = 'Stop'

function Invoke-Checked {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with code $LASTEXITCODE"
    }
}

$verifyRoot = Join-Path $env:USERPROFILE 'source\verify'
$checkout = Join-Path $verifyRoot 'Pe.Tools'
$remote = 'https://github.com/positive-energy-labs/Pe.Tools.git'
[void][IO.Directory]::CreateDirectory($verifyRoot)
if ((Get-Item -LiteralPath $verifyRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Expected a local verification directory at $verifyRoot"
}
try {
    $lock = [IO.File]::Open((Join-Path $verifyRoot 'Pe.Tools.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
    throw 'Cannot take the Pe.Tools verification lock. If another verification is running, retry after it finishes.'
}

try {
    if ($Mode -eq 'sdk-feed') {
        if ($Revision -notmatch '\A[0-9][0-9A-Za-z.-]*\z' -or $Target -notmatch '\A\\\\wsl[.]localhost\\') {
            throw 'Expected a pinned SDK version and a WSL feed directory.'
        }
        $source = Join-Path $env:USERPROFILE "source\feeds\pe-revit-sdk\$Revision"
        $sdk = Join-Path $source "Pe.Revit.Sdk.$Revision.nupkg"
        if (-not (Test-Path -LiteralPath $sdk -PathType Leaf)) {
            throw "Pinned SDK package is missing from the Windows feed at $source"
        }
        $destination = Join-Path $Target $Revision
        [void][IO.Directory]::CreateDirectory($destination)
        foreach ($package in Get-ChildItem -LiteralPath $source -Filter "*.$Revision.nupkg" -File) {
            $copy = Join-Path $destination $package.Name
            if (-not (Test-Path -LiteralPath $copy -PathType Leaf)) {
                Copy-Item -LiteralPath $package.FullName -Destination "$copy.tmp"
                Move-Item -LiteralPath "$copy.tmp" -Destination $copy
            }
        }
        Write-Host "Copied any missing SDK $Revision packages into the WSL feed."
        exit 0
    }

    if ($Branch -notmatch '\A[A-Za-z0-9][A-Za-z0-9./_-]*\z' -or $Revision -notmatch '\A[0-9a-f]{40}\z') {
        throw 'Expected a GitHub branch name and a Git commit SHA.'
    }
    $env:GIT_TERMINAL_PROMPT = '0'
    $env:MSBUILDDISABLENODEREUSE = '1'
    Set-Location -LiteralPath $verifyRoot
    if (-not (Test-Path -LiteralPath $checkout)) {
        Invoke-Checked git @('clone', '--single-branch', '--no-tags', '--branch', $Branch, $remote, $checkout)
    }

    foreach ($path in @($checkout, (Join-Path $checkout '.git'))) {
        $directory = Get-Item -LiteralPath $path -Force
        if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Expected a standalone verification checkout at $checkout"
        }
    }
    Set-Location -LiteralPath $checkout
    $origin = Invoke-Checked git @('remote', 'get-url', 'origin')
    if ($origin -ne $remote) { throw "Unexpected origin in $checkout" }
    if (Invoke-Checked git @('status', '--porcelain', '--untracked-files=normal')) {
        throw "The verification checkout has local changes at $checkout"
    }

    Invoke-Checked git @('fetch', '--no-tags', 'origin', "refs/heads/$Branch")
    $fetched = Invoke-Checked git @('rev-parse', 'FETCH_HEAD')
    if ($fetched -ne $Revision) {
        throw "GitHub tip of $Branch is $fetched. Push the WSL commit $Revision before verifying."
    }
    Invoke-Checked git @('switch', '--detach', $fetched)
    Write-Host "Verifying $fetched in $checkout"

    if ($Mode -eq 'catalog-check') {
        if ($Target -notmatch '\A\\\\wsl[.]localhost\\') { throw 'Expected a WSL catalog output path.' }
        Invoke-Checked dotnet @('run', '--project', 'dotnet/Pe.Dev.Cli/Pe.Dev.Cli.csproj', '--no-launch-profile',
            '-p:PeIsolatedBuild=true', '--', 'ops-catalog', '--out', $Target)
        exit 0
    }

    if ($Mode -eq 'build') {
        if (-not $Target) { $Target = 'dotnet/Pe.App/Pe.App.csproj' }
        if (-not $Option) { $Option = 'Debug.R25' }
        if ($Option -notmatch '\A(Debug|Release)[.]R2[3-6]\z') { throw 'Expected a Revit year configuration.' }
    } elseif (-not $Target) {
        throw 'Specify the test project to plan or run.'
    }
    if ($Target -notmatch '\A[A-Za-z0-9_-][A-Za-z0-9_/.-]*\.(csproj|slnx?)\z' -or $Target -match '(?:\A|/)\.\.?/') {
        throw 'Expected a checkout-relative project or solution path using forward slashes.'
    }
    Invoke-Checked git @('ls-files', '--error-unmatch', '--', $Target) | Out-Null

    if ($Mode -eq 'build') {
        Invoke-Checked dotnet @('build', $Target, '-c', $Option, '-p:PeIsolatedBuild=true', '-m:2', '-v:q', '--nologo')
    } else {
        Invoke-Checked dotnet @('tool', 'restore')
        $test = @('tool', 'run', 'pe-revit', '--', 'test', '--project', $Target, '--timeout-seconds', '900', '--json')
        if ($Option) { $test += @('--filter', $Option) }
        $planJson = (Invoke-Checked dotnet ($test + '--plan')) -join [Environment]::NewLine
        Write-Output $planJson
        if ($Mode -eq 'test') {
            $plan = $planJson | ConvertFrom-Json
            if ($plan.result.outcome -ne 'planned') { throw 'The SDK did not produce a runnable test plan.' }
            if ($plan.result.mode -ne 'deterministic' -and
                (Get-Process -Name LockApp, LogonUI -ErrorAction SilentlyContinue)) {
                throw 'The Windows desktop is locked. Unlock it before a Revit-backed test.'
            }
            Invoke-Checked dotnet $test
        }
    }
} finally {
    $lock.Dispose()
}
