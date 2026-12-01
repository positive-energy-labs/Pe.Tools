--------------------------- MODULE PlaceStoreTwoWindows ---------------------------
\* PlaceStore with the second writer (another window, or Pea with no window) changing rows
\* through the host: its edits, moves and closes interleave with the window's acts. The
\* person's own steps are cut to one so the interleavings fit the budget; PlaceStore.cfg runs
\* the window alone with the person's full shape.
EXTENDS PlaceStore
=============================================================================
