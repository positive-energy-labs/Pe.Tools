SELECT
  days,
  countIf(finds > 0) AS find_turns,
  countIf(finds > 0 AND last_do <= first_find) AS without_do,
  countIf(finds > 0 AND greatest(last_do, last_other) <= first_find) AS without_anything,
  uniqIf(install, finds > 0) AS find_installs,
  countIf(last_bad > toDateTime(0)) AS failed_turns,
  countIf(last_bad > last_good) AS gave_up,
  uniqIf(install, last_bad > last_good) AS gave_up_installs
FROM (
  SELECT
    arrayJoin([30, 90]) AS days,
    toString(properties.turn_id) AS turn,
    any(toString(properties.install_id)) AS install,
    min(timestamp) AS started,
    countIf(properties.$mcp_tool_name = 'find') AS finds,
    minIf(timestamp, properties.$mcp_tool_name = 'find') AS first_find,
    maxIf(timestamp, properties.$mcp_tool_name IN ('run', 'look')) AS last_do,
    maxIf(timestamp, event = 'host_op' OR (event = '$mcp_tool_call' AND properties.$mcp_tool_name NOT IN ('find', 'run', 'look'))) AS last_other,
    maxIf(timestamp, event IN ('host_op', 'host_run') AND {failed}) AS last_bad,
    maxIf(timestamp, properties.outcome = 'succeeded' OR properties.verdict = 'ok') AS last_good
  FROM events
  WHERE timestamp >= toDateTime('{to}') - INTERVAL 90 DAY
    AND timestamp < toDateTime('{to}')
    AND (event = '$mcp_tool_call' OR (event IN ('host_op', 'host_run') AND properties.origin_class = 'pea'))
    AND notEmpty(toString(properties.turn_id))
    AND properties.install_id IN ({installs})
  GROUP BY days, turn
  HAVING started >= toDateTime('{to}') - toIntervalDay(days)
)
GROUP BY days
ORDER BY days
