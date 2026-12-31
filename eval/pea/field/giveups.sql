SELECT
  last_failed_op AS op,
  last_fault AS code,
  count() AS turns
FROM (
  SELECT
    toString(properties.turn_id) AS turn,
    argMaxIf(coalesce(toString(properties.op), concat('run:', toString(properties.language))), timestamp, {failed}) AS last_failed_op,
    argMaxIf(coalesce(properties.fault_code, properties.failure_class, 'none'), timestamp, {failed}) AS last_fault,
    maxIf(timestamp, {failed}) AS last_bad,
    maxIf(timestamp, properties.outcome = 'succeeded' OR properties.verdict = 'ok') AS last_good
  FROM events
  WHERE timestamp >= toDateTime('{since}')
    AND timestamp < toDateTime('{to}')
    AND event IN ('host_op', 'host_run')
    AND properties.origin_class = 'pea'
    AND notEmpty(toString(properties.turn_id))
    AND properties.install_id IN ({installs})
  GROUP BY turn
  HAVING last_bad > last_good
)
GROUP BY op, code
ORDER BY turns DESC, op
LIMIT 500
