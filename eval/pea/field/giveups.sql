SELECT
  last_failed_op AS op,
  last_fault AS code,
  count() AS turns
FROM (
  SELECT
    toString(properties.turn_id) AS turn,
    argMaxIf(properties.op, timestamp, {failed}) AS last_failed_op,
    argMaxIf(coalesce(properties.fault_code, 'none'), timestamp, {failed}) AS last_fault,
    maxIf(timestamp, {failed}) AS last_bad,
    maxIf(timestamp, properties.outcome = 'succeeded') AS last_good
  FROM events
  WHERE timestamp >= toDateTime('{since}')
    AND timestamp < toDateTime('{to}')
    AND event = 'host_op'
    AND properties.origin_class = 'pea'
    AND notEmpty(toString(properties.turn_id))
    AND properties.install_id IN ({installs})
  GROUP BY turn
  HAVING last_bad > last_good
)
GROUP BY op, code
ORDER BY turns DESC, op
LIMIT 500
