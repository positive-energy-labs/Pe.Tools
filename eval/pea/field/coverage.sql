SELECT
  multiIf(event != 'host_op', event, properties.origin_class = 'pea', 'host_op by Pea', 'host_op by others') AS signal,
  countIf(timestamp >= toDateTime('{to}') - INTERVAL 30 DAY) AS events_30,
  uniqIf(properties.install_id, timestamp >= toDateTime('{to}') - INTERVAL 30 DAY) AS installs_30,
  uniqIf(properties.install_id, timestamp >= toDateTime('{to}') - INTERVAL 7 DAY) AS installs_7,
  count() AS events_90,
  uniq(properties.install_id) AS installs_90,
  countIf(notEmpty(toString(properties.turn_id))) AS with_turn_90,
  toString(max(toDate(timestamp))) AS last_day,
  argMax(properties.version, timestamp) AS last_build
FROM events
WHERE timestamp >= toDateTime('{to}') - INTERVAL 90 DAY
  AND timestamp < toDateTime('{to}')
  AND event IN ('host_op', '$mcp_tool_call', 'refusal_count', 'agent_feedback', 'app_boot')
  AND properties.install_id IN ({installs})
GROUP BY signal
ORDER BY signal
