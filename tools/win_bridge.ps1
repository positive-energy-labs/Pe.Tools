$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:GIT_TERMINAL_PROMPT = '0'
$request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
if ($request.id -notmatch '\A[0-9a-f]{32}\z' -or $request.sha -notmatch '\A[0-9a-f]{40}\z') {
    throw 'Invalid Windows verification ID or commit.'
}
$root = Join-Path $env:USERPROFILE 'source\verify'
$clone = Join-Path $root 'Pe.Tools'
$run = Join-Path $clone ".artifacts\win\$($request.id)"
$checkout = Join-Path $run 'checkout'
$sha = $request.sha

function Git-Checked {
    & git @args
    if ($LASTEXITCODE -ne 0) { throw "Git exited with code $LASTEXITCODE." }
}

function Assert-LocalDirectory($path) {
    $directory = Get-Item -LiteralPath $path -Force
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a local directory at $path"
    }
}

[void][IO.Directory]::CreateDirectory($root)
Assert-LocalDirectory $root
if (!(Test-Path -LiteralPath $clone)) {
    Git-Checked clone --no-tags -- $request.origin $clone
}
Assert-LocalDirectory $clone
Assert-LocalDirectory (Join-Path $clone '.git')
Set-Location -LiteralPath $clone
if ((Git-Checked remote get-url origin) -ne $request.origin) { throw 'Unexpected verification origin.' }
if (Git-Checked status --porcelain --untracked-files=normal) { throw 'Verification clone has local changes.' }
if ($request.phase -eq 'prepare') {
    [void][IO.Directory]::CreateDirectory($run)
    Assert-LocalDirectory (Join-Path $clone '.artifacts')
    Assert-LocalDirectory (Split-Path -Parent $run)
    Assert-LocalDirectory $run
    git rev-parse --verify --quiet "$sha^{commit}" | Out-Null
    if ($LASTEXITCODE -eq 0) { exit 0 }
    git fetch --no-tags --no-write-fetch-head origin $sha
    if ($LASTEXITCODE -ne 0) { exit 44 }
    exit 0
}

if ($request.bundleRef) {
    if ($request.bundleRef -notmatch '\Arefs/pe-win/[0-9a-f]{32}\z') { throw 'Invalid bundle ref.' }
    $file = Join-Path $run 'input.bundle'
    try {
        $heads = Git-Checked bundle list-heads $file $request.bundleRef
        if ($heads -cne "$sha $($request.bundleRef)") { throw 'Bundle does not advertise the requested SHA.' }
        Git-Checked fetch --no-tags --no-write-fetch-head $file $request.bundleRef
    } finally {
        Remove-Item -LiteralPath $file
    }
}

# Per-run Git worktrees share clone objects without racing over HEAD or requiring
# another desk lock. Their build outputs and receipts stay under the run directory.
Git-Checked -c "core.hooksPath=$run" worktree add --detach $checkout $sha
Set-Location -LiteralPath $checkout
if ((Git-Checked rev-parse HEAD) -cne $sha -or (Git-Checked status --porcelain)) {
    throw 'Expected a clean checkout at the exact requested commit.'
}
$request | ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $run 'request.json')
$runner = Join-Path $run 'runner.py'
$python = (Get-Command python.exe -CommandType Application).Source

# The service desktop cannot run a headed SDK test. The runner first obtains
# the SDK test plan there, and requests interactive dispatch only for Revit.
& $python -u $runner $run
if ($LASTEXITCODE -ne 42 -or !(Test-Path -LiteralPath (Join-Path $run 'interactive.required'))) { exit $LASTEXITCODE }

$offset = (Get-Item -LiteralPath (Join-Path $run "output.log")).Length
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$task = "PeToolsVerify-$($request.id)"
$taskArgs = '-u "{0}" "{1}" --interactive' -f $runner, $run
$action = New-ScheduledTaskAction -Execute $python -Argument $taskArgs -WorkingDirectory $checkout
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings | Out-Null
try {
    Start-ScheduledTask -TaskName $task
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $started = Join-Path $run 'interactive.started'
    $result = Join-Path $run 'result.json'
    while (!(Test-Path -LiteralPath $started)) {
        if ([DateTime]::UtcNow -gt $deadline) {
            throw 'Display blocked or unavailable: the SSH account has no usable interactive Windows session.'
        }
        Start-Sleep -Milliseconds 250
    }
    $log = Join-Path $run 'output.log'
    $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
    try {
        $reader = [IO.StreamReader]::new($stream)
        $reader.BaseStream.Seek($offset, [IO.SeekOrigin]::Begin) | Out-Null
        while (!(Test-Path -LiteralPath $result) -and (Get-ScheduledTask -TaskName $task).State -eq 'Running') {
            [Console]::Write($reader.ReadToEnd())
            Start-Sleep -Milliseconds 250
        }
        [Console]::Write($reader.ReadToEnd())
    } finally {
        $stream.Dispose()
    }
    if (!(Test-Path -LiteralPath $result)) { throw 'Interactive verification exited without a receipt.' }
    exit (Get-Content -Raw -LiteralPath $result | ConvertFrom-Json).exitCode
} finally {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
