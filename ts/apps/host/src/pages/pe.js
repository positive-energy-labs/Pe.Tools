/* pe.js — a page's doors into Revit. One script tag, one global:
 *
 *   <script src="/pages/pe.js"></script>
 *   await pe.target();                                   // the document of this Page's address: { title, kind }, or null
 *   await pe.find("show elements");                      // ranked capabilities and source status
 *   await pe.read("revit.context.summary");              // run a read on the Page's document; the answer is the op's response
 *   const expectedDocument = await pe.documentAct();    // capture before reading or preparing inputs for this opening
 *   await pe.do("revit.context.show-elements", { elementIds: [1234] }, expectedDocument);
 *   await pe.script("./checks/census.csx", { input: { level: "L2" }, expectedDocument });
 *   // Bare paths and leading / resolve from the Pod root; ./ and ../ resolve beside the Page's index.html.
 *   await pe.do("script:@sample-pod/src/Census.cs", {}, expectedDocument);  // the same call by key
 *   const k = await pe.state({ reduce, base, render, describe }); // one shared event log
 *   // Declare agent events in HTML: <script type="application/json" id="pe-agent">{"verdict":"passed and explanation"}</script>
 *   await pe.picture([1234], { expectedDocument });     // lens then view-image: { url, sha, at, viewId, viewName, registration }
 *   await pe.reading("checks/census.csx", run);          // one reading: { source, at, rows } with rows = what `run()` answered
 *   await pe.diff({ script: "./heals/taps.csx", expectedDocument }, ["Mark"]);
 *
 * `find`, `read` and `do` are the same words and keys as Pea's `pe_find`, `pe_read` and `pe_do`. The host knows which
 * page is calling from the page's own path (`pe.page` is the key it minted) and which document from the Page's
 * address: the document segment in its URL, the document the app's top bar shows for it (ADR 0062). `pe.doc` is that key, or
 * null for a Page opened on no document; the host takes every door's document from this document's load. A Page acts as Pea does; the receipt names the
 * Page and the document. Anything the host refuses is thrown with the host's words: shown across the top of the page
 * when it stands alone, and posted to the app when it is framed there.
 *
 * The host refuses a browser request that does not name the runtime that served the page. Every door here names
 * it; a page's own request to its host goes through `pe.fetch(url, init)` (same signature as `fetch`).
 */
(() => {
  // The serving host writes its request markers here, so the page names the runtime that
  // served it, like the web app's `hostFetch`: a host that later takes over the port refuses this copy.
  const RUNTIME = /*pe:runtime*/ null;
  if (!RUNTIME) throw new Error("pe.js was not served by a Pe host; load it from /pages/pe.js");
  const pe = {
    /** The page's slug, from its URL. */
    slug: (location.pathname.match(/^\/pages\/([^/]+)/) || [])[1] || "",
    /** The page key the host minted into `<meta name="pe-page">`: `page:@pages/<slug>` or `page:@<pod>/pages/<page>`. */
    page:
      (typeof document !== "undefined" &&
        document.querySelector?.('meta[name="pe-page"]')?.getAttribute("content")) ||
      null,
    /** The whole record of the last script run: `{ status, diagnostics, output, artifacts, data, … }`. */
    lastRun: null,
  };
  /** The document key of this Page's address (the target in its URL), or null for a Page opened on no document; the host takes every door's document from this document's load, never from a request. */
  const target = new URLSearchParams(location.search).get("target");
  Object.defineProperty(pe, "doc", { value: target, enumerable: true });
  const pageInput = (body) => ({
    params: { slug: pe.slug },
    ...(body === undefined ? {} : { body }),
  });
  /** A door request names no document: the host takes it from this document's load (ADR 0062 rule 7). */
  const doorInput = pageInput;
  /**
   * This document's load, which the host minted when it served it (ADR 0062 rule 7). A sandboxed Page sends no
   * Referer and no cookie, so the load is how the host knows the request is this Page's; every request carries it.
   */
  const LOAD =
    (typeof document !== "undefined" &&
      document.querySelector?.('meta[name="pe-page-load"]')?.getAttribute("content")) ||
    null;
  /**
   * `fetch` for this page's own paths (`/pages/<slug>/...`), naming its runtime and load; the host refuses a
   * browser request without them, and refuses this page's load on any other path (ADR 0062 rule 3).
   */
  pe.fetch = (input, init = {}) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      location.href,
    );
    if (url.origin !== location.origin) return fetch(input, init);
    const h = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    h.set(RUNTIME.header, RUNTIME.service);
    if (LOAD) h.set(RUNTIME.load.header, LOAD);
    return fetch(input, { ...init, headers: h });
  };
  const client = /*pe:client*/ null;
  // The Host projects the view's surface when it mints the load. Strip popovers and pane focus
  // read this marker; Page requests themselves carry the load.
  const nativeView =
    typeof document === "undefined"
      ? null
      : document.querySelector?.('meta[name="pe-native-view"]');
  const nativeSurface = nativeView?.getAttribute("data-surface");
  // EventSource cannot send headers: the runtime rides the query, as the web app's `runtimeStreamUrl` does.
  const streamUrl = (path) => {
    const url = new URL(path, location.href);
    url.searchParams.set(RUNTIME.query, RUNTIME.service);
    if (LOAD) url.searchParams.set(RUNTIME.load.query, LOAD);
    return url.href;
  };
  /** One line across the top of the page in the host's words; an empty message hides it. */
  const line = (id, role, background, message) => {
    if (typeof document === "undefined" || !document.body) return;
    let note = document.getElementById(id);
    if (!note) {
      if (!message) return;
      note = document.createElement("div");
      note.id = id;
      note.setAttribute("role", role);
      note.style.cssText = `position:sticky;top:0;z-index:2147483647;padding:8px 12px;background:${background};color:#fff;font:13px/1.4 system-ui,sans-serif;white-space:pre-wrap`;
      document.body.prepend(note);
    }
    note.textContent = message;
    note.hidden = !message;
  };
  /**
   * The host's refusal, word for word; the latest one. Framed in the app (ADR 0062, the Page frame
   * contract), the Page posts it to the app, which shows it beside the Page's document; standing
   * alone, it draws one banner across the top. The serving URL gives the app origin even when the
   * Page's own origin is opaque.
   */
  const framed = typeof window !== "undefined" && !!window.parent && window.parent !== window;
  const banner = (message, refusal) => {
    if (!framed) return line("pe-refusal", "alert", "#7f1d1d", message);
    if (!message) return;
    window.parent.postMessage(
      {
        pe: "page",
        kind: "refusal",
        code: refusal?.code ?? "page.refused",
        door: refusal?.door ?? location.pathname,
        reason: message,
        ...(refusal?.remedy ? { remedy: refusal.remedy } : {}),
      },
      new URL(location.href).origin,
    );
  };
  /**
   * Reads retry transport failures and Pod discovery that outlasts its budget (503 with the code
   * `pod.discovery.exceeded`). A lost connection is not a final reading.
   * So `send` is sent again after 1 s, 2 s, 5 s, then every 10 s for as long as the page is open, and the page says
   * what it is waiting for in the host's words. Every other answer comes back as it is, at once: a refusal, a 4xx
   * and any other 503 are never asked twice. Every read goes through here (target, state, its text publish, `pe.find`,
   * `pe.read`, `pe.do` read probes, receipt polls, and a scratch Page's own source); Page code never loops. This is the sole read retry owner, including
   * fire's catch-up after a committed append. An act (append, `pe.do` mutation, `pe.script`) is never sent twice.
   */
  const DISCOVERY_WAITS = [1000, 2000, 5000];
  let waiting = 0;
  const transportFailure = (error) => error?.name === "TypeError" || error?.name === "NetworkError";
  const whenDiscovered = async (send) => {
    let pending = false;
    try {
      for (let tries = 0; ; tries++) {
        let r, message;
        try {
          const sent = await send();
          // Headers can arrive and the body still be lost, so the body is read here, inside the retry.
          r = new Response(
            [101, 204, 205, 304].includes(sent.status) ? null : await sent.arrayBuffer(),
            sent,
          );
        } catch (error) {
          if (!transportFailure(error) || stopped) throw error;
          message = `waiting for the host connection: ${error.message}`;
        }
        if (r) {
          const late =
            r.status === 503
              ? await r
                  .clone()
                  .json()
                  .catch(() => null)
              : null;
          const expiry = late?.error && typeof late.error === "object" ? late.error : late;
          if (expiry?.code !== "pod.discovery.exceeded" || stopped) return r;
          message = `waiting for the Pods folder: ${expiry.message}`;
        }
        if (!pending) {
          pending = true;
          waiting++;
        }
        line("pe-waiting", "status", "#374151", message);
        await new Promise((ok) => setTimeout(ok, DISCOVERY_WAITS[tries] ?? 10000));
      }
    } finally {
      if (pending && --waiting === 0) line("pe-waiting", "status", "#374151", "");
    }
  };
  // A lost act response proves neither success nor failure. Keep its browser words and never resend it.
  const sendAct = async (send) => {
    try {
      return await send();
    } catch (cause) {
      if (!transportFailure(cause)) throw cause;
      const error = new Error(`Action outcome is unknown: ${cause.message}`, { cause });
      banner(error.message);
      throw error;
    }
  };
  /**
   * The host's own refusal, word for word, is the error message. A door refusal (`refusal.code`, e.g. `stale-fence`)
   * or a target that names no one open document (`resolution`, `choose: ambiguous`) is also shown and carried on the
   * error as `code`, `refusal` and `resolution`.
   */
  const fail = async (r, body) => {
    const b = body === undefined ? await r.text().catch(() => "") : body;
    let m = typeof b === "string" ? b : "";
    let j = null;
    try {
      j = typeof b === "string" ? JSON.parse(b) : b;
      if (j.error && typeof j.error === "object")
        j = { ...j.error.details, message: j.error.message };
      m = j.message || j.error || j.title || m;
    } catch {}
    const issue = j?.issues?.[0] ?? j?.evidence?.issues?.[0];
    // Only a typed refusal (a door refusal, a target resolution, or an issue with a code) is the host's words alone
    // and bannered; any other 4xx or 5xx keeps its status, so an empty 404 or a polled JSON 404 never becomes a
    // blank or sticky banner.
    const discoveryRefusal = j?.code === "pod.discovery.exceeded" && j.notDispatched === true;
    const refused = Boolean(
      m && j && (j.refusal || j.resolution || issue?.code || discoveryRefusal),
    );
    const error = new Error(refused ? m : `${r.status} ${r.statusText}${m ? `: ${m}` : ""}`);
    error.status = r.status;
    if (refused) {
      Object.assign(error, {
        name: "PeRefusal",
        code: j.refusal
          ? j.refusal.code
          : j.resolution?.reason || j.resolution?.kind || issue?.code || j.code,
        notDispatched: j.notDispatched === true,
        refusal: j.refusal || null,
        resolution: j.resolution || null,
      });
      banner(m, j.refusal || null);
    }
    throw error;
  };
  // A capture's URL rides a response header (`x-pe-capture-url`); it is copied onto the answer so a page can `<img src>` it.
  const json = async (r) => {
    if (!r.ok) return fail(r);
    const body = await r.json();
    const capture = r.headers.get("x-pe-capture-url");
    if (capture && body && typeof body === "object")
      Object.assign(body, { captureUrl: capture, captureId: r.headers.get("x-pe-capture-id") });
    return body;
  };

  /** The document of this Page's address: `{ title, kind }`, or null. */
  pe.target = async () => {
    if (target === null) return null;
    const { document } = await pe.read("revit.context.summary");
    return { title: document.title, kind: document.isFamilyDocument ? "family" : "project" };
  };

  /** Capture the exact opening of the address's document, for a read or a deferred edit. */
  pe.documentAct = async () => {
    if (target === null) throw new Error("This Page was opened on no document.");
    const r = await summary();
    if (!r.ok) return fail(r);
    const opened = openingOf(r);
    if (!opened) throw new Error(`The host named no exact opening of ${target}.`);
    return { key: opened.key, fence: opened.fence };
  };

  /** Compare two acts without turning a document address into an act. */
  pe.sameDocumentAct = (first, second) =>
    !!first?.fence &&
    !!second?.fence &&
    first.key === second.key &&
    first.fence.openId === second.fence.openId &&
    first.fence.incarnationId === second.fence.incarnationId &&
    first.fence.keyEpoch === second.fence.keyEpoch;

  /*
   * The catalog as this Page sees it. Its document is fixed for the load (ADR 0062: another document reloads the
   * Page), so a change is only ever a new answer: the Page's own event stream carries it as `catalog`.
   */
  const catalogListeners = new Set();
  const summary = () =>
    whenDiscovered(() =>
      client.response("page.call", doorInput({ key: "revit.context.summary", request: {} })),
    );
  const openingOf = (r) => {
    const key = r.headers.get("x-pe-resolved-document-key");
    const fence = r.headers.get("x-pe-resolved-fence");
    return key && fence
      ? {
          kind: "document",
          key: decodeURIComponent(key),
          fence: JSON.parse(decodeURIComponent(fence)),
        }
      : null;
  };
  // Each change starts a new catalog answer: rows read before it no longer stand in for a read (see `answeredFor`).
  const catalogChanged = () => {
    answeredFor = new WeakMap();
    for (const change of catalogListeners) change();
  };
  /** Calls `listener()` each time this Page's catalog changes; answers an unsubscribe function. */
  pe.followCatalog = (listener) => {
    catalogListeners.add(listener);
    return () => void catalogListeners.delete(listener);
  };
  // The opening each catalog answer was read for, by row object, since the last catalog change. A `<pe-do>` handed a
  // `pe.find` row (its `row` property) checks its row still answers the current opening; a row read before the last
  // change is in no map and is neither shown in place of a read nor pressed. Weak: an answer nobody holds is not kept.
  let answeredFor = new WeakMap();
  // Through this Page's own `find` door, which answers for the load's document (ADR 0062 rule 3).
  const readCatalog = async (query) => {
    const answers = answeredFor; // a change while this read is out leaves its rows in the replaced map
    const response = await whenDiscovered(() =>
      client.response("page.find", { ...pageInput(), query }),
    );
    const answer = await json(response);
    // The find door names the opening it answered for. Unnamed (no open document, or it changed during the read),
    // the rows hold no opening: asking Revit afterwards could stamp an older answer with a later opening.
    const opened = openingOf(response);
    for (const row of answer.capabilities) answers.set(row, opened);
    return answer;
  };

  /**
   * Find catalog rows by words, exactly as `pe_find` and the `@` menu do: the host's one catalog and ranker answer,
   * in its order, through this page's own `find` door. `kind` narrows (`op`, `script`, `page`, `skill`, ...);
   * `actions: true` keeps the keys `<pe-do>` can run. Answers `{ capabilities, sources, diagnostics }`.
   */
  pe.find = async (words = "", { kind, actions = false } = {}) =>
    readCatalog({
      query: words,
      ...(kind ? { kind } : {}),
      ...(actions ? { actions: "true" } : {}),
    });

  /**
   * Run a read on the address's document (`/pages/<slug>/call`), or a stateless Host read
   * (`POST /pe/reads/value` with `{ read, args }`, returning `{ value, seq, deps, ranOn, evaluation }`).
   * A mutation is refused here by the host; use `pe.do`.
   */
  pe.read = async (key, request = {}, expectedDocument) =>
    json(
      await whenDiscovered(() =>
        key && typeof key === "object"
          ? client.response("reads.value", { body: { read: key.read, args: key.args ?? {} } })
          : client.response("page.call", doorInput({ key, request, expectedDocument })),
      ),
    );

  /** Reserve this request's visit with the frame owner before contacting the host. */
  const beginFrameOpen = () => {
    const { port1, port2 } = new MessageChannel();
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("The app did not answer this Page. Try again.")),
        15000,
      );
      port1.onmessage = ({ data }) => {
        if (data !== "ready") return;
        clearTimeout(timer);
        resolve();
      };
    });
    window.parent.postMessage({ pe: "page", kind: "begin-open" }, location.origin, [port2]);
    return {
      ready,
      finish(reply) {
        port1.postMessage(reply);
        port1.close();
      },
    };
  };

  /** One act as this page (`/pages/<slug>/act`), waited until its receipt settles; answers the settled row. */
  const act = async (key, input, expectedDocument, mode, canOpen = () => true, paneIntent) => {
    const requestId = paneIntent ?? crypto.randomUUID();
    const opens = key.startsWith("page:") || (key.startsWith("route:") && key.endsWith(".open"));
    const frameOpen = opens && window.parent && window.parent !== window ? beginFrameOpen() : null;
    let reply = null;
    try {
      if (frameOpen) await frameOpen.ready;
      const opening = opens
        ? {
            requestId,
            ...(await json(
              await client.response("page.state", { ...pageInput(), query: { opening: 1 } }),
            )),
          }
        : undefined;
      const outcome = await json(
        await sendAct(() =>
          client.response("page.act", {
            ...doorInput({ key, input, expectedDocument, mode, id: requestId, opening }),
            ...(paneIntent && { query: { paneIntent } }),
          }),
        ),
      );
      if (outcome.kind === "refused")
        throw Object.assign(new Error(outcome.reason), { refusal: outcome });
      if (outcome.kind === "opened") {
        if (canOpen()) {
          if (nativeSurface === "revit-strip" && window.top === window)
            window.chrome?.webview?.postMessage({ kind: "pe.pane-open", href: outcome.href });
          else reply = { kind: "show-place", place: outcome.place.id, revision: outcome.revision };
        }
        return { state: "succeeded", result: outcome };
      }
      if (outcome.kind === "posted") return { state: "succeeded", result: outcome };
      if (outcome.result.kind === "immediate")
        return { state: "succeeded", result: outcome.result.data };
      let row = outcome.result.receipt;
      const id = row.id;
      while (row.state === "running") {
        await new Promise((ok) => setTimeout(ok, 250));
        // Polling a sent act's receipt is a read: a lost connection here is retried, never the act itself.
        [row = row] = await json(
          await whenDiscovered(() =>
            client.response("page.actions", { ...pageInput(), query: { id } }),
          ),
        );
      }
      return row;
    } finally {
      frameOpen?.finish(reply);
    }
  };

  /**
   * An op asks the read door first: `/call` never dispatches a mutation, so a discovery 503 there is asked again.
   * Only its typed "this is a mutation" refusal sends the one act. Other keys are acts and go straight to `act`.
   */
  const opAct = async (key, input, expectedDocument, canOpen) => {
    if (key.includes(":") && !key.startsWith("op:"))
      return act(key, input, expectedDocument, undefined, canOpen);
    const r = await whenDiscovered(() =>
      client.response("page.call", doorInput({ key, request: input, expectedDocument })),
    );
    if (r.ok) return { state: "succeeded", result: await json(r) };
    const wire = await r.json().catch(() => null);
    const answer = wire?.error?.details ?? wire;
    // A document that resolves to no one open document stops here; it is not a mutation.
    if (!(r.status === 409 && answer?.notDispatched && !answer.resolution))
      return fail(r, answer ?? "");
    return act(key, input, expectedDocument, undefined, canOpen);
  };

  /** Run a catalog act as this Page. A document act carries the opening captured by pe.documentAct(). */
  pe.do = async (key, input = {}, expectedDocument) => {
    if (key.startsWith("script:"))
      return pe.script(key, {
        ...input,
        expectedDocument: expectedDocument ?? input.expectedDocument,
      });
    const row = await opAct(key, input, expectedDocument);
    if (row.state !== "succeeded")
      throw new Error(`${key} ${row.state}: ${row.message || row.error || ""}`.trim());
    return row.result;
  };

  /**
   * The key a Pod Page's script path names. `./checks/census.csx` is beside index.html; `src/Census.cs` and
   * `/src/Census.cs` are from the Pod root. All become `script:@<pod>/<path from the Pod root>`. Null on a scratch Page, which has
   * no Pod and so no script anyone can name by key.
   */
  const scriptKey = (path) => {
    const at = /^page:@([^/]+)\/(pages\/[^/]+)$/.exec(pe.page || "");
    if (!at || at[1] === "pages") return null;
    const base = path.startsWith("./") || path.startsWith("../") ? `${at[2]}/` : "";
    const member = decodeURIComponent(new URL(path, `http://pod/${base}`).pathname.slice(1));
    return `script:@${at[1]}/${member}`;
  };

  /**
   * Run C# in Revit, one door for every script. `keyOrPath` is a Pod's declared entrypoint, as its key
   * (`script:@sample-pod/src/Census.cs`) or, on that Pod's own Page, as a `.cs`/`.csx` path (`./checks/census.csx`
   * beside index.html, `src/Census.cs` or `/src/Census.cs` from the Pod root). The Pod declares it in pod.json `entrypoints`; a path it
   * does not declare is refused. A string with a newline is C# source and runs inline (Execute-body statements with
   * `doc`, `uidoc`, `app`, `selection` in scope), for a scratch Page or a probe; nobody else can run that by name.
   * `input` is the JSON object the script reads with `Arg<T>("name")`. For a declared script, `mode: "safe"`
   * rolls back changes and `mode: "full"` uses the Pod declaration or WriteTransaction. Inline source
   * uses `permissionMode`, which defaults to ReadOnly.
   * Answers what the script gave `Result(...)`. Throws with the compiler's or the runtime's own words when the script
   * did not succeed; the whole run record (status, diagnostics, output, artifacts) is `error.run` and `pe.lastRun`.
   */
  pe.script = async (
    keyOrPath,
    { input, mode, permissionMode, timeoutSeconds = 120, expectedDocument } = {},
  ) => {
    const inline = keyOrPath.includes("\n") || !/^script:@|\.csx?$/i.test(keyOrPath);
    let key = inline || keyOrPath.startsWith("script:@") ? keyOrPath : scriptKey(keyOrPath);
    let scriptContent = inline ? keyOrPath : undefined;
    if (key === null) {
      // A scratch Page's own file is its own source: it has no Pod to declare it in, so it runs as inline source.
      const r = await whenDiscovered(() =>
        pe.fetch(new URL(keyOrPath, location.href), { cache: "no-store" }),
      );
      if (!r.ok) return fail(r);
      scriptContent = await r.text();
    }
    const permission =
      mode === "safe"
        ? "ReadOnly"
        : mode === "full"
          ? "WriteTransaction"
          : (mode ?? permissionMode ?? "ReadOnly");
    const row =
      scriptContent === undefined
        ? await act(
            key,
            { input, timeoutSeconds },
            expectedDocument,
            mode === "safe" || mode === "full" ? mode : permission === "ReadOnly" ? "safe" : "full",
          )
        : await act(
            "op:scripting.execute",
            {
              input,
              timeoutSeconds,
              scriptContent,
              permissionMode: permission,
            },
            expectedDocument,
          );
    // A settled script answers its run record; a failed one keeps the same record as the receipt's evidence.
    const answered = row.result ?? row.evidence?.result;
    const record = answered && typeof answered === "object" ? answered : null;
    pe.lastRun = record;
    if (row.state === "succeeded" && record?.status === "Succeeded") return record.data ?? null;
    const why = (record?.diagnostics || [])
      .filter((d) => d.severity === "Error")
      .map((d) => d.message.split("\n")[0])
      .join("; ");
    const name = scriptContent === undefined ? key : "script";
    const error = new Error(
      `${name} ${record?.status ?? row.state}: ${why || row.message || row.error || ""}${record?.output ? `\n${record.output}` : ""}`.trim(),
    );
    error.run = record;
    throw error;
  };

  /**
   * A picture of elements the agent can cite: `revit.context.lens` boxes a 3D view around them (a mutation, through
   * `pe.do`), then `revit.context.view-image.focus` exports that view cropped to them (it commits a temporary crop and
   * its undo, so it too goes through `pe.do`; its `restore` says whether the undo held). The host keeps the PNG once
   * per sha at `url`; `marks` locates eligible elements' bounds in image pixels, including in 3D. `notDrawn` names
   * exclusions; when all are excluded it throws with those typed reasons on error.notDrawn. Phase/filter changes
   * are temporary too. These checks do not certify pixels or occlusion. The default crop adds
   * twice the focus size on each side for context. `registration` places pixels in model XY when available.
   */
  pe.picture = async (
    elementIds,
    { name, paddingFeet, pixelSize, marginPercent = 200, expectedDocument } = {},
  ) => {
    const check = (result) => {
      if (!result.refused) return result;
      const error = new Error(
        `Picture refused: ${result.notDrawn.map((item) => `${item.elementId}: ${item.reasons.join(", ")}`).join("; ")}`,
      );
      error.refused = true;
      error.notDrawn = result.notDrawn;
      error.restore = result.restore;
      throw error;
    };
    const lens = await pe.do(
      "revit.context.lens",
      { elementIds, name, paddingFeet },
      expectedDocument,
    );
    check(lens);
    const image = check(
      await pe.do(
        "revit.context.view-image.focus",
        {
          target: { id: lens.viewId },
          focus: { elementIds },
          pixelSize,
          marginPercent,
        },
        expectedDocument,
      ),
    );
    if (!image.imageUrl) throw new Error(`view-image of ${lens.viewName} was not kept by the host`);
    // An <img> or SVG <image> sends no header, so the URL itself names this page's runtime owner (D47).
    // It never carries the load: a capture is not this page's path, and an image URL travels.
    const bound = new URL(image.imageUrl, location.href);
    bound.searchParams.set(RUNTIME.query, RUNTIME.service);
    const url = bound.href;
    return {
      url,
      sha: (url.match(/([a-f0-9]{64})/i) || [])[1] || null,
      at: Date.now(),
      viewId: lens.viewId,
      viewName: lens.viewName,
      registration: image.registration || null,
      marks: image.marks,
      width: image.width,
      height: image.height,
      notDrawn: image.notDrawn,
      restore: image.restore,
    };
  };

  /** One reading: `rows` is whatever `run()` answers, `source` is the page's name for where it came from (an op key, a script path). */
  pe.reading = async (source, run) => {
    const rows = await run();
    return { source, at: Date.now(), rows };
  };

  /**
   * Run a script and answer what it changed, as rows a Page can draw. `run` is `{ script, input, mode,
   * timeoutSeconds, expect }` with `script` and the rest as `pe.script` takes them. Every run record already says
   * which elements it added, modified and deleted (`pe.lastRun.changes`); this reads their values around the run.
   * The script runs twice: first ReadOnly, where Revit rolls every document change back and the record names what it
   * would change, so those elements are read before; then for real, and the elements it did change are read after.
   * Only the document is rolled back: whatever the script does outside it (an artifact, a file it writes, a send
   * outward) happens on both runs. A script that cannot run ReadOnly (it owns its transactions, or edits a family)
   * is refused before it starts: `dry.ran` is false with the reason in `dry.why`, and the only elements read before
   * are the ids in `expect`, the ones the Page already knows the script is aimed at. Compared per element: its type,
   * and each of `parameterNames`, on Revit's raw value, shown as Revit displays it. Answers `{ data, changes, dry,
   * elements: [{ id, change, name, category }], rows: [{ id, change, parameter, before, after }], unchanged,
   * unread }`; `change` is added, modified or deleted, `unread` counts modified elements that were not read before
   * (they have no rows, because nothing says what changed on them), and `changes.summary` and `changes.undo` are the
   * run's own words. Throws as `pe.script` does when the real run fails.
   */
  pe.diff = async (run, parameterNames = []) => {
    if (
      Array.isArray(run) ||
      typeof run !== "object" ||
      run === null ||
      typeof run.script !== "string"
    )
      throw new Error(
        'pe.diff takes the run itself: pe.diff({ script: "heals/x.csx", input, expect: [ids] }, parameterNames). The (elementIds, parameterNames, run) form is retired; the changed ids now come from the run.',
      );
    const { script, input, mode, timeoutSeconds, expect = [] } = run;
    const { expectedDocument } = run;
    if (!expectedDocument)
      throw new Error("pe.diff requires the document act that produced its input.");
    // ponytail: reads at most 500 elements a side; `truncated` says so. Page the read if a Page ever draws more.
    const cap = 500;
    const read = async (ids) => {
      const elements = new Map();
      if (!ids.length) return elements;
      const { entries } = await pe.read(
        "revit.detail.elements",
        {
          query: {
            kind: "ElementReferences",
            elementIds: ids.slice(0, cap),
            parameterQuery: { parameters: parameterNames.map((name) => ({ name })) },
          },
        },
        expectedDocument,
      );
      for (const e of entries) {
        const values = new Map([["Type", { raw: e.typeName ?? null, shown: e.typeName ?? null }]]);
        for (const p of e.requestedParameters || [])
          values.set(p.name, {
            raw: p.rawValue ?? p.value ?? null,
            shown: p.displayValue ?? p.value ?? null,
          });
        elements.set(e.elementId, { name: e.name, category: e.categoryName ?? null, values });
      }
      return elements;
    };
    const ids = (changes, ...kinds) => kinds.flatMap((kind) => changes?.[kind]?.ids || []);
    const dry = { ran: false, why: null, changes: null };
    try {
      await pe.script(script, { input, mode: "safe", timeoutSeconds, expectedDocument });
      Object.assign(dry, { ran: true, changes: pe.lastRun?.changes ?? null });
    } catch (error) {
      if (!error.run) throw error;
      dry.why = error.message;
    }
    const before = await read([
      ...new Set([...ids(dry.changes, "modified", "deleted"), ...expect]),
    ]);
    // The real run keeps its changes: no mode is the declared one (full), never the safe default.
    const data = await pe.script(script, {
      input,
      mode: mode ?? "full",
      timeoutSeconds,
      expectedDocument,
    });
    const changes = pe.lastRun?.changes ?? null;
    const after = await read(ids(changes, "added", "modified"));
    const elements = [];
    const rows = [];
    let unchanged = 0;
    let unread = 0;
    for (const change of ["added", "modified", "deleted"])
      for (const id of ids(changes, change)) {
        const [b, a] = [before.get(id), after.get(id)];
        elements.push({
          id,
          change,
          name: (a ?? b)?.name ?? null,
          category: (a ?? b)?.category ?? null,
        });
        if (change === "modified" && !b) {
          unread++;
          continue;
        }
        for (const parameter of new Set([
          ...(b?.values.keys() || []),
          ...(a?.values.keys() || []),
        ])) {
          const [from, to] = [b?.values.get(parameter), a?.values.get(parameter)];
          if (from && to && from.raw === to.raw) unchanged++;
          else
            rows.push({
              id,
              change,
              parameter,
              before: from?.shown ?? null,
              after: to?.shown ?? null,
            });
        }
      }
    const total = (c) => (c ? c.added.total + c.modified.total + c.deleted.total : 0);
    return {
      data,
      changes,
      dry,
      elements,
      rows,
      unchanged,
      unread,
      truncated: total(changes) > elements.length || elements.length > cap,
    };
  };

  /*
   * Focus (toolbar contract 8). A click that does not type hands the keyboard back to Revit's drawing, so the
   * next shortcut (VV) reaches the model. A top-level WebView Page tells its native host; a framed Page tells its
   * same-origin parent, which forwards only messages from a frame it hosts. Native checks the sender, that Revit
   * is foreground and that focus is still in its WebView, so another app's window is never touched; in a browser
   * the message has no listener. A click on a field (or inside `[data-pe-keep-focus]`) keeps focus in the Page;
   * a keyboard flow returns with Escape, or when a `<pe-do>` settles while nothing editable holds focus.
   */
  const FOCUS_RETURN = "pe.focus-return";
  const TYPED =
    /^(?:text|search|email|url|tel|password|number|date|datetime-local|month|week|time)$/;
  // Every read goes through the platform's prototypes, never the node's own properties: a form's named
  // controls shadow them (`<input name="parentElement">`), and an element adopted from another frame fails
  // this realm's instanceof. A read the platform refuses (an SVG receiver, a non-element) answers undefined.
  const platform = (type, name, el, ...args) => {
    try {
      const own = Object.getOwnPropertyDescriptor(type.prototype, name);
      return own?.get ? own.get.call(el) : own?.value?.call(el, ...args);
    } catch {
      return undefined;
    }
  };
  const near = (node, selector) => platform(Element, "closest", node, selector) ?? null;
  const field = (el) =>
    !!el &&
    (!!platform(Element, "matches", el, "textarea,select") ||
      (!!platform(Element, "matches", el, "input") &&
        TYPED.test(platform(HTMLInputElement, "type", el) ?? "")));
  // No recursion: the keep-focus region, the node's editability (inherited, so an editor's children count;
  // an SVG asks the HTML element that holds it), the field it is in, and the field its label names.
  const keepsFocus = (node) => {
    if (near(node, "[data-pe-keep-focus]")) return true;
    // Editability is defined on HTML elements only: from a non-HTML node (SVG, nested SVG, MathML) walk the
    // platform's parent getter up to the nearest HTML element. HTML inside foreignObject answers for itself.
    let html = node;
    while (html && platform(HTMLElement, "isContentEditable", html) === undefined)
      html = platform(Node, "parentElement", html);
    if (html && platform(HTMLElement, "isContentEditable", html)) return true;
    if (field(near(node, "input,textarea,select"))) return true;
    const label = near(node, "label");
    return !!label && field(platform(HTMLLabelElement, "control", label));
  };
  /** Hand the keyboard back to the host's drawing window, when one is listening. */
  pe.focusReturn = () => {
    if (window.top === window) window.chrome?.webview?.postMessage({ kind: FOCUS_RETURN });
    else window.parent.postMessage({ kind: FOCUS_RETURN }, location.origin);
  };
  const focusSettled = () => {
    if (document.hasFocus?.() && !keepsFocus(document.activeElement)) pe.focusReturn();
  };
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("click", (event) => {
      if (!event.isTrusted || keepsFocus(event.target)) return;
      // After the Page's own handlers: one that moved focus into a field keeps it there. Enter in a field
      // submits through a click on its button and leaves focus where it was, so that returns.
      const before = document.activeElement;
      setTimeout(() => {
        const now = document.activeElement;
        if (now === before || !keepsFocus(now)) pe.focusReturn();
      });
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) pe.focusReturn();
    });
  }

  /*
   * Strip popovers. A strip WebView is a child of Revit's ribbon and clipped at the strip's edge. A strip Page shows a
   * dropdown with the HTML `popover` attribute and nothing else. This runtime tells native how far the open popovers
   * reach (0 when none is open) whenever that changes; native applies the latest value only while this Page holds
   * the keyboard, lifting this same WebView (no reload) into a taller window over the canvas, at most 320px. There are
   * no replies: a close always starts here, from the Page losing focus (a canvas click, another tab, Alt+Tab), which
   * closes its open popovers and so reports 0. While lifted, the root keeps the strip's height, so a Page laid out in
   * % of it (not vh) does not move.
   */
  if (window.top === window && nativeSurface === "revit-strip" && window.chrome?.webview) {
    const native = window.chrome.webview;
    const open = new Set();
    const root = document.documentElement.style;
    let reach = 0;
    let strip = innerHeight;
    const pin = () => {
      const lifted = reach > strip && innerHeight > strip;
      if (!lifted) strip = innerHeight;
      for (const property of ["height", "min-height", "max-height"])
        if (lifted) root.setProperty(property, `${strip}px`, "important");
        else root.removeProperty(property);
    };
    // The platform's methods, never the element's own properties: a form's named controls shadow them, an element
    // adopted from another frame fails this realm's instanceof, and SVG has no popover API (that call throws).
    const isPopover = (el) => {
      try {
        return Element.prototype.hasAttribute.call(el, "popover");
      } catch {
        return false; // not an element
      }
    };
    const hide = (el) => {
      try {
        HTMLElement.prototype.hidePopover.call(el);
      } catch {} // ponytail: SVG (no popover API) only; a hidden popover's hide is already a no-op
    };
    const box = (el) => Element.prototype.getBoundingClientRect.call(el);
    const report = () => {
      const bottom = Math.ceil(Math.max(0, ...[...open].map((el) => box(el).bottom)));
      if (bottom !== reach)
        native.postMessage({ kind: "pe.strip-extent", height: (reach = bottom) });
    };
    addEventListener("resize", () => {
      pin();
      report();
    });
    // Every popover, not only those whose toggle event has arrived (the browser queues it): hiding a closed one is a
    // no-op. `hide` and `isPopover` are defined above `report`.
    addEventListener("blur", () => {
      for (const el of document.querySelectorAll("[popover]")) hide(el);
    });
    let sizes; // made at the first open popover: a Page that never opens one needs none
    document.addEventListener(
      "toggle",
      (event) => {
        const el = event.target;
        if (!isPopover(el)) return;
        // An open that arrives after the Page lost focus (its toggle was queued before the blur) closes again.
        if (event.newState === "open" && !document.hasFocus()) {
          hide(el);
          return;
        }
        sizes ??= new ResizeObserver(report);
        if (event.newState === "open") {
          open.add(el);
          sizes.observe(el);
        } else {
          open.delete(el);
          sizes.unobserve(el);
        }
        report();
      },
      true,
    );
  }

  const DO_KINDS = ["op", "script", "page", "tool", "revit"];
  // A row runs only while the catalog says it is available now; "unknown" is not available either.
  const unavailable = (row) => !!row.availability && row.availability.state !== "available";
  const pressKey = (key, target) =>
    JSON.stringify([
      key,
      target?.kind,
      target?.key,
      target?.session,
      target?.fence?.incarnationId,
      target?.fence?.openId,
      target?.fence?.keyEpoch,
    ]);
  // Replacing a button keeps the pending act in this Page runtime. Reloading starts a new intent.
  const pendingPresses = new Map();
  const paneLoad = nativeSurface === "revit-pane" && nativeView?.getAttribute("data-load");
  const paneControls = new WeakMap();
  if (paneLoad && target && window.parent !== window) {
    const present = (elements, source, origin, confirmation) => {
      const controls = [];
      for (const element of elements) {
        const control = paneControls.get(element)?.();
        if (control) controls.push(control);
        if (controls.length === 80) break;
      }
      source.postMessage(
        {
          kind: "pe.pane-presented",
          presentation: { load: paneLoad, document: target, controls, confirmation },
        },
        origin,
      );
    };
    window.addEventListener("message", ({ source, origin, data }) => {
      if (source !== window.parent || origin !== location.origin) return;
      if (data?.kind === "pe.pane-probe") {
        present(document.querySelectorAll("pe-do"), source, origin);
      }
      if (data?.kind === "pe.pane-press" && data.intent?.load === paneLoad) {
        const intent = data.intent;
        const elements = document.querySelectorAll("pe-do");
        for (const element of elements) {
          if (
            paneControls.get(element)?.(intent.confirmation ? intent.id : undefined)?.id !==
            intent.control?.id
          )
            continue;
          if (intent.confirmation) present(elements, source, origin, intent.confirmation);
          else element.press(intent);
          break;
        }
      }
    });
  }
  const pressListeners = new Set();
  const notifyPress = (id, settledRow) => {
    for (const listener of pressListeners) listener(id, settledRow);
  };
  /**
   * `<pe-do key="op:…" mode="safe|full" input='{"…":…}'>` — one catalog act as a button, by exact key: the row's
   * icon, title and description, its refusal, busy while it runs, and that act's own settled receipt. `mode` is
   * for scripts (safe = ReadOnly; full = the declared mode, or WriteTransaction). A document act captures the
   * opening of the Page's document when pressed. Set `element.input` for input built in code. Every press fires a bubbling
   * `pe-do` event whose `detail` is `{ key, state, receipt, error }` once it settles.
   */
  if (typeof customElements !== "undefined" && !customElements.get("pe-do"))
    customElements.define(
      "pe-do",
      class PeDo extends HTMLElement {
        static observedAttributes = ["key"];
        #row = null;
        #receipt = null; // the last run's outcome, display only: the next press replaces it
        #seed = null;
        #seen = 0;
        #problem; // a refused read of this row: its source is not answering
        // A press between a catalog change and its re-read: what was clicked (row id = key and exact opening, input,
        // mode), run only if the re-read answers that same act.
        #queued = null;
        #unfollow;
        #lastPaneIntent;
        #panePressing;
        #pressChanged = (id, settledRow) => {
          if (this.#row?.id === id && this.#row !== settledRow) this.#ready();
        };
        connectedCallback() {
          // Mounted again within the task that removed it (a move without moveBefore): it keeps its opening and
          // pending act, and still reads its row afresh, so its availability is current.
          if (this.#unfollow) return void this.resolve();
          pressListeners.add(this.#pressChanged);
          this.#unfollow = pe.followCatalog(() => void this.resolve());
          if (this.button) {
            void this.resolve();
            return;
          }
          // As an option (presentation="option", in a listbox its page drives), the element itself is the one
          // selectable item, carrying its name, aria-disabled and refusal reason: no nested button.
          const option = this.getAttribute("presentation") === "option";
          this.button = option
            ? this
            : Object.assign(document.createElement("button"), { type: "button" });
          if (option) this.setAttribute("role", "option");
          else this.button.className = "pe-do";
          this.icon = document.createElement("span");
          this.icon.className = "pe-do-icon";
          this.icon.setAttribute("aria-hidden", "true");
          this.label = document.createElement("span");
          this.status = Object.assign(document.createElement("span"), {
            className: "pe-do-status",
          });
          this.status.id = `pe-do-${crypto.randomUUID()}`;
          if (!option) this.status.setAttribute("role", "status");
          this.button.setAttribute("aria-describedby", this.status.id);
          if (option) this.append(this.icon, this.label, this.status);
          else {
            this.button.append(this.icon, this.label);
            this.append(this.button, this.status);
          }
          this.button.addEventListener("click", () => this.press());
          if (paneLoad) paneControls.set(this, (id) => this.#paneControl(id));
          void this.resolve();
        }
        /** A row from a `pe.find` answer: shown at once and in place, with no read of its own, while it answers the
         * current opening and no catalog change came after it. The page hands in each newer answer; after a change the
         * element reads its own row. */
        set row(row) {
          if (row === this.#seed) return;
          this.#seed = row;
          if (this.button && this.isConnected) void this.resolve();
        }
        // Moving the element (moveBefore, or a remove and insert in one task) is not a removal: it keeps its row,
        // receipt and pending act. Only an element still detached after this task forgets them.
        connectedMoveCallback() {}
        disconnectedCallback() {
          queueMicrotask(() => {
            if (this.isConnected) return;
            pressListeners.delete(this.#pressChanged);
            this.#unfollow?.();
            this.#unfollow = undefined;
            this.#seed = null;
            this.#row = null;
            this.#queued = null;
            ++this.#seen;
          });
        }
        attributeChangedCallback() {
          if (this.button && this.isConnected) void this.resolve();
        }
        // Busy is its own attribute: a running act never hides why the row cannot run now.
        #show(state, text, busy = false) {
          if (busy) this.setAttribute("aria-busy", "true");
          else this.removeAttribute("aria-busy");
          this.dataset.state = state;
          this.status.textContent = text;
          this.status.title = text; // a clipped reason reads in full on hover
        }
        #ready() {
          const { row, id } = this.#row;
          const busy = pendingPresses.has(id);
          this.#disable(busy || this.#blocked(this.#row));
          // The current reason first, every time, ahead of a run in flight: a refused read of this row (its source is
          // not answering), then the row's availability. A receipt shows only while the row can run again.
          if (this.#problem) this.#show("refused", this.#problem, busy);
          else if (unavailable(row))
            this.#show(
              "refused",
              row.availability.reason ??
                (row.availability.state === "unknown" ? "Availability unknown" : "Unavailable"),
              busy,
            );
          else if (busy) this.#show("running", "Running…", busy);
          else if (this.#receipt) this.#show(this.#receipt.state, this.#receipt.text);
          else this.#show("ready", "");
        }
        async resolve() {
          const key = this.getAttribute("key") ?? "";
          const seen = ++this.#seen;
          const seed = this.#seed?.key === key && answeredFor.has(this.#seed) ? this.#seed : null;
          if (seed && DO_KINDS.includes(seed.kind)) this.#render(seed, answeredFor.get(seed));
          // Another key is another action: it shows nothing of the old row while it resolves. The same key on another
          // opening keeps its row on screen, unpressable (its answer is gone), until #render replaces it.
          else if (!this.#row || this.#row.row.key !== key) {
            this.#row = null;
            delete this.dataset.receipt;
            this.#disable(true);
            this.label.textContent = key;
            this.icon.hidden = true;
            this.#show("resolving", "");
          }
          let catalog;
          try {
            // A seed from the current answer is the answer; otherwise the catalog is read. Either way the opening
            // is the one that answer was read for (`answeredFor`): no separate read of it from Revit.
            if (!seed) {
              // A page that mounts the element and then hands it a `pe.find` row in the same task reads nothing.
              null;
              if (seen !== this.#seen) return;
            }
            catalog = seed ? { capabilities: [seed] } : await readCatalog({ key, actions: "true" });
          } catch (error) {
            if (seen !== this.#seen) return;
            this.#queued = null;
            this.#refuse(error.message);
            return;
          }
          if (seen !== this.#seen) return;
          const row = catalog.capabilities.find((r) => r.key === key);
          const target = row && answeredFor.get(row);
          const queued = this.#queued;
          this.#queued = null;
          const sourceName = {
            revit: "Revit commands",
            script: "packages",
            page: "pages",
            op: "catalog",
          }[key.split(":")[0]];
          const source = catalog.sources?.[sourceName];
          if (!row || !DO_KINDS.includes(row.kind))
            return this.#refuse(
              row
                ? `${key} is not an action`
                : source?.state === "unknown"
                  ? source.reason
                  : `Nothing in the catalog is named ${key}`,
            );
          this.#render(row, target);
          if (!queued) return;
          // The held press runs only as clicked: the same key on the same opening, with the input it had then.
          if (this.#row.id === queued.id) this.#start(queued);
          else {
            this.#receipt = {
              state: "refused",
              text: "Not run: the action changed before it could start.",
            };
            this.#ready();
          }
        }
        #render(row, target) {
          const id = pressKey(row.key, target);
          this.#problem = undefined;
          if (this.#row?.id === id) Object.assign(this.#row, { row });
          else {
            this.#row = { row, target, id };
            this.#receipt = null;
            delete this.dataset.receipt;
          }
          this.label.textContent = row.title;
          this.button.title = row.description;
          if (this.button === this) this.setAttribute("aria-label", row.title);
          // A newer answer updates the button in place: an unchanged icon is not rebuilt, so it does not flicker.
          if ("image" in row.icon) {
            if (this.icon.firstElementChild?.getAttribute("src") !== row.icon.image)
              this.icon.replaceChildren(
                Object.assign(document.createElement("img"), {
                  alt: "",
                  width: 16,
                  height: 16,
                  src: row.icon.image,
                }),
              );
          } else {
            const glyphs = /*pe:glyphs*/ null;
            const name = Object.hasOwn(glyphs.assets, row.icon.glyph)
              ? row.icon.glyph
              : glyphs.fallback[row.kind];
            // Only host-projected Lucide assets supply markup; a row can only select a key.
            this.icon.innerHTML = glyphs.assets[name] ?? "";
          }
          this.icon.hidden = !this.icon.firstElementChild;
          this.dataset.kind = row.kind;
          this.#ready();
        }
        #refuse(message) {
          this.#problem = message;
          if (this.#row) return this.#ready();
          this.#disable(true);
          this.#show("refused", message);
        }
        #pressInput() {
          return {
            input: this.input === undefined ? undefined : JSON.parse(JSON.stringify(this.input)),
            inputText: this.getAttribute("input"),
            mode: this.getAttribute("mode"),
          };
        }
        #paneControl(confirming) {
          const opening = this.#row;
          const pressing = opening && pendingPresses.get(opening.id);
          if (
            !opening ||
            !answeredFor.has(opening.row) ||
            this.#blocked(opening) ||
            (pressing && (pressing !== opening || this.#panePressing?.opening !== opening)) ||
            (confirming && (this.#panePressing?.intent !== confirming || !pressing)) ||
            !this.isConnected ||
            this.button === this ||
            this.closest("[hidden], [inert], [aria-hidden=true]") ||
            !this.button.checkVisibility({
              checkOpacity: true,
              checkVisibilityCSS: true,
            }) ||
            opening.row.kind !== "script" ||
            opening.target?.kind !== "document" ||
            !opening.target.fence
          )
            return undefined;
          const name = this.label.textContent?.trim();
          if (!name || name.length > 240) return undefined;
          const sourceRevision = opening.row.package?.sha256;
          if (!/^[a-f0-9]{64}$/.test(sourceRevision ?? "")) return undefined;
          let input, mode;
          try {
            const click = this.#pressInput();
            input = click.input ?? JSON.parse(click.inputText ?? "{}");
            mode = click.mode ?? undefined;
          } catch {
            return undefined;
          }
          if (
            !input ||
            typeof input !== "object" ||
            Array.isArray(input) ||
            (mode !== undefined && mode !== "safe" && mode !== "full")
          )
            return undefined;
          const binding = {
            key: opening.row.key,
            name,
            document: { key: opening.target.key, fence: opening.target.fence },
            input,
            mode,
            sourceRevision,
          };
          const signature = JSON.stringify(binding);
          if (opening.paneControl?.signature !== signature)
            opening.paneControl = { id: crypto.randomUUID(), signature };
          return { id: opening.paneControl.id, ...binding };
        }
        /** Starts the action unless it is unresolved, unavailable or already running. Answers undefined when it did
         * not start, else this run's handle `{ key, settled }`: `settled` resolves to its outcome
         * (`{ key, state, receipt, error }`), also when the element has left the page meanwhile. The outcome is also
         * the bubbling `pe-do` event, shown here until the next press; a finished or failed action can run again. */
        press(intent) {
          if (!this.isConnected || !this.#row) return undefined;
          const opening = this.#row;
          if (this.#blocked(opening) || pendingPresses.has(opening.id)) return undefined;
          let click;
          if (intent) {
            const current = this.#paneControl();
            if (
              !current ||
              current.id !== intent.control?.id ||
              current.key !== intent.control?.key ||
              current.name !== intent.control?.name ||
              intent.load !== paneLoad ||
              this.#lastPaneIntent === intent.id
            )
              return undefined;
            this.#lastPaneIntent = intent.id;
            click = { input: current.input, mode: current.mode };
          }
          const clicked = {
            id: opening.id,
            // By value: a press held for a re-read runs the input that was clicked, not a later edit of it.
            ...(click ?? this.#pressInput()),
            paneIntent: intent?.id,
          };
          // Only a row from the catalog's current answer runs. A press on a row read before the last change is held
          // (shown busy at once) and runs when the re-read lands, if it still answers the act that was clicked.
          if (!answeredFor.has(opening.row)) {
            this.#queued ??= clicked;
            this.#show("running", "Running…", true);
            return undefined;
          }
          return this.#start(clicked);
        }
        #start(clicked) {
          const opening = this.#row;
          if (this.#blocked(opening) || pendingPresses.has(opening.id)) return undefined;
          pendingPresses.set(opening.id, opening);
          // Keep disclosing this exact mounted control while the Host verifies its press.
          if (clicked.paneIntent) this.#panePressing = { opening, intent: clicked.paneIntent };
          this.#receipt = null;
          notifyPress(opening.id);
          return { key: opening.row.key, settled: this.#run(opening, clicked) };
        }
        async #run(opening, clicked) {
          const { row, target, id } = opening;
          const isCurrent = () =>
            this.isConnected && this.#row === pendingPresses.get(id) && !this.#blocked(opening);
          const mode = row.kind === "script" ? (clicked.mode ?? undefined) : undefined;
          let detail;
          try {
            const input = clicked.input ?? JSON.parse(clicked.inputText ?? "{}");
            let expectedDocument;
            if (row.needs !== "nothing") {
              if (target?.kind === "document" && target.fence)
                expectedDocument = { key: target.key, fence: target.fence };
              else if (row.needs !== "session")
                throw Error("This Page has no open document to act on.");
            }
            const receipt =
              row.kind === "script"
                ? await act(row.key, input, expectedDocument, mode, isCurrent, clicked.paneIntent)
                : await opAct(row.key, input, expectedDocument, isCurrent);
            const run = row.kind === "script" ? (receipt.result ?? receipt.evidence?.result) : null;
            const state = run && run.status !== "Succeeded" ? "failed" : receipt.state;
            const why = run?.diagnostics
              ?.find((d) => d.severity === "Error")
              ?.message.split("\n")[0];
            detail = { key: row.key, state, receipt, error: why ?? receipt.error ?? null };
          } catch (error) {
            detail = { key: row.key, state: "refused", receipt: null, error: error.message };
          }
          const current = isCurrent();
          pendingPresses.delete(id);
          if (this.#panePressing?.opening === opening) this.#panePressing = undefined;
          if (current) {
            this.dataset.receipt = detail.receipt?.id ?? "";
            this.#receipt = {
              state: detail.state,
              text:
                detail.state === "succeeded"
                  ? "Done"
                  : `${detail.state}: ${detail.error ?? ""}`.trim(),
            };
            this.#ready();
            try {
              focusSettled();
            } catch (error) {
              // A focus side effect never changes a finished run's outcome, its event or its handle.
              console.error("pe-do: could not return focus after a run", error);
            }
          }
          notifyPress(id, current ? opening : undefined);
          this.dispatchEvent(new CustomEvent("pe-do", { bubbles: true, detail }));
          return detail;
        }
        // Whether this opening cannot run now: its read was refused, or its row is not available.
        #blocked(opening) {
          return !!this.#problem || unavailable(opening.row);
        }
        #disable(off) {
          if (this.button === this) this.setAttribute("aria-disabled", String(off));
          else this.button.disabled = off;
        }
      },
    );

  let streamSeq = 0;
  let streamOpened = false;
  let rowListener = null;
  const pendingRows = [];
  let stopped = false;
  let retryMs = 1000;
  let heard = Date.now();
  let retry;
  let watchdog;
  const workListeners = new Set();
  const workStreams = new WeakSet();
  const notifyWork = (signal) => {
    for (const listener of workListeners) listener(signal);
  };
  const attachWorkStream = (es) => {
    if (!es || workStreams.has(es)) return;
    workStreams.add(es);
    const onFact = (message) => {
      heard = Date.now();
      try {
        notifyWork({ kind: "fact", fact: JSON.parse(message.data) });
      } catch {}
    };
    es.addEventListener("fact", onFact);
    es.addEventListener("work", onFact);
    es.addEventListener("gap", () => {
      heard = Date.now();
      notifyWork({ kind: "gap" });
    });
  };
  const workDepOf = (entry) =>
    typeof entry === "string"
      ? entry.startsWith("work:")
        ? entry
        : `work:${entry}`
      : entry.binding === "file"
        ? `work:file:${entry.file.home}/${entry.file.path}`
        : `work:${entry.route}/document:${entry.target}`;
  const follow = () => {
    if (stopped) return;
    const es = new EventSource(
      streamUrl(client.url("page.events", { ...pageInput(), query: { after: streamSeq } })),
    );
    pe.events = es;
    if (workListeners.size) attachWorkStream(es);
    heard = Date.now();
    es.onopen = () => {
      retryMs = 1000;
      heard = Date.now();
      // A change may have come while the stream was down: a reopened stream starts a new catalog answer.
      if (streamOpened) {
        catalogChanged();
        if (workListeners.size) notifyWork({ kind: "gap" });
      }
      streamOpened = true;
    };
    es.onmessage = (message) => {
      heard = Date.now();
      const row = JSON.parse(message.data);
      streamSeq = Math.max(streamSeq, row.seq);
      if (rowListener) rowListener(row);
      else pendingRows.push(row);
    };
    es.addEventListener("ping", () => {
      heard = Date.now();
    });
    es.addEventListener("catalog", () => {
      heard = Date.now();
      catalogChanged();
    });
    es.addEventListener("file", (message) => {
      heard = Date.now();
      if (/\.(html|m?js|css)$/i.test(JSON.parse(message.data).path)) location.reload();
    });
    let replaced = false;
    const replace = () => {
      if (replaced) return;
      replaced = true;
      es.close();
      clearInterval(watchdog);
      if (stopped) return;
      retry = setTimeout(follow, retryMs);
      retryMs = Math.min(retryMs * 2, 10000);
    };
    es.onerror = replace;
    watchdog = setInterval(() => {
      if (Date.now() - heard > (es.readyState === 1 ? 45000 : 10000)) replace();
    }, 2000);
  };
  let stateMounted = false;
  /** Shared Page state backed by the host event log (single live authority). */
  pe.state = async ({ reduce, base, render = () => {}, describe = () => "", local = [] }) => {
    if (stateMounted) throw Error("pe.state may be called only once per Page");
    stateMounted = true;
    const loadState = (after = 0) =>
      whenDiscovered(() =>
        client.response("page.state", { ...pageInput(), query: { after } }),
      ).then(json);
    const publishText = async () => {
      const r = await whenDiscovered(() =>
        client.response("page.text", pageInput({ seq, text: String(describe(k.state)) })),
      );
      if (r.status === 409) return;
      if (!r.ok) return fail(r);
    };
    const k = { state: base };
    let seq = 0;
    let queue = Promise.resolve();
    const apply = (row) => {
      if (row.seq <= seq) return;
      k.state = reduce(k.state, row.event, { origin: row.origin, seq: row.seq, at: row.at });
      seq = row.seq;
      render(k.state);
    };
    const saved = await loadState();
    if (saved.agentError) banner(saved.agentError);
    for (const row of saved.events) apply(row);
    seq = saved.seq;
    render(k.state);
    await publishText();
    const onRow = (row) => {
      if (row.seq <= seq) return;
      apply(row);
      queue = queue
        .then(publishText)
        .catch((error) => console.error("pe.state: text not kept", error));
    };
    rowListener = onRow;
    for (const row of pendingRows.splice(0)) onRow(row);
    k.fire = (event) => {
      if (event.type === "nav" || local.includes(event.type)) {
        const next = reduce(k.state, event, {
          origin: "page",
          seq,
          at: new Date().toISOString(),
        });
        if (next === k.state) return false;
        k.state = next;
        render(k.state);
        return true;
      }
      const job = queue.then(async () => {
        await sendAct(() => client.response("page.append", pageInput(event))).then(json);
        for (const row of (await loadState(seq)).events) apply(row);
        await publishText();
        return true;
      });
      queue = job.catch((error) => console.error("pe.state: event not kept", error));
      return job;
    };
    return k;
  };
  /**
   * Opt-in Host Work binding over `pe.events`. Zero overhead for Pages that never call it:
   * exposes Work `doc`, `revision`, `seq`, `deps`, `works`, `refresh`, `undo`, `redo`, and `subscribe`.
   */
  pe.work = async (routeOrOptions, options = {}) => {
    const opts =
      typeof routeOrOptions === "string" ? { ...options, route: routeOrOptions } : routeOrOptions;
    const route = opts?.route;
    if (!route) throw new Error("pe.work requires a route name.");
    const file = opts.file ?? null;
    const docTarget = file ? null : (opts.target ?? target);
    if (!file && !docTarget) throw new Error("pe.work requires a document target or file.");
    const key = file
      ? { binding: "file", route, file }
      : { binding: "document", route, target: docTarget };
    const query = file ? { file: `${file.home}/${file.path}` } : { target: docTarget };
    const works = [key, ...(opts.works ?? [])];
    const deps = [...new Set(works.map(workDepOf))];
    const subscribers = new Set(opts.onChange ? [opts.onChange] : []);
    const handle = {
      route,
      key,
      works,
      deps,
      doc: null,
      revision: null,
      seq: 0,
      subscribe(listener) {
        subscribers.add(listener);
        return () => void subscribers.delete(listener);
      },
      async refresh() {
        const view = await json(
          await whenDiscovered(() => client.response("work.get", { params: { route }, query })),
        );
        handle.doc = view.doc;
        handle.revision = view.revision;
        handle.seq = view.seq ?? handle.seq;
        for (const listener of subscribers) listener(handle);
        return handle;
      },
      async undo() {
        return step("undo");
      },
      async redo() {
        return step("redo");
      },
      dispose() {
        workListeners.delete(onSignal);
        subscribers.clear();
      },
    };
    const step = async (direction) => {
      const timeline = await pe.read({ read: "work.timeline", args: { works } });
      const expected = timeline?.value?.[direction];
      if (!expected)
        return {
          ok: false,
          stale: false,
          error: timeline?.value?.refusal?.[direction] ?? `Nothing to ${direction}`,
        };
      const response = await sendAct(() =>
        client.response("work.history", {
          params: { route },
          query,
          body: { direction, works, expected },
        }),
      );
      const wire = await response.json().catch(() => null);
      const result = response.ok ? wire : wire?.error?.details;
      if (!result?.ok) {
        const stale = result?.code === "stale_revision";
        if (stale) void handle.refresh();
        return {
          ok: false,
          stale,
          error:
            result?.error ??
            wire?.error?.message ??
            `Work ${direction} failed (${response.status})`,
        };
      }
      handle.doc = result.doc;
      handle.revision = result.revision;
      for (const listener of subscribers) listener(handle);
      return { ok: true, revision: result.revision };
    };
    const onSignal = (signal) => {
      if (signal.kind === "gap") return void handle.refresh();
      const fact = signal.fact;
      if (!fact || !(fact.seq > handle.seq) || !deps.includes(fact.event?.dep)) return;
      if (
        fact.event?.kind === "work" &&
        fact.event?.dep === deps[0] &&
        fact.event?.revision === handle.revision
      )
        return;
      void handle.refresh();
    };
    workListeners.add(onSignal);
    if (pe.events) attachWorkStream(pe.events);
    await handle.refresh();
    return handle;
  };
  if (pe.slug && typeof EventSource === "function") follow();
  window.addEventListener(
    "pagehide",
    () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(watchdog);
      workListeners.clear();
      pe.events?.close();
    },
    { once: true },
  );

  window.pe = pe;
  /** One host-served presentation bundle (`@pe/ui`); pages await this before mounting their instruments. */
  pe.uiReady = new Promise((resolve, reject) => {
    if (!document.head || !document.createElement) return resolve(null);
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = "/pages/ui/pe-ui.css";
    const script = document.createElement("script");
    script.src = "/pages/ui/pe-ui.js";
    // `/pages/pe.css` already carries the UI's stylesheet; a Page linking it loads only the script.
    const styled = document.querySelector('link[href="/pages/pe.css"]');
    let pending = styled ? 1 : 2;
    const ready = () =>
      --pending || (pe.ui ? resolve(pe.ui) : reject(new Error("Page UI did not expose pe.ui")));
    style.onload = ready;
    style.onerror = () => reject(new Error("Page UI styles could not load from this host"));
    script.onload = ready;
    script.onerror = () => reject(new Error("Page UI could not load from this host"));
    document.head.append(...(styled ? [] : [style]), script);
  });
})();
