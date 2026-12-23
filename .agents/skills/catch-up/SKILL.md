---
name: catch-up
description: Bring the user back into a thread they have forgotten, and say whether its work still matters. Trigger on "catch up", "catch me up", "catch me up on", "where were we", "what was this thread", "remind me what this is", "is this still relevant", or "what should I be doing here". Not for measuring how past sessions went; that is `retro`.
argument-hint: "Nothing, or the thread to catch up on"
scope: general
---
# Catch up

The user has forgotten this thread. Get them back into it in one short message, or tell them it is no longer worth their time.

**Change nothing.** Look, then answer. Closing, cleaning up and carrying on all wait for their reply.

## Look first

What this thread remembers is out of date. Check it against what is true now:

- **Why it started.** Reread the user's first messages here, not your own summary of them.
- **What landed since.** Fetch, then read the default branch's history for the files, features and decisions this work touches. Did something else fix the problem, delete the code or decide against it?
- **Who else is on it.** Look for other threads, branches and open work with the same goal.
- **What really exists.** Is this thread's work landed, committed on a branch, or only edited? Is anything it started still running? Does what it called finished still hold?

## Then answer

1. **Why this exists.** The problem, told to someone who has never heard of it.
2. **Does it still matter?** Say **continue**, **change** or **drop**, and the evidence that decided it. If nothing you found settles it, say so and continue.
3. **Where it is.** What works now, what does not, and the one or two technical facts that shape what happens next: name the real part and how it behaves.
4. **What to do now.** One thing, with your recommendation. For a drop, list what you would close or delete once they agree.

Leave out the history of the thread, the order you did things in, and every question that is already settled.
