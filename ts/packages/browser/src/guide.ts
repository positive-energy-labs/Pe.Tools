export const MISPLACED_NEXT =
  "The press happened, but it reached something else. Take a fresh snapshot first, and do not press again until you have seen what changed.";

const browserSkillName = "use-browser";

export function renderBrowserGuide(command: "pe-browser" | "pea browser" = "pe-browser"): string {
  return `---
name: ${browserSkillName}
description: Operate Chrome, Edge, Helium, or Vivaldi through direct CDP for web portals, file downloads, active-tab collaboration, and UI verification.
---

# Use the browser

Use \`${command}\` for shell work and \`@pe/browser\` for typed Node/TS scripts. Both speak direct Chrome DevTools Protocol (CDP) with zero closed action box: ergonomic verbs (\`snapshot\`, \`click\`, \`type\`, \`download\`, \`active\`, \`focus\`) sit right beside raw \`Domain.method\` calls and live \`help SESSION Domain.method\`.

## 1. Choose the right session

- **Collaborate in the user's signed-in daily browser** (Chrome, Edge, Helium, or Vivaldi — sees open Gmail/Procore/ACC tabs, cookies, passwords):
  \`\`\`
  ${command} attach --auto-connect
  \`\`\`
  Pass \`--browser-kind chrome|edge|helium|vivaldi\` if more than one browser has remote debugging enabled. If no \`DevToolsActivePort\` is active, ask the user once to turn on remote debugging (\`chrome://inspect/#remote-debugging\`, \`edge://inspect/#remote-debugging\`, or \`vivaldi://inspect/#remote-debugging\`) and click Allow on the prompt. When \`Pe.Host\` is running, it holds one persistent socket so they only click Allow once per browser launch.
- **Persistent Pea browser profile** (stays signed in across restarts, never prompts, independent of daily Chrome):
  \`\`\`
  ${command} launch --visible --persistent
  \`\`\`
- **Isolated headless browser** (automated checks, scraping, tests):
  \`\`\`
  ${command} launch
  \`\`\`
- **Revit WebView2 session**:
  \`\`\`
  ${command} attach --revit-session REVIT_SESSION_ID
  \`\`\`
  Use the ID of a controlled Revit session started with \`--devtools\`. It reaches only the pages Pe.Tools shows in that Revit, never Autodesk's or another add-in's. Run \`targets\` and act only on the page you were asked about.

Every \`attach\` or \`launch\` returns a new session ID. Keep using the ID you were given: other sessions in \`list\` belong to other chats. Sessions stay alive across CLI commands until the user closes the window or you run \`${command} stop SESSION\`. Check live sessions anytime with \`${command} list\`.

## 2. See what's open, snapshot, act, verify

1. **Find the tab:**
   \`\`\`
   ${command} active SESSION
   ${command} targets SESSION
   \`\`\`
2. **Read the page compactly with \`@e1\` refs:**
   \`\`\`
   ${command} SESSION snapshot --target TARGET
   \`\`\`
   \`snapshot\` prints a compact accessibility outline (\`@e1 button "Download"\`, \`@e2 textbox "Search"\`) and saves the ref map for the next command. A long page ends with the \`--from LINE\` that shows the rest. An embedded frame shows as \`[contents not read]\`: a frame from another site has its own target of type \`iframe\`, and any other frame can be read by opening its address in a tab.
3. **Act with trusted input** (by \`--ref @e1\`, \`--name\`, or \`--selector\`):
   \`\`\`
   ${command} SESSION click --target TARGET --ref @e1
   ${command} SESSION type --target TARGET --ref @e2 --text "Belmont"
   ${command} SESSION press --target TARGET --key Enter
   ${command} SESSION shot --target TARGET --out page.png
   \`\`\`
   Every gesture re-locates the element, scrolls it into view, checks disabled/covered/offscreen, and verifies typed text. Exit code \`2\` means \`blocked\`, \`mismatch\` or \`misplaced\`—inspect the JSON before retrying. \`blocked\`: no control reacted, but an open popover may have closed. \`misplaced\`: ${MISPLACED_NEXT}
4. **Download files deterministically:**
   \`\`\`
   ${command} SESSION download --target TARGET --click-ref @e1 --dir "C:\\Users\\...\\Downloads"
   \`\`\`
   Clicks, waits for the file, moves it from the browser's own download folder to \`--dir\` and returns \`{ path, filename, bytes, url }\`. The person's own downloads stay where they are. Run simultaneous downloads in separate tabs. If the browser asks where to save a file or whether to keep it, someone has to answer in its window.
5. **Human handoff (2FA / SSO / CAPTCHA):**
   Bring the tab forward with \`${command} focus SESSION --target TARGET\`, tell the user what needs their click, and continue in the same session once they finish.

## 3. Raw CDP & typed TypeScript

Every CDP domain, method, and event is available directly:
\`\`\`
${command} help SESSION Page.navigate
${command} SESSION Page.navigate --target TARGET --params-file nav.json
${command} events SESSION --target TARGET --method Network --method Runtime.exceptionThrown --duration-ms 30000
\`\`\`
Use \`--params-file FILE\` or \`--params-stdin\` for structured JSON (especially in PowerShell). Pass \`--browser\` for browser-level CDP commands.

In TypeScript, \`openBrowser\` / \`attachBrowser\` / \`connectCdp\` provide typed \`page.send(...)\`, raw \`page.sendRaw(...)\`, JSON-checked \`page.evaluate(fn, ...args)\`, \`page.snapshot()\`, \`page.download(trigger, opts)\`, and \`gestures(page)\`.

## 4. Clean up what you opened

- Close owned temporary sessions with \`${command} stop SESSION\`.
- On an attached daily browser, \`stop\` closes only the tabs your session created, without closing other chats' tabs, the user's browser or their existing tabs.
`;
}
