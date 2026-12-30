---
name: see-the-building
description: Fit, clearance, headroom and clash answers measured against real geometry, links included, Revit running or closed, returned as pictures. Covers a duct or pipe hitting a beam, space above a ceiling, access clearance facing equipment, a clear path between two points.
finds: will it fit, does it fit, clash, hits a beam, in the way, clearance, headroom, above the ceiling, room for, path between, route around, what is around it, show me the clash, picture of the conflict, is that current, structure not loaded, link unloaded
---

# See the building

op:space.query measures the model's solids, the host's and every loaded link's, in feet. It is the door for any question whose answer is a distance, a collision or "what is here". A view capture shows what one view draws and a schedule shows parameters; neither can say a 14 inch duct clears a beam. Read the row once (pe_find key op:space.query): its question field carries a worked example of each kind.

## From the person's words to a question

- "Will a 24x12 fit above the corridor ceiling?" Probe with purpose RoomHeights at a point in the corridor: it answers the ceiling and the slab above it. Then sweep a run of that size down the corridor at a height between the two, with the clearance they need for insulation and hangers.
- "Is my duct hitting anything?" "Does this clear the beam?" Sweep the duct's own centreline at its outside size with clearanceFt 0 and the duct itself in filter.exclusions. Each obstruction names the element, how close it comes and where.
- "What is above this ceiling?" "What does the architect's model have here?" Census of that box. filter.sources ["RevitLink"] keeps to the links.
- "Is there 36 inches in front of the panel?" Corridor with the box of that clearance: it lists every element reaching into it.
- "Find a way from the fan to the louver." Route between the two ports. To place real ducts along it, read skill:@product/skills/place-mep-ducts.
- "What if we drop it 6 inches?" "Can we go up a size?" Ask again at the new height or size. Asking writes nothing to the model.

Points come from the model, never from a picture. Read an element's location curve, connector origin or bounding box with a short script (op:scripting.execute) and level elevations from op:revit.detail.space-status. Coordinates are Revit internal feet. A size in inches is divided by 12: 14 in is 1.167.

## Read the answer before you speak

- asOf now: measured against the model as it stands, edits of a moment ago included. asOf last-capture: the model is not open and the answer comes from what Pe last read, at provenance.observedAt. Say which, with the time, every time. A coworker who moved a beam this morning needs to hear that an answer is from yesterday.
- Sweep verdict: only full-clear is clear and only full-blocked is a hit. sampled-gap and unknown mean part of the surroundings could not be read. Say that; never round it to clear.
- The first question about a part of the building reads it from Revit and can take a minute. Later questions there are quick until the model changes.
- A clearance, height or distance you report is the number the answer returned. Never estimate one.

## When it comes back as a gap

status gap means nothing was measured, and gap.reason says why.

- unloaded-source: a Revit link is not loaded, so nothing in it can be seen and no run can be called clear. Reload it with a script (the link type's Load()) or name the link and let the person reload it, then ask again. If they want an answer without that link, tell them it would leave the link out and give no verdict.
- missing-observation with the model closed: this computer has never read that model. Open it (op:instances.open) and ask again.
- outside-reach with the model closed: the kept capture does not cover that part of the building. Open the model and ask again; with it open Pe reads the missing part itself.
- ambiguous-opening: two copies of the model are open. Pass session from pe_find.
- unsupported-question: the reason names the field to fix.

## Show it

When the answer is a place, give a picture with the words.

- Model open: point Revit at the run and what blocks it (op:revit.context.show-elements boxes a 3D view around them), then capture_view. Or capture_view with focus.elementIds in a view that draws both. These take element ids of the host model; an element inside a link cannot be cropped to.
- Model closed, or the obstruction sits in a link: draw it. A slice at the run's height returns the plan outline of everything in that band as small polygons. Put them in an inline SVG with the run and the obstruction marked, publish it with pe_do({kind: "page", slug, title, html}) and show the PNG it returns.
- A picture taken earlier is in route:captures.list, with when it was taken and of which view.
