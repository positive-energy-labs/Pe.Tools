(properties.outcome NOT IN ('succeeded', 'cancelled') AND NOT (properties.outcome = 'incomplete' AND coalesce(toString(properties.action_id), '') = ''))
