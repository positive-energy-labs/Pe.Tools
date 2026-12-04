function Read-GateUpdateReceipt($Envelope, [string]$RequestId, [string]$PlanId) {
    if (!$Envelope) { return }
    $result = $Envelope.result
    $response = $result.response
    if (!$response -and @($Envelope.diagnostics | Where-Object code -eq 'op.unknown-request').Count) { return }
    $receipt = $response.result
    if ($result.requestId -cne $RequestId -or $response.requestId -cne $RequestId -or
        $response.key -cne 'update.apply' -or $receipt.requestId -cne $RequestId -or
        $receipt.planId -cne $PlanId -or $receipt.state -cne $result.state -or
        $receipt.state -cnotin 'running','ok','failed','refused','abandoned','timed-out','unchanged') {
        throw 'SDK update receipt does not match the admitted request and plan.'
    }
    return $receipt
}
