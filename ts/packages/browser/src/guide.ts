export const MISPLACED_NEXT =
  "The press happened, but it reached something else. Take a fresh snapshot first, and do not press again until you have seen what changed.";

export const RESULT_NEXT = {
  blocked:
    "Nothing was pressed or typed. Take a fresh snapshot: wait or fill what a disabled control needs, or close what covers it.",
  mismatch:
    "The field does not hold what was asked. If had is above 0, run type again with --replace. If it already was, the page reformats or refuses the value: check it with shot.",
  upload:
    "The input does not hold every file. Some pages take the files and empty the input at once, so check the page with text before uploading again.",
};

const browserSkillName = "use-browser";

export function renderBrowserGuide(command: "pe-browser" | "pea browser" = "pe-browser"): string {
  return `---
name: ${browserSkillName}
description: Operate Chrome, Edge, Helium, or Vivaldi through direct CDP for web portals, file downloads, active-tab collaboration, and UI verification.
---

# Use the browser

Use \`${command}\` in the shell and \`@pe/browser\` in Node/TS scripts. Both speak the Chrome DevTools Protocol (CDP) directly: the verbs below for everyday work, raw \`Domain.method\` calls for the rest.

## 1. Choose the session

- **The person's own browser** (Chrome, Edge, Helium or Vivaldi, with their open tabs and sign-ins). Use it when the work is in a tab they have open or on a site they are signed in to:
  \`\`\`
  ${command} attach
  \`\`\`
  Add \`--browser-kind chrome|edge|helium|vivaldi\` if several allow debugging. If none does, ask the person once to turn on remote debugging at \`chrome://inspect/#remote-debugging\` (\`edge://\` and \`vivaldi://\` have the same page) and click Allow. With \`Pe.Host\` running they click Allow once per browser launch.
- **Pea's own saved profile**, for a portal that should stay signed in:
  \`\`\`
  ${command} launch --visible --persistent
  \`\`\`
  There is one per Windows account, shared by every chat. If its window is already open, this joins it with a session of your own, and other launch flags have no effect.
- **A throwaway browser** without a window, for public sites and checks. Its sign-ins are deleted with it:
  \`\`\`
  ${command} launch
  \`\`\`
- **Pe.Tools pages inside Revit**: \`${command} attach --revit-session REVIT_SESSION_ID\`, for a controlled session started with \`--devtools\`. Never Autodesk's or another add-in's pages.

Each prints a session ID. Keep using yours; the others in \`${command} list\` belong to other chats. A session lasts across commands until you \`stop\` it or its window closes.

## 2. Open, read, act, check

\`\`\`
${command} SESSION open https://example.com          # new tab; prints { target, url, title }
${command} active SESSION                            # the tab the person is looking at
${command} targets SESSION                           # every tab
${command} SESSION snapshot --target TARGET          # controls and headings, with @e1 refs to act on
${command} SESSION text --target TARGET --selector table   # visible text; leave out --selector for the page
${command} SESSION click --target TARGET --ref @e1
${command} SESSION type --target TARGET --ref @e2 --text "Belmont" --replace
${command} SESSION press --target TARGET --key Enter
${command} SESSION upload --target TARGET --selector "input[type=file]" --file "C:\\...\\submittal.pdf"
${command} SESSION download --target TARGET --click-ref @e3 --dir "C:\\...\\Cut Sheets"
${command} SESSION shot --target TARGET --out page.png
\`\`\`

- Point at a control with \`--ref\`, \`--name\` or \`--selector\`.
- Long \`snapshot\` and \`text\` output ends with the \`--from LINE\` that shows the rest. Neither reads embedded frames: a frame from another site has its own target of type \`iframe\`; open any other frame's address in a tab. If \`text\` is empty, look with \`shot\`.
- \`type\` adds to what the field holds; \`--replace\` replaces it. Type a secret with \`--text-file FILE\`, never \`--text\`.
- \`upload\` sets a file input, hidden ones too, and prints the file names it then holds.
- \`download\` returns \`{ path, filename, bytes, url }\`. A link that opens a PDF in a tab downloads nothing: save its address with \`--url URL\`, which uses the tab's sign-in. \`--url\` refuses an address that answers with a page or an error, and says when that means signed out. Run simultaneous downloads in separate tabs. If the browser asks where to save or whether to keep a file, someone must answer in its window.

## 3. When it fails

Exit code \`2\` means the page did not do what you asked, and the JSON says why:
- \`blocked\`: nothing was pressed, but an open popover may have closed. \`reason\` and \`hit\` say what is in the way.
- \`mismatch\`: the field does not hold what you typed. It gives character counts only (\`had\` before, \`typed\`, \`has\` after), never the text. If \`had\` is above 0, use \`--replace\`.
- \`misplaced\`: ${MISPLACED_NEXT}

Exit code \`1\` prints an error that says what to try. The common ones:
- **Session gone**: \`${command} list\`, then attach or launch again.
- **Ref stale or not found**: snapshot again and use the new ref.
- **Signed out, 2FA or CAPTCHA**: \`${command} focus SESSION --target TARGET\`, ask the person to finish in that window, then continue in the same session. Never type a password from chat. A throwaway browser has no window, so use one of the other two.

## 4. Raw CDP and scripts

\`\`\`
${command} help SESSION Page.navigate
${command} SESSION Page.reload --target TARGET --params-file params.json
${command} events SESSION --target TARGET --method Network --duration-ms 30000
\`\`\`
\`--params-stdin\` also works; \`--browser\` sends browser-level commands. In TypeScript, \`openBrowser\` and \`attachBrowser\` give pages with \`send\`, \`evaluate(fn, ...args)\`, \`snapshot()\`, \`text()\`, \`download(trigger, opts)\`, and \`gestures(page)\`.

## 5. Stop

\`${command} stop SESSION\` closes a browser you launched. In the person's browser, or in the saved profile while another chat uses it, it closes only the tabs your session opened.
`;
}
