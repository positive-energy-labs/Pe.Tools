$ErrorActionPreference='Stop'
. "$PSScriptRoot\Boundary.ps1"
. "$PSScriptRoot\AutomaticBoundary.ps1"
$config=@{previousVersion='0.7.47';candidateVersion='0.7.48';files=@(@{role='candidateMsi';sha256=('a'*64)})}
$plan=@{planId='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';product='Pe.Tools';current='0.7.47';latest='0.7.48';available=$true;installedRoot='C:\Product';feed='https://api.github.com/repos/owner/product/releases/latest';observedAtUtc='2026-10-11T17:01:00Z';quiet=$true;msi=@{digest=('sha256:'+('a'*64));size=1234};revits=@();blockers=@();effects=@{close=@();reopen=@();restartYears=@()}}
$admission=@{requestId='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';planId=$plan.planId;admittedAtUtc='2026-10-11T17:01:01Z'}
$watch=[datetime]'2026-10-11T17:00:00Z';$hostStart=[datetime]'2026-10-11T16:57:00Z';$prior=@('cccccccc-cccc-cccc-cccc-cccccccccccc');$rows=@()
function Vector($name,$change,[bool]$accept) {
    $p=$plan | ConvertTo-Json -Depth 8 | ConvertFrom-Json;$a=$admission | ConvertTo-Json | ConvertFrom-Json
    & $change $a $p
    try {AssertAutomaticAdmission $a $p $config 1234 'C:\Product' $watch $prior $hostStart $plan.feed;$accepted=$true;$reason=''} catch {$accepted=$false;$reason=$_.Exception.Message}
    if($accepted -ne $accept){throw "Unexpected vector $name accepted=$accepted expected=$accept $reason"}
    $script:rows+=@{name=$name;accepted=$accepted;expected=$accept;reason=$reason}
}
Vector 'Actual admission may have different planId from observer recheck' {param($a,$p) $p.planId='dddddddd-dddd-dddd-dddd-dddddddddddd';$a.planId=$p.planId} $true
Vector 'Stale historical request' {param($a,$p) $a.requestId=$prior[0]} $false
Vector 'Admission before watch' {param($a,$p) $a.admittedAtUtc='2026-10-11T16:59:59Z'} $false
Vector 'Foreign install root' {param($a,$p) $p.installedRoot='C:\Foreign'} $false
Vector 'Different candidate digest' {param($a,$p) $p.msi.digest='sha256:'+('b'*64)} $false
Vector 'Different candidate size' {param($a,$p) $p.msi.size=1235} $false
Vector 'Different candidate version' {param($a,$p) $p.latest='0.7.20'} $false
Vector 'Different actual plan identity' {param($a,$p) $a.planId='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'} $false
Vector 'Foreign feed' {param($a,$p) $p.feed='https://foreign/feed'} $false
Vector 'Plan predates host incarnation' {param($a,$p) $p.observedAtUtc='2026-10-11T16:56:00Z'} $false
Vector 'Plan after admission' {param($a,$p) $p.observedAtUtc='2026-10-11T17:01:02Z'} $false
Vector 'Revit close effect' {param($a,$p) $p.effects.close=@(@{pid=123})} $false
Vector 'Busy plan' {param($a,$p) $p.quiet=$false} $false

Vector 'Malformed36char UUID' {param($a,$p) $a.requestId='xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'} $false
Vector 'Missing legacy quiet' {param($a,$p) $p.PSObject.Properties.Remove('quiet')} $false
$config.previousVersion=$plan.current='0.7.48'
$config.candidateVersion=$plan.latest='0.7.49'
Vector 'Predecessor fields on new outgoing version' {} $false
foreach ($key in 'quiet','effects','revits') { $plan.Remove($key) }
Vector 'No blockers on current plan' {} $true
Vector 'Blocker present' {param($a,$p) $p.blockers=@('Close Revit to update')} $false
Vector 'Missing blockers' {param($a,$p) $p.PSObject.Properties.Remove('blockers')} $false
Vector 'Null blockers' {param($a,$p) $p.blockers=$null} $false
Vector 'Reused plan ID' {param($a,$p) $a.requestId=$p.planId} $false
Vector 'Noncanonical request' {param($a,$p) $a.requestId=$a.requestId.ToUpperInvariant()} $false
if((Get-Content "$PSScriptRoot\Automatic.ps1" -Raw) -match 'Method Post|Start-Process|update.+apply'){throw 'Ordinary watcher contains lifecycle/update mutation'}
Write-Output "PASS:$($rows.Count) outgoing plan, blocker and admission checks"
foreach ($case in @(
    @{name='nested empty sessions';map=@{map=@{total=1};sources=@{catalog='no Revit'};machine=@{revit=@{sessions=@()}}};accept=$true},
    @{name='nested active session cannot hide behind legacy empty';map=@{map=@{total=1};sources=@{catalog='ok'};machine=@{revit=@{sessions=@(@{pid=123})}};sessions=@()};accept=$false},
    @{name='legacy empty sessions';map=@{map=@{total=1};sources=@{catalog='no Revit'};sessions=@()};accept=$true},
    @{name='missing sessions shape';map=@{map=@{total=1};sources=@{catalog='no Revit'}};accept=$false}
)) {
    $map=$case.map|ConvertTo-Json -Depth 8|ConvertFrom-Json
    try {Assert-GateNoRevitCapabilityMap $map;$accepted=$true} catch {$accepted=$false}
    if($accepted -ne $case.accept){throw ('Unexpected capability map vector: '+$case.name)}
}
Write-Output 'PASS:4 capability map nested/legacy/absent/nonempty session vectors'
