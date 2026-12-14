import { FAN_CALC_GUIDE, GUIDE_CALC_READS } from "../calc-read.ts";

function renderDuctsSkill(): string {
  return [
    "---",
    "name: calc-duct-pressure-drop",
    "description: Use for any ductwork airflow question - what a unit (ERV, MUAS, fan coil, AHU) connects or ties into, what it feeds or draws from, which way air flows - and for duct pressure drop, static pressure or required ESP. Reads the fan calc and explains its path ends, blockers and sourced inputs.",
    "---",
    "",
    "# Calculate Duct Pressure Drop",
    "",
    FAN_CALC_GUIDE.summary,
    "",
    "## Find the fan, show its worksheet and explain the calculation",
    ...FAN_CALC_GUIDE.walk.map((step, i) => `${i + 1}. ${step}`),
    "",
    "## Interpreting the worksheet",
    "Connectivity and airflow questions (what a unit ties into, where its air goes, whether two units are connected) are answered by this calc's path ends and legs, which resolve airflow direction from the network. Never answer them from a script over connector Direction or flow-direction flags: those are per-connector labels, not the air's path, and reading them reads the air backwards. Name each unit by its mark or type, and say when a path ends at an open end instead of a unit.",
    "Registered reads use route:reads.value with { read, args }: put target and calc selectors in args and read the result from value; seq and deps say which later change would move it.",
    'Calc and roster reads never edit Work. /fans is the one authority for required static pressure. Required ESP is a computed result, never staged. Stage rated ESP and other fan inputs through route:fans at expectedRevision; the write uses the complete claim. Firm configuration can select a parameter name or writes nowhere (requiredEsp: ""); absent or null inherits the default. Joins cannot be accepted on /fans: follow Fix in /duct-systems and edit that tool\'s Work. Preview first; apply re-derives and refuses a changed seal without clearing edits.',
    "Before planning fan losses, stage route:fans writeIntent.walk { unitId, portIndex } from fans.roster. Send only target and work: { key, revision }, never native arrays or coefficients. Write targets derive from that walk and current fan Work, never from the open Page. System heal scope and fan assignment remain in /duct-systems Work, not fan calculations.",
    "Frame an equipment question as what each component on the walked path does to the air, not which number is right. For each component whose number feeds a calc (flow, pressure, capacity, rating, and a value that cannot be wrong, such as a connection size), get that component's own data: the project cut sheet or submittal first, then a schedule, then the vendor's site. Cite the page.",
    "Read schedules and charts with read_document, image: true and a crop. The text layer drops strike-throughs and revision clouds.",
    "",
    'Worked example, the Snowdon duct-loss shape (page:@snowdon-ducts/pages/tour): explain the pressure budget as straight duct plus fittings plus a VAV allowance. For a teaching illustration, publish it directly with assumed inputs using no Revit document:\n\n    pe_do({kind: "page", slug: "duct-pressure-lesson", title: "Duct pressure budget", html: \'<!doctype html><html><head><title>Duct pressure budget</title><style>body{font:18px system-ui;padding:24px}section{display:flex;gap:12px}article{padding:16px;background:#eee;flex:1}output{font-weight:bold}</style></head><body><h1>Where the pressure goes</h1><p>Illustrative inputs, not a model reading.</p><section><article>120 ft duct<br>0.12 in. wg</article><article>Two elbows<br>0.06 in. wg</article><article>VAV allowance<br>0.25 in. wg</article></section><p>Losses in series add: <output>0.43 in. wg</output>.</p></body></html>\'})\n\nThe result supplies the published Page URL. Replace the assumed values only after an actual model reading. A prose-only explanation or a link to an example without its required document is not delivery.\n',
    "## Evidence for a calc-relevant number",
    "",
    "When two sources disagree on a number that feeds a calc, or the user asks whether the documents were checked, do these in order before you answer:",
    "0. Locate the project folder before anything else. Take the project's distinctive words from the document title. List every drive letter, including mapped network drives and synced shared drives (for example G:/Shared drives/*/), and match folder names only, two or three levels deep on each; never run a deep recursive find over a home or OneDrive folder. A firm keeps one project folder with calcs, submissions and cut sheets in it; a model-sync mirror (ACC, Desktop Connector) holds models, not the design record. A Pe.Tools source checkout and its .artifacts are developer evidence, never project documents.",
    "1. Inventory the project folder once. List every file recursively with its path, extension, size and modified date (one shell command; do not open files yet). Sort them into kinds: design-basis calcs (spreadsheets such as .xlsx with load, ventilation, makeup air or sizing in the name or path), issued documents (ASI, addendum, bulletin, RFI response, revision, CD or permit set), submittals and cut sheets, schedules, and markups or redlines.",
    "2. Rank the sources. The newest issued document for that system wins over older issued sets, and every issued document wins over markups, redlines and drafts. Take the date from the file name first, then the title block, then the modified date. On the winning sheet, a revision cloud or delta marks a change, and a struck-through row or value is deleted: say so instead of quoting it. Name the document you ranked first and why. Before you say a tag is not scheduled, search the text of every page of the winning set for it. Before you quote any schedule row, render that page with read_document, image: true and a crop around the row: the text layer reports a struck row as live.",
    "3. Find the design basis. A scheduled or modeled number came from a calc. Open every design-basis spreadsheet that could hold it (read all tabs with Python, openpyxl with data_only=True, and print the labelled rows), and find the row that produces the number. Cite file, tab and cell, and state the basis in words.",
    "4. Get each component's performance data. For the fan, heater, coil, filter, damper and louver on the walked path, use the project cut sheet or submittal. A file name does not tell you its maker or model: a substitution's submittal often keeps the original basis-of-design name, so open page 1 of every cut sheet and submittal for that component kind before you call one missing or out of date. When that lacks a curve or a rating, fetch the manufacturer's published data yourself: WebSearch for the exact model with submittal, performance or catalog, download the PDF with curl into the product home, and read the curve with read_document, image: true and a crop. Read off the value at the design flow. Never ask the user or a rep for data a public page holds.",
    "5. Check each candidate number against each component's limits (minimum airflow, maximum velocity, available static pressure), and say which candidate the components can actually support.",
    "6. Report one row per component on the walked path (fan, heater or coil, filter, silencer, damper, louver or hood, the duct itself, and each unit the path ends at): its model, the source of its data, its pressure drop or available pressure at the design flow, and its limit. A schedule source is a page you rendered and cropped to that row; a vendor source is a URL you fetched. A cell may stay blank only after you ran a WebSearch for that exact model's data and it came back empty: name the query. A blank with no search behind it means step 4 is not done.",
    "When a sheet input is blank and the model or a document has the value, fill it yourself through the owning Fans or Duct Systems tool's Work with the source cited, then read the calc again. Do not only offer to.",
    "",
    ...FAN_CALC_GUIDE.never.map((rule) => `- ${rule}`),
    "",
  ].join("\n");
}

export const peaGuide = {
  instructions: `Duct pressure drop, static pressure, ESP and airflow/connectivity questions use /fans, the one authority for a fan's required static. Discover it, read fans.roster, then ${GUIDE_CALC_READS.calc} for the named fan port. Read ${GUIDE_CALC_READS.detail} for legs, inputs and provenance, and ${GUIDE_CALC_READS.breakdown} for runs and sections. Follow skill:@product/skills/calc-duct-pressure-drop. Never infer airflow from connector Direction, grep snapshots, elect groups or calculate pressure drop by hand. Name equipment by label, mark, family or type, never by internal ids. Read blockers back with their effect on the total. Required ESP is a result, never staged; an incomplete subtotal is never required ESP. Joins remain Fix in /duct-systems. Questions about pressure drop, ESP, airflow slots, heals, value provenance or comparisons with other calculators are answered from that skill, never general knowledge.`,
  skills: [{ name: "calc-duct-pressure-drop", content: renderDuctsSkill() }],
};
