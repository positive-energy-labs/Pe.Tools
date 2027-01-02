---
name: release
description: Carry a version through publication to its real consumer. Trigger on "release", "cut a release", "ship a version", "publish a release", or before any release publication. Not artifact-only packaging; that is `execute`.
argument-hint: "Which version, from which installed baseline, promising what?"
scope: general
---
# Release

Publication is not arrival—a release is done only when the exact shipped bytes reach a real consumer and work through the normal upgrade path.

- Release builds and packaging always run on Blacksmith, never locally (owner ruling 2026-12-07); `execute`'s local-by-default placement does not apply to a release, and `execute` names the route. Take current commands and custody rules from `execute`. Before you build, pin the source, the dependency versions, the old consumer, and the intended outcomes. Build and package from an immutable detached worktree at the pinned SHA—never a live mutable `main` checkout where concurrent edits can invalidate the build. Preserve unrelated work.
- Test the final distributable after every packaging step. Verify its identity, its dependency closure, and its startup outside the checkout. Publish those exact bytes—a rebuild invalidates prior proof.
- Installed copies read the firm's Google Drive, not GitHub. `mise run publish-release` is the only way into that feed; copying files there by hand breaks the order readers rely on.
- Drive the upgrade from old to new through the user's normal upgrade path; a clean install does not prove self-update. Name the bootstrap recovery for a broken old caller.
- Check each affected boundary on its own: admission, handoff, installation, a responsive successor, preserved data, and restoration. Exercise changed background behavior and refusal paths; a spawned process, version string, or installer exit code is not the whole outcome.
- Before field handoff, verify the shared diagnostics export captures logs for the release's engine layout. Read back the published asset's identity and the consumer that actually answers, and stamp every field observation with the exact installed version. Distinguish product failures from proof failures, and contain a broken release through the supported withdrawal or recovery path.
- Close with verified outcomes and `docs` receipts: versions, hashes, what was proven, warnings, and remaining gaps.
