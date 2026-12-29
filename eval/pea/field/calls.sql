SELECT
  door,
  countIf(recent) AS calls_30,
  countIf(recent AND bad) AS failed_30,
  arraySort(groupUniqArrayIf(who, recent)) AS who_30,
  count() AS calls_90,
  countIf(bad) AS failed_90,
  arraySort(groupUniqArray(who)) AS who_90
FROM (
  SELECT
    door,
    at >= toDateTime('{to}') - INTERVAL 30 DAY AS recent,
    bad,
    dense_rank() OVER (ORDER BY install) AS who
  FROM (
    SELECT
      arrayJoin(if(
        event = 'host_op',
        [concat('op:', toString(properties.op))],
        arrayFilter(key -> notEmpty(key), [
          concat('tool:', toString(properties.$mcp_tool_name)),
          if(
            startsWith(coalesce(toString(properties.capability_key), ''), 'op:') AND properties.$mcp_tool_name = 'pe_do',
            '',
            coalesce(toString(properties.capability_key), '')
          )
        ])
      )) AS door,
      coalesce(toString(properties.request_id), toString(uuid)) AS request,
      toString(properties.install_id) AS install,
      min(timestamp) AS at,
      argMax(if(event = 'host_op', {failed}, coalesce(properties.$mcp_is_error, false) = true), timestamp) AS bad
    FROM events
    WHERE timestamp >= toDateTime('{to}') - INTERVAL 90 DAY
      AND timestamp < toDateTime('{to}')
      AND (event = '$mcp_tool_call' OR (event = 'host_op' AND properties.origin_class = 'pea'))
      AND properties.install_id IN ({installs})
    GROUP BY door, request, install
  )
)
GROUP BY door
ORDER BY door
LIMIT 500
