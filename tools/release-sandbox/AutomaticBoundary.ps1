function Assert-GateAttempt($requestId,$planId) {
    $id='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z'
    if ($requestId -isnot [string] -or $planId -isnot [string] -or $requestId -cnotmatch $id -or $planId -cnotmatch $id -or $requestId -ceq $planId) {throw 'Expected distinct canonical update IDs'}
}
function AssertAutomaticAdmission($admission,$plan,$config,[long]$candidateLength,[string]$installRoot,[datetime]$watchStarted,$baselineRequestIds,[datetime]$hostStarted,[string]$feed) {
    Assert-GateAttempt $admission.requestId $admission.planId
    $admitted = ([datetime]$admission.admittedAtUtc).ToUniversalTime()
    $observed = ([datetime]$plan.observedAtUtc).ToUniversalTime()
    if ($baselineRequestIds -contains $admission.requestId -or $admitted -lt $watchStarted.ToUniversalTime()) {throw 'Stale prior request is not automatic crossing proof'}
    if ($plan.planId -isnot [string] -or $plan.planId -cne $admission.planId -or $plan.product -ne 'Pe.Tools' -or $plan.installedRoot -ne $installRoot -or $plan.feed -ne $feed -or $observed -lt $hostStarted.ToUniversalTime() -or $observed -gt $admitted) {throw 'Actual admission SDK plan root/feed/identity/time is not bound'}
    AssertCandidate $plan $config $candidateLength
}
