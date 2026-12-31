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
      arrayJoin(multiIf(
        event = 'host_op', [concat('op:', toString(properties.op))],
        event = '$mcp_tool_call', [concat('tool:', toString(properties.$mcp_tool_name))],
        arrayDistinct(arrayFilter(key -> notEmpty(key) AND key != 'run:runCsharp' AND NOT startsWith(key, 'cs:Pe.Revit.Scripting.Context.'), arrayConcat(
          [concat('run:', toString(properties.language)), coalesce(toString(properties.member), '')],
          JSONExtract(coalesce(toString(properties.referenced_symbols), '[]'), 'Array(String)'),
          arrayMap(name -> concat('ts:', name), JSONExtract(coalesce(toString(properties.imports), '[]'), 'Array(String)')),
          arrayMap(name -> concat('run:', name), JSONExtract(coalesce(toString(properties.invoked_calls), '[]'), 'Array(String)'))
        )))
      )) AS door,
      coalesce(toString(properties.request_id), toString(uuid)) AS request,
      toString(properties.install_id) AS install,
      min(timestamp) AS at,
      argMax(if(event = '$mcp_tool_call', coalesce(properties.$mcp_is_error, false) = true, {failed}), timestamp) AS bad
    FROM events
    WHERE timestamp >= toDateTime('{to}') - INTERVAL 90 DAY
      AND timestamp < toDateTime('{to}')
      AND (event = '$mcp_tool_call' OR (event IN ('host_op', 'host_run') AND properties.origin_class = 'pea'))
      AND properties.install_id IN ({installs})
    GROUP BY door, request, install
  )
)
GROUP BY door
ORDER BY door
LIMIT 500
