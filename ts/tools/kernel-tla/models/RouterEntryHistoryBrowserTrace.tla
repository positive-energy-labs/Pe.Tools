---- MODULE RouterEntryHistoryBrowserTrace ----
BrowserTrace == <<
  [kind |-> "init", cursor |-> 2, urls |-> <<0, 0>>, token |-> [id |-> 1, claimed |-> TRUE]],
  [kind |-> "push", cursor |-> 3, urls |-> <<0, 0, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "push", cursor |-> 4, urls |-> <<0, 0, 0, 1>>, token |-> [id |-> 3, claimed |-> TRUE]],
  [kind |-> "replace", cursor |-> 4, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 3, claimed |-> TRUE]],
  [kind |-> "reload", cursor |-> 4, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 3, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 0, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "replace", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "reload", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "reject-forward", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "reload", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "forward", cursor |-> 4, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 3, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 1, 0>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "push", cursor |-> 4, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 4, claimed |-> TRUE]],
  [kind |-> "reject", cursor |-> 4, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 4, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 3, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 2, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE]],
  [kind |-> "forward", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE]],
  [kind |-> "replace", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE]],
  [kind |-> "forward", cursor |-> 2, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 1, claimed |-> TRUE]],
  [kind |-> "back", cursor |-> 1, urls |-> <<0, 0, 1, 1>>, token |-> [id |-> 5, claimed |-> TRUE]]
>>
====
