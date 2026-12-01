/* pe.js — a page's doors into Revit. One script tag, one global:
 *
 *   <script src="/pages/pe.js"></script>
 *   await pe.target();                                   // the document of this Page's address: { title, kind }, or null
 *   await pe.find("show elements");                      // the host's catalog ranked by words → [{ key, kind, title, description }]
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
 * address: the `target` in its URL, the document the app's top bar shows for it (ADR 0062). `pe.doc` is that key, or
 * null for a Page opened on no document; the host takes every door's document from this document's load. A Page acts as Pea does; the receipt names the
 * Page and the document. Anything the host refuses is thrown with the host's words: shown across the top of the page
 * when it stands alone, and posted to the app when it is framed there.
 *
 * The host refuses a browser request that does not name the runtime that served the page. Every door here names
 * it; a page's own request to its host goes through `pe.fetch(url, init)` (same signature as `fetch`).
 */
(() => {
  /*pe:offline-state:start*/
  // The export embeds this same reducer/replay path with an offline transport.
  // reduce(state, event, { origin, seq, at }); declare agent events in script#pe-agent[type="application/json"].
  // k.fire(event) waits for a committed row; nav and local event types stay in this tab.
  function installPageState(pe, io) {
    let mounted = false;
    // Exception to no shims: these refuse in words; they never run a compatibility path.
    const retired = (name) => {
      const message = `This Page uses ${name}, which Pe removed on 2026-11-14. Its state is now one call, pe.state({ reduce, base, render, describe }). Ask Pea to update this Page.`;
      io.refuse?.(message);
      throw Error(message);
    };
    pe.kernel = () => retired("pe.kernel");
    pe.describe = () => retired("pe.describe");
    pe.state = async (options, ...legacy) => {
      if (legacy.length || typeof options?.fire === "function") retired("pe.state(k, {local})");
      const { reduce, base, render = () => {}, describe = () => "", local = [] } = options;
      if (mounted) throw Error("pe.state may be called only once per Page");
      mounted = true;
      const k = { state: base };
      let seq = 0;
      let queue = Promise.resolve();
      const publish = () => io.publish({ seq, text: String(describe(k.state)) });
      const apply = (row) => {
        if (row.seq <= seq) return;
        k.state = reduce(k.state, row.event, { origin: row.origin, seq: row.seq, at: row.at });
        seq = row.seq;
        render(k.state);
      };
      const saved = await io.load();
      if (saved.agentError) {
        if (io.refuse) io.refuse(saved.agentError);
        else console.error(saved.agentError);
      }
      for (const row of saved.events) apply(row);
      seq = saved.seq;
      render(k.state);
      await publish();
      io.follow((row) => {
        if (row.seq <= seq) return;
        apply(row);
        queue = queue
          .then(publish)
          .catch((error) => console.error("pe.state: text not kept", error));
      });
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
        // Only committed rows render, so live and replay receive identical metadata.
        const job = queue.then(async () => {
          await io.append(event);
          // A reply can overtake SSE. Read the prefix before publishing its sequence.
          for (const row of (await io.load(seq)).events) apply(row);
          await publish();
          return true;
        });
        queue = job.catch((error) => console.error("pe.state: event not kept", error));
        return job;
      };
      return k;
    };
  }
  function offlinePage(exported) {
    const pe = {
      exported,
      page: exported.page,
      doc: exported.document?.key ?? null,
      kitReady: Promise.resolve(null),
    };
    pe.target = async () => exported.document && { title: exported.document.title };
    installPageState(pe, {
      load: async () => ({ seq: exported.events.at(-1)?.seq ?? 0, events: exported.events }),
      publish: async () => {},
      follow: () => {},
      append: async () => {
        throw Error("An exported Page cannot append events");
      },
    });
    return pe;
  }
  /*pe:offline-state:end*/

  // The serving host writes `{ header, query, service }` here (pages-route), so the page names the runtime that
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
    const refused = Boolean(m && j && (j.refusal || j.resolution || issue?.code));
    const error = new Error(refused ? m : `${r.status} ${r.statusText}${m ? `: ${m}` : ""}`);
    error.status = r.status;
    if (refused) {
      Object.assign(error, {
        name: "PeRefusal",
        code: j.refusal
          ? j.refusal.code
          : j.resolution?.reason || j.resolution?.kind || issue?.code,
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
    const r = await whenDiscovered(() =>
      client.response("page.call", doorInput({ key: "revit.context.summary", request: {} })),
    );
    if (!r.ok) return fail(r);
    const key = r.headers.get("x-pe-resolved-document-key");
    const fence = r.headers.get("x-pe-resolved-fence");
    if (!key || !fence) throw new Error(`The host named no exact opening of ${target}.`);
    return { key: decodeURIComponent(key), fence: JSON.parse(decodeURIComponent(fence)) };
  };

  /** Compare two acts without turning a document address into an act. */
  pe.sameDocumentAct = (first, second) =>
    !!first?.fence &&
    !!second?.fence &&
    first.key === second.key &&
    first.fence.openId === second.fence.openId &&
    first.fence.incarnationId === second.fence.incarnationId &&
    first.fence.keyEpoch === second.fence.keyEpoch;

  /**
   * Find catalog rows by words, exactly as `pe_find` and the `@` menu do: the host's one catalog and ranker answer,
   * in its order (`/pe/capabilities`, through this page's own `find` door). `kind` narrows (`op`, `script`, `page`, `skill`, `member`, ...). Rows are
   * `{ key, kind, title, description }`; `pe.do(row.key)` runs an `op:` or `script:` row.
   */
  pe.find = async (words = "", { kind } = {}) => {
    const q = new URLSearchParams({ query: words });
    if (kind) q.set("kind", kind);
    const { capabilities } = await json(
      await whenDiscovered(() =>
        client.response("page.find", { ...pageInput(), query: Object.fromEntries(q) }),
      ),
    );
    return capabilities.map(({ key, kind, title, description }) => ({
      key,
      kind,
      title,
      description,
    }));
  };

  /** Run a read on the address's document (`/pages/<slug>/call`). A mutation is refused here by the host; use `pe.do`. */
  pe.read = async (key, request = {}, expectedDocument) =>
    json(
      await whenDiscovered(() =>
        client.response("page.call", doorInput({ key, request, expectedDocument })),
      ),
    );

  /** One act as this page (`/pages/<slug>/act`), waited until its receipt settles; answers the settled row. */
  const act = async (key, input, expectedDocument) => {
    let row = await json(
      await sendAct(() => client.response("page.act", doorInput({ key, input, expectedDocument }))),
    );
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
  };

  /**
   * Run any op. A read answers at once on the address's document; a mutation runs as this page through
   * `/pages/<slug>/act` and waits until its receipt settles. The answer is the op's response either way. A script key
   * (`script:@sample-pod/src/Census.cs`) is `pe.script(key, input)`: the same call, the same answer.
   */
  pe.do = async (key, input = {}, expectedDocument) => {
    if (key.startsWith("script:"))
      return pe.script(key, {
        ...input,
        expectedDocument: expectedDocument ?? input.expectedDocument,
      });
    // `/call` never dispatches a mutation, so asking it again is safe; `act` below is sent once.
    const r = await whenDiscovered(() =>
      client.response("page.call", doorInput({ key, request: input, expectedDocument })),
    );
    if (r.ok) return json(r);
    const wire = await r.json().catch(() => null);
    const answer = wire?.error?.details ?? wire;
    // Only "this is a mutation" moves on to act; a target that names no one document stops here.
    if (!(r.status === 409 && answer && answer.notDispatched && !answer.resolution))
      return fail(r, answer ?? "");
    const row = await act(key, input, expectedDocument);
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
   * `input` is one JSON object the script reads with `Arg<T>("name")`. `mode` is ReadOnly (every change rolls back),
   * WriteTransaction (one host-owned transaction) or NoTransaction (the script owns its transactions); a declared
   * entrypoint runs in the mode pod.json gives it, and inline source runs ReadOnly, unless you say otherwise.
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
    const run = { input, permissionMode: mode ?? permissionMode, timeoutSeconds };
    const row =
      scriptContent === undefined
        ? await act(key, run, expectedDocument)
        : await act(
            "scripting.execute",
            {
              ...run,
              scriptContent,
              permissionMode: run.permissionMode ?? "ReadOnly",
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
      await pe.script(script, { input, mode: "ReadOnly", timeoutSeconds, expectedDocument });
      Object.assign(dry, { ran: true, changes: pe.lastRun?.changes ?? null });
    } catch (error) {
      if (!error.run) throw error;
      dry.why = error.message;
    }
    const before = await read([
      ...new Set([...ids(dry.changes, "modified", "deleted"), ...expect]),
    ]);
    const data = await pe.script(script, { input, mode, timeoutSeconds, expectedDocument });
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

  let streamSeq = 0;
  let rowListener = null;
  const pendingRows = [];
  let stopped = false;
  let retryMs = 1000;
  let heard = Date.now();
  let retry;
  let watchdog;
  const follow = () => {
    if (stopped) return;
    const es = new EventSource(
      streamUrl(client.url("page.events", { ...pageInput(), query: { after: streamSeq } })),
    );
    pe.events = es;
    heard = Date.now();
    es.onopen = () => {
      retryMs = 1000;
      heard = Date.now();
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
  installPageState(pe, {
    refuse: banner,
    load: (after = 0) =>
      whenDiscovered(() =>
        client.response("page.state", { ...pageInput(), query: { after } }),
      ).then(json),
    // The host stamps each row with the document of this Page's load: two Places of one Page share the log.
    append: (event) => sendAct(() => client.response("page.append", pageInput(event))).then(json),
    publish: async (projection) => {
      const r = await whenDiscovered(() => client.response("page.text", pageInput(projection)));
      if (r.status === 409) return; // Another tab published a newer prefix; its text wins.
      if (!r.ok) return fail(r);
    },
    follow: (listen) => {
      rowListener = listen;
      for (const row of pendingRows.splice(0)) listen(row);
    },
  });
  if (pe.slug && typeof EventSource === "function") follow();
  window.addEventListener(
    "pagehide",
    () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(watchdog);
      pe.events?.close();
    },
    { once: true },
  );

  window.pe = pe;
  /** One host-served presentation bundle; pages await this before mounting their instruments. */
  pe.kitReady = new Promise((resolve, reject) => {
    if (!document.head || !document.createElement) return resolve(null);
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = "/pages/kit/pe-kit.css";
    const script = document.createElement("script");
    script.src = "/pages/kit/pe-kit.js";
    let styled = false;
    let loaded = false;
    const ready = () => {
      if (!styled || !loaded) return;
      if (pe.kit) resolve(pe.kit);
      else reject(new Error("Page kit did not expose pe.kit"));
    };
    style.onload = () => {
      styled = true;
      ready();
    };
    style.onerror = () => reject(new Error("Page kit styles could not load from this host"));
    script.onload = () => {
      loaded = true;
      ready();
    };
    script.onerror = () => reject(new Error("Page kit could not load from this host"));
    document.head.append(style, script);
  });
})();
