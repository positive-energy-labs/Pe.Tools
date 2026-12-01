# Starter toolbar Pod

A command input for the Pe tab's tier panels. Installing the Pod assigns nothing. Choose the Page from a panel's gear.

- `page:@starter-toolbar/pages/quick-command`: a command line. Bind "Focus Firm toolbar", "Focus Project toolbar" or "Focus Mine toolbar" to a key in Revit's Keyboard Shortcuts, press it, type two or more letters to filter Revit commands, use Up and Down to choose, and press Enter to run. Escape clears it and hands the keyboard back to the drawing.

The command line is built only from `pe.find`, `<pe-do>` and `[data-pe-focus]`, so each match shows the catalog's own title, icon, availability and receipt.
