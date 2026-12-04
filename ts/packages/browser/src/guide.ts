export const browserSkillName = "use-browser";

/** The operator guide for both CLI entry points. No browser connection required. */
export function renderBrowserGuide(command: "pe-browser" | "pea browser" = "pe-browser"): string {
  return `---
name: ${browserSkillName}
description: Operate and inspect Chrome through Pea browser CDP for web tasks, rendered UI verification, network diagnosis, and browser regressions. Use for browser navigation, forms, screenshots, gestures, or observing a web app.
---

# Use the browser

Use ${command} for shell work and @pe/browser for typed Node programs. The same session and page contracts back both. Start with ${command} --help; ${command} guide prints this guide without starting a browser or host. Method signatures belong to ${command} help SESSION Domain.method, which reports its schema provenance. A bundled-reference marked unverified is a reference, not evidence that this Chrome supports every method. Raw CDP remains available for commands beyond the pinned types.

## Choose what answers the question

Read DOM or Accessibility for content, labels, controls, and state. Use a screenshot for geometry, overlays, canvas, images, or what a person actually sees; open the captured image before making visual claims. Inspect Network for requests, responses, and bodies; Runtime for console messages and exceptions. A blank-looking page needs these observations before a diagnosis. Derive element identities from data rather than pixels.

The hot path is locate, trusted input, independent read-back. Inspect the intended control and its current state; act with a gesture (below), which locates and hit-tests it on every call; then read the resulting DOM, selected values, navigation, or response. A successful CDP return proves dispatch, not the user's outcome. For a form submission, check a confirmation or durable result before submitting again. Read-only inspection usually needs fewer actions than clicking through everything.

Wait for a bounded observable condition: a target control, application state, matching response, or navigation event. Subscribe before acting when an event could race the action. Do not insert arbitrary sleeps. A timeout or abort with outcome unknown means Chrome may have acted. Inspect current state and the request journal before retrying a mutation. Navigation destroys evaluation contexts; inspect the new page before deciding whether work remains.

## Start and target explicitly

    ${command} launch
    ${command} targets SESSION
    ${command} help SESSION Page.navigate
    ${command} SESSION Page.navigate --target TARGET --params-file navigate.json
    ${command} status SESSION
    ${command} stop SESSION

navigate.json contains {"url":"https://example.com"}. Use the returned session and target ids, and keep them explicit on subsequent commands. Re-enumerate targets after tabs change. --params-file FILE or --params-stdin carries structured JSON safely, especially in PowerShell; avoid embedding JSON in shell arguments. --home DIR isolates receipts; repeat the same --home DIR on every command for that session. --browser is privileged browser-level raw CDP, with effects outside a single page lease.

Launch defaults to headless with a private temporary profile. Drive and measure headless: it has no OS window, so nothing on the owner's screen can cover it, and it keeps drawing frames and running timers at full rate. Use --visible when a person needs to watch. A visible window keeps drawing when covered or off-screen, but stops when minimized, and the owner can resize or close it. Record the mode with any timing measurement. --viewport WxH (default 1600x900) sizes the real window so innerWidth and innerHeight match at launch. An Emulation device-metrics override lifts when its client disconnects and causes the page to relayout.

Use ${command} launch --app URL --viewport 960x680 to open a visible installed Chrome app window. The page needs a web manifest with "display_override": ["window-controls-overlay"]. Use the returned targetId for gestures and page calls. To read the titlebar, evaluate navigator.windowControlsOverlay.visible and navigator.windowControlsOverlay.getTitlebarAreaRect(). Chrome without the experimental PWA commands reports PwaDomainUnavailable.

To resize the app for a breakpoint, use the following raw calls with JSON parameters in a file or on stdin.

1. Call Runtime.evaluate --target TARGET with {"expression":"[innerWidth, innerHeight]","returnByValue":true}.
2. Call Browser.getWindowForTarget --browser with {"targetId":"TARGET"}. Add desired inner size minus measured inner size to the reported outer bounds for each axis.
3. Call Browser.setWindowBounds --browser with {"windowId":ID,"bounds":{"width":OUTER_WIDTH,"height":OUTER_HEIGHT}} using the calculated numbers. Read the inner size again and correct any remaining difference.

An explicit --profile DIR retains a dedicated automation profile and its sign-in state. Retain it only when the task calls for persistence. Attaching to daily Chrome requires the person's consent through Chrome's remote-debugging UI; the agent cannot approve that prompt. Google sign-in remains a manual human step. Do not clone a daily profile or extract credentials to work around consent or sign-in.

    ${command} attach --revit-session REVIT_SESSION_ID

Use the SDK session ID from a controlled Revit dev session started with --devtools. Attach checks that one listener owns the recorded port and that the listener is an msedgewebview2.exe descendant of that Revit process. Every WebView2 in that process receives the same debugging-port argument. Run targets with the returned browser session ID, inspect the URLs, and select the target ID for the intended surface.

## Typed evaluation and trusted gestures

For repeated inspection, write a short typed program with @pe/browser. Both BrowserPage and CdpClient support evaluate(fn, ...args). The callback executes in Chrome, so it must be self-contained. Pass Node values as explicit arguments; closures are not transferred. The awaited result and arguments must be plain JSON, including named DTOs and arrays. Return null for absent values, not undefined.

    const state = await page.evaluate((selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      return { text: node.textContent, disabled: node.matches(":disabled") };
    }, "button[type=submit]");

Evaluation rejects unsupported values such as functions, bigint, non-finite numbers, cycles, accessors, class instances, and sparse arrays. Local argument failures are not-sent. Callback/result failures have unknown outcome because the callback may already have acted. Read the original error, data.phase, and data.path; evaluation never retries automatically. Raw Runtime.evaluate remains available when a protocol-specific expression or remote object is needed.

For clicks and typing, use gestures(page) from @pe/browser, or the CLI verbs:

    const g = gestures(page, { trace: "run/gestures.jsonl" });
    await g.click({ role: "button", name: "Save" });
    await g.type({ name: "Search" }, "Duct");
    await g.press("Enter");
    ${command} SESSION click --target TARGET --name Save [--role button] [--within CSS]
    ${command} SESSION type --target TARGET --selector "input[name=q]" --text Duct
    ${command} SESSION press --target TARGET --key Ctrl+a
    ${command} SESSION shot --target TARGET --out page.png

A target is { role?, name, within? } (name is exact text, aria-label, label or placeholder, or a RegExp) or a CSS selector. Every call re-locates it, scrolls it into view, checks disabled and aria-disabled, and hit-tests the press point; it never presses a disabled, covered, absent or offscreen control. type also requires focus inside the target and reads the value back. The result is done, blocked with a reason, or mismatch with wanted and got; the CLI exits 2 for the last two. A blocked or mismatched gesture is a product observation: record it, and do not route around it with raw Input, element.click() or a forced value.

Raw Input remains for what gestures do not cover. Input coordinates are CSS pixels relative to the viewport, including in an iframe; re-read geometry after scrolling. For wheel input, locate the intended scroll container and dispatch mouseWheel with x, y, deltaX, deltaY. Read its scroll position or visible content afterward. For a drag, press with button left and buttons 1, move through bounded viewport points with buttons 1, then release with buttons 0. Ensure release in cleanup if interrupted. A synthetic element.click() can bypass the native input path; use trusted Input for UI behavior claims and when synthetic input silently does nothing.

## Observe failures and keep the observer alive

    ${command} events SESSION --target TARGET --method Runtime.exceptionThrown --method Network --duration-ms 30000

Start observing before acting. Wait for the JSON record with kind "ready", then perform the action in another client. The target has one actor lease and can have multiple independent observers. Each --method matches an exact event name or a dot-delimited prefix such as Network. Every requested domain must enable successfully. A bad target or failed enable produces a JSON error on stderr and exit code 1. With no filters the observer forwards events available on its CDP session without enabling extra domains.

The stream starts with { "kind": "ready", "targetId": "TARGET" }. Event records have kind "event", targetId, method, and params. The final record has kind "end", targetId, and reason "timeout", "target-closed", "connection-lost", or "stopped". Ctrl+C requests "stopped". A connection-lost record also has outcome "unknown". Inspect the destination before deciding whether to retry an action.

In TypeScript, await session.observe({ targetId, methods, durationMs }, onRecord), act after readiness, then await observer.ended or call observer.close(). For response bodies, use page.subscribe on the actor connection and enable Network there. Buffered bodies and request IDs belong to the CDP session that received them.

Watch Runtime.exceptionThrown and Network.loadingFailed alongside the success events that answer the task. Otherwise silence can hide an exception or failed request. Add Runtime.consoleAPICalled when console output matters. Filter subscriptions to events you will act on, correlate requests by id, and give waits a deadline. No harness-specific Monitor tool is required.

## Release what this task acquired

A page actor lease is exclusive across clients of the same session. Use another target for concurrent commands. Release pages before session.disconnect() to leave their tabs available for the next client. Disconnect ends this client's connection.

Use browser.close() to end an owned session. Attached cleanup closes only tabs this library created and disconnects; release borrowed tabs instead of closing them. Raw CDP is privileged, so custody is not a security sandbox. After CLI stop, list excludes the closed session and status SESSION reports SessionClosed. Preserve user tabs and any explicitly retained session; report its id and why it remains.

Owned app sessions uninstall their app on stop. If uninstall fails, the keeper still closes Chrome and records the error under appCleanup in terminal.json. Use a temporary profile unless you need to retain sign-in state.

Put observer disposal, page release, and session/browser cleanup in finally. A Node readline driver must also close its interface and pause input in finally when it owns stdin. An open input handle can keep the driver alive after browser cleanup; inspect handles before calling that a browser leak.

## Guard a concrete product bug

When fixing repo-owned browser behavior, reproduce the reported bug with fixed local inputs and the actual rendered control. Use a typed callback program to locate and read state, trusted gestures to trigger the failure, and an independent read-back to assert the meaningful invariant. Calibrate the guard against the broken behavior, then restore the fix and run it again. Put the bounded regression in the required product gate. Do not add hypothetical cases or replace a real control with injected success state. A fixture browser check proves that route's behavior; it does not prove Revit mutation or installed operation.

Method lineage: the sense/act/read-back loop, separate action and observation channels, live protocol discovery, and explicit cleanup adapt [chrome-agent's agent guide](https://github.com/captivus/chrome-agent/blob/ab3f3be6ef4c3be85546bf84aa8282b98456b97b/AGENTS.md) and its bundled guide command. Pea's leases, JSON evaluation, custody, and cleanup contracts above govern this implementation.
`;
}
