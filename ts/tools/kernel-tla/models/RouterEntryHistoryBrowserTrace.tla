---- MODULE RouterEntryHistoryBrowserTrace ----
BrowserTrace == <<
  [kind |-> "init", cursor |-> 2, urls |-> <<0, 0>>, token |-> [id |-> 1, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "push", cursor |-> 3, urls |-> <<0, 0, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "push", cursor |-> 4, urls |-> <<0, 0, 0, 1>>, token |-> [id |-> 3, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "replace", cursor |-> 4, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 3, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "reload", cursor |-> 4, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 3, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "replace", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "reload", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "reject-forward", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "reload", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "forward", cursor |-> 4, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 3, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "push", cursor |-> 4, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 4, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "reject", cursor |-> 4, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 4, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 2, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "forward", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "replace", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "record", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE, lineage |-> [filter |-> 1, selection |-> 0]]],
  [kind |-> "forward", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE, lineage |-> [filter |-> 0, selection |-> 0]]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE, lineage |-> [filter |-> 1, selection |-> 0]]]
>>
====
