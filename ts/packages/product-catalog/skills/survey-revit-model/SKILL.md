---
name: survey-revit-model
description: Survey what is open or diagnose why something is hidden, missing, or behaving strangely in Revit before touching it. Use when the user asks what is in the model, what is open, selected, loaded, visible, or scheduled, asks for an audit or report, or reports strange Revit behavior. Reads only; ends with evidence and the next move.
finds: what is in the model, rundown, audit, survey, model report, why is it hidden, why can't I see it, missing, strange behavior, slow, why is the model slow, what is loaded, what is visible, investigate
---

# Survey Revit Model

Map what is actually in the live model, in the user's words, leading with any difference between what they expect and what the model shows. For strange behavior, isolate the smallest reproduction (one element, one view) and rule out cheap causes from live state before proposing a fix.

## Method

1. Restate the question in your own words and name the scope: document, view, level, category, or selection.
2. Confirm freshness first: which document is active and whether the session is current.
3. Start wide with the smallest orientation surface (context, catalog, or matrix operations), then zoom into the two or three places that decide the answer.
4. Anchor every finding to the operation or script that produced it and the document or view it came from. A plausible count is not proof.
5. Put broad inventories in an artifact; keep the reply focused on findings and exceptions.

## Visibility causes to check (cheapest first)

View type and template controls, discipline, detail level and display style, phase and phase filter, design options, worksets, category visibility, view filters and overrides, element hide/isolate, temporary modes, crop/scope/section box, plan view range, plan regions and underlay, link visibility/display mode/linked view/load state, imports and point clouds, graphics settings. View collectors report candidate drawn elements, not pixels on screen—use a view capture when rendered pixels matter.

A small question gets a one-sentence answer with its evidence. A full survey or diagnosis reports scope, observed cause/findings, evidence used, what was not inspected, artifacts, and the next move.
