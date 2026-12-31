SELECT
  if(event = 'refusal_count', properties.reason_code, coalesce(properties.fault_code, properties.failure_class, 'none')) AS code,
  sumIf(coalesce(toFloat(properties.count), 1), timestamp >= toDateTime('{to}') - INTERVAL 30 DAY) AS count_30,
  uniqIf(properties.install_id, timestamp >= toDateTime('{to}') - INTERVAL 30 DAY) AS installs_30,
  sum(coalesce(toFloat(properties.count), 1)) AS count_90,
  uniq(properties.install_id) AS installs_90,
  sumIf(coalesce(toFloat(properties.count), 1), properties.origin_class = 'pea' AND timestamp >= toDateTime('{to}') - INTERVAL 30 DAY) AS pea_30,
  sumIf(coalesce(toFloat(properties.count), 1), properties.origin_class = 'pea') AS pea_90,
  argMaxIf(coalesce(toString(properties.next), ''), timestamp, event = 'refusal_count' AND notEmpty(coalesce(toString(properties.origin_class), ''))) AS next
FROM events
WHERE timestamp >= toDateTime('{to}') - INTERVAL 90 DAY
  AND timestamp < toDateTime('{to}')
  AND (
    event = 'refusal_count'
    OR (event = 'host_op' AND properties.origin_class = 'pea' AND {failed})
    OR (event = 'host_run' AND properties.origin_class = 'pea' AND properties.verdict NOT IN ('ok', 'cancelled', 'refused'))
  )
  AND properties.install_id IN ({installs})
GROUP BY code
ORDER BY code
LIMIT 500
