# Hydronic Pod

Open `page:@hydronic/pages/sizing`. The Page reads `mep.system.members` and `mep.segment.sizes`, calculates candidate diameters using `pages/sizing/size.mjs`, and keeps the limits and the chosen diameters as the cells `pod.json` declares. The reading and the receipt last while the Page is open. Apply checks the document opening and runs `pages/sizing/Heal.cs` once with `pe.script`. The script checks the current diameters and uses `Transact` to apply the choices together. The Page shows the before and after rows, clears the choices it applied and reads the system again.

Water at 60 °C and commercial steel are the calculation assumptions. The limits are settings: 400 Pa/m and 1.5 m/s until a user, firm or project value in Settings replaces them, and a limit typed on the Page is a draft of the user's value. A chosen diameter is a draft for one pipe in one model. Marked pictures remain owed. See ADR 0045 and ADR 0078.
