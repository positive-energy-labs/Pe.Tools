SELECT
  toString(toDate(timestamp)) AS day,
  properties.version AS build,
  properties.surface AS surface,
  properties.observed AS observed,
  properties.expected AS expected,
  properties.workaround AS workaround
FROM events
WHERE timestamp >= toDateTime('{since}')
  AND timestamp < toDateTime('{to}')
  AND event = 'agent_feedback'
  AND properties.install_id IN ({installs})
ORDER BY timestamp
LIMIT 500
