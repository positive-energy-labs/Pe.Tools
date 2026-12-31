SELECT properties.install_id AS id
  FROM events
  WHERE timestamp >= toDateTime('2026-09-01')
    AND timestamp < toDateTime('{to}')
    AND event IN ('host_op', 'host_run', '$mcp_tool_call', 'refusal_count', 'agent_feedback', 'app_boot')
    AND notEmpty(toString(properties.install_id))
  GROUP BY id
  HAVING uniq(toDate(timestamp)) >= 3
    AND countIf(properties.lane = 'dev') = 0
    AND countIf(position(toString(properties.version), '-') > 0) = 0
    AND countIf(properties.windows_user IN ('runneradmin', 'WDAGUtilityAccount')) = 0
    AND countIf(startsWith(lower(toString(properties.windows_user)), 'demo')) = 0
    AND countIf(event = '$mcp_tool_call' OR properties.origin_class = 'pea') > 0
