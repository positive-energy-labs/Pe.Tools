if(
  event = 'host_run',
  properties.verdict NOT IN ('ok', 'cancelled'),
  properties.outcome NOT IN ('succeeded', 'cancelled') AND NOT (properties.outcome = 'incomplete' AND coalesce(toString(properties.action_id), '') = '')
)
