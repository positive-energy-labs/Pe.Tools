---
name: use-revit-from-another-computer
description: Let an agent on the person's other computer work in the Revit on this one, over Tailscale. Use when they want Claude, Codex or T3 on a laptop to reach Revit here, or want a colleague let in or shut out.
finds: from my laptop, other computer, another computer, remote, connect my laptop, work from home, Claude on my laptop, Codex, T3, Tailscale, share this machine, sign-in code, let a colleague in, who can connect, stop sharing
---

# Use Revit from another computer

1. Run `pea share on` in your shell. It needs no restart. It answers with `live`, the account that may connect, and the lines to paste.
2. If `live` is false, tell the person what `problem` says. Only they can sign in to Tailscale or change its settings.
3. Give them the one line from `connect` that matches the agent on the other computer. A device signed in to the same Tailscale account needs no code.
4. Say plainly that any program on those devices can now work in Revit here.

Someone else needs a code: `pea share code`, or `pea share code --read-only`. Give them the code and the address. `pea share` lists who has connected. `pea share off` closes it for everyone.

Never turn on Tailscale Funnel for this. It opens the address to the internet, and sharing shuts off when it sees it.
