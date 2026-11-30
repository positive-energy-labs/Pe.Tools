/* pe.js — a page's doors into Revit. One script tag, one global:
 *
 *   <script src="/pages/pe.js"></script>
 *   await pe.target();                                   // the document this page's binding names: { key, title }
 *   await pe.find("show elements");                      // the host's catalog rows ranked by words
 *   await pe.read("revit.context.summary");              // run a read on the bound document; the answer is the op's response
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
 * page is calling from the page's own path (`pe.page` is the key it minted) and which document from the page's
 * binding, set with the chip in SPA chrome (Bind… opens the picker in the app). A page never names its own origin or
 * target. Reads run on the bound document; a write runs as this page under the binding: a person's pin consents to writes on that open document. Anything the host refuses is thrown with
 * the host's words and shown across the top of the page.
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
      doc: exported.document,
      kitReady: Promise.resolve(null),
    };
    pe.target = async (...selector) => {
      if (selector.length) throw Error("An exported Page cannot select another document");
      if (!pe.doc) throw Error("This export has no document reading");
      return pe.doc;
    };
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
    /** The bound document `{ key, title }`, after `pe.target()`. The key is stable across a close and a reopen. */
    doc: null,
    /** The whole record of the last script run: `{ status, diagnostics, output, artifacts, data, … }`. */
    lastRun: null,
  };
  const pageInput = (body) => ({
    params: { slug: pe.slug },
    ...(body === undefined ? {} : { body }),
  });
  /** `fetch` that names this page's runtime on same-origin requests; the host refuses a browser request without it. */
  pe.fetch = (input, init = {}) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      location.href,
    );
    if (url.origin !== location.origin) return fetch(input, init);
    const h = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    h.set(RUNTIME.header, RUNTIME.service);
    return fetch(input, { ...init, headers: h });
  };
  const client = /*pe:client*/ null;
  const nativeView =
    typeof document === "undefined"
      ? null
      : document.querySelector?.('meta[name="pe-native-view"]');
  const nativeProof = nativeView?.getAttribute("content");
  const nativeRequest = nativeProof
    ? { headers: { [RUNTIME.nativeViewHeader]: nativeProof } }
    : undefined;
  const pageResponse = (door, body) => client.response(door, pageInput(body), nativeRequest);
  // EventSource cannot send headers: the runtime rides the query, as the web app's `runtimeStreamUrl` does.
  const streamUrl = (path) => {
    const url = new URL(path, location.href);
    url.searchParams.set(RUNTIME.query, RUNTIME.service);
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
  /** The host's refusal, word for word; one banner, the latest refusal. */
  const banner = (message) => line("pe-refusal", "alert", "#7f1d1d", message);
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
   * The host's own refusal, word for word, is the error message. A door refusal (`refusal.code`, e.g. `grant.required`,
   * `page.unbound`) or a binding that names no one document (`resolution`, `choose: ambiguous`) is also shown on the
   * page and carried on the error as `code`, `refusal` and `resolution`.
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
      banner(m);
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

  /** The host's reading of this page's default slot: binding, resolution, document, and what a write would do. */
  const readTarget = async () => {
    const reading = await json(await whenDiscovered(() => pageResponse("page.target")));
    pe.doc = reading.document;
    return reading;
  };

  /**
   * The document this page's binding names, as the host resolves it now; sets `pe.doc`. A binding that names no one
   * document (no binding, a pinned file open twice or closed) is thrown as a
   * `PeTargetRefusal` with the resolver's word as `code` (`ambiguous`, `document-closed`, `session-gone`, `missing`)
   * and shown on the page; nothing is ever picked for it. Bind the page from the chip.
   */
  pe.target = async (...selector) => {
    // A page no longer names its target; a selector here would be silently ignored, so it is refused.
    if (selector.length)
      throw new Error(
        "pe.target takes no selector: the page's binding names its document (Bind… on the chip)",
      );
    const reading = await readTarget();
    if (reading.resolution.kind === "resolved") return pe.doc;
    const code = reading.resolution.reason || reading.resolution.kind;
    const guidance = nativeProof ? "Reopen the Revit Page." : "Bind it from the chip.";
    const error = new Error(
      reading.resolution.message || `pe.target: this Page names no document (${code}). ${guidance}`,
    );
    Object.assign(error, { name: "PeTargetRefusal", code, resolution: reading.resolution });
    banner(error.message);
    throw error;
  };

  /** Capture the bound document's exact lifetime for a read or a deferred edit. */
  pe.documentAct = async () => {
    const reading = await readTarget();
    const target = reading.resolution?.target;
    if (target?.kind !== "document" || !target.fence)
      throw new Error("The binding names no exact document opening. Bind it from the chip.");
    return { key: target.key, fence: target.fence };
  };

  /** Compare two acts without turning a document address into an act. */
  pe.sameDocumentAct = (first, second) =>
    !!first?.fence &&
    !!second?.fence &&
    first.key === second.key &&
    first.fence.openId === second.fence.openId &&
    first.fence.incarnationId === second.fence.incarnationId &&
    first.fence.keyEpoch === second.fence.keyEpoch;

  const targetOf = (reading) =>
    reading?.resolution?.kind === "resolved" ? reading.resolution.target : null;
  const catalogListeners = new Set();
  let catalogReading;
  let catalogTargetRead;
  let catalogStream;
  const currentCatalogTarget = () => {
    if (catalogReading !== undefined) return Promise.resolve(targetOf(catalogReading));
    return (catalogTargetRead ??= readTarget()
      .then((reading) => {
        if (catalogStream && catalogReading === undefined) catalogReading = reading;
        return targetOf(catalogReading === undefined ? reading : catalogReading);
      })
      .finally(() => {
        catalogTargetRead = undefined;
      }));
  };
  const followCatalogTarget = (listener) => {
    catalogListeners.add(listener);
    if (!catalogStream && pe.slug && typeof EventSource === "function") {
      const stream = new EventSource(
        streamUrl(
          client.url("resources.stream", {
            query: {
              keys: JSON.stringify([{ kind: "page-target", slug: pe.slug }]),
              [RUNTIME.nativeViewQuery]: nativeProof || undefined,
            },
          }),
        ),
      );
      catalogStream = stream;
      stream.onmessage = ({ data }) => {
        if (catalogStream !== stream) return;
        const frame = JSON.parse(data);
        if (frame.kind !== "snapshot" && frame.kind !== "failure") return;
        const reading = frame.value ?? null;
        if (JSON.stringify(catalogReading) === JSON.stringify(reading)) return;
        catalogReading = reading;
        for (const change of catalogListeners) change();
      };
    }
    return () => {
      catalogListeners.delete(listener);
      if (catalogListeners.size > 0) return;
      catalogStream?.close();
      catalogStream = undefined;
      catalogReading = undefined;
    };
  };
  // The target each catalog answer was read for, by row object. A `<pe-do>` handed a `pe.find` row (its `row`
  // property) checks its row still answers the current opening. Weak: an answer nobody holds is not kept.
  const answeredFor = new WeakMap();
  const readCatalog = async (query, target) => {
    const { capabilities } = await json(
      await whenDiscovered(() =>
        client.response("capabilities.find", {
          query: {
            ...query,
            ...(target?.kind === "document" ? { target: target.key } : {}),
            ...(target?.session ? { session: target.session } : {}),
          },
        }),
      ),
    );
    for (const row of capabilities) answeredFor.set(row, target);
    return capabilities;
  };

  /** Find the host's ranked catalog rows, including their icons and availability. */
  pe.find = async (words = "", { kind } = {}) =>
    readCatalog({ query: words, ...(kind ? { kind } : {}) }, await currentCatalogTarget());

  /** Run a read on the bound document (`/pages/<slug>/call`). A mutation is refused here by the host; use `pe.do`. */
  pe.read = async (key, request = {}, expectedDocument) =>
    json(await whenDiscovered(() => pageResponse("page.call", { key, request, expectedDocument })));

  /** One act as this page (`/pages/<slug>/act`), waited until its receipt settles; answers the settled row. */
  const act = async (key, input, expectedDocument, mode, canOpen = () => true) => {
    const outcome = await json(
      await sendAct(() =>
        pageResponse("page.act", {
          key,
          input,
          expectedDocument,
          mode,
          id: crypto.randomUUID(),
        }),
      ),
    );
    if (outcome.kind === "refused")
      throw Object.assign(new Error(outcome.reason), { refusal: outcome });
    if (outcome.kind === "opened") {
      if (canOpen()) {
        if (nativeProof && nativeView.getAttribute("data-surface") === "revit-strip") {
          const native = window.top === window && window.chrome?.webview;
          const id = crypto.randomUUID();
          const opened =
            native &&
            (await new Promise((resolve) => {
              const finish = (ok) => {
                clearTimeout(timer);
                native.removeEventListener("message", reply);
                resolve(ok);
              };
              const reply = ({ data }) => {
                if (data?.kind === "pe.pane-opened" && data.id === id) finish(data.opened === true);
              };
              const timer = setTimeout(() => finish(false), 22000);
              native.addEventListener("message", reply);
              try {
                native.postMessage({
                  kind: "pe.pane-open",
                  id,
                  key,
                  href: outcome.destination.href,
                });
              } catch {
                finish(false);
              }
            }));
          if (!opened) throw Error("The Revit pane could not open this destination.");
        } else {
          window.top.location.assign(outcome.destination.href);
        }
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
        await whenDiscovered(() => client.response("actions.read", { query: { id } })),
      );
    }
    return row;
  };

  /**
   * An op asks the read door first: `/call` never dispatches a mutation, so a discovery 503 there is asked again.
   * Only its typed "this is a mutation" refusal sends the one act. Other keys are acts and go straight to `act`.
   */
  const opAct = async (key, input, expectedDocument, canOpen) => {
    if (key.includes(":") && !key.startsWith("op:"))
      return act(key, input, expectedDocument, undefined, canOpen);
    const r = await whenDiscovered(() =>
      pageResponse("page.call", { key, request: input, expectedDocument }),
    );
    if (r.ok) return { state: "succeeded", result: await json(r) };
    const wire = await r.json().catch(() => null);
    const answer = wire?.error?.details ?? wire;
    // A binding that names no one document stops here; it is not a mutation.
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
    const url = streamUrl(image.imageUrl);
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
  const keepsFocus = (node) => {
    const el = node?.closest?.(
      "input,textarea,select,label,[contenteditable],[data-pe-keep-focus]",
    );
    if (!el) return false;
    if (el.tagName === "LABEL") return keepsFocus(el.control);
    if (el.tagName === "INPUT") return TYPED.test(el.type);
    return el.hasAttribute("contenteditable") ? el.isContentEditable : true;
  };
  /** Hand the keyboard back to the host's drawing window, when one is listening. */
  pe.focusReturn = () => {
    if (window.top === window) window.chrome?.webview?.postMessage({ kind: FOCUS_RETURN });
    else
      window.parent.postMessage(
        { kind: FOCUS_RETURN, ...(nativeProof ? { proof: nativeProof } : {}) },
        location.origin,
      );
  };
  const focusSettled = () => {
    if (document.hasFocus?.() && !keepsFocus(document.activeElement)) pe.focusReturn();
  };
  if (typeof document !== "undefined" && document.addEventListener) {
    window.addEventListener("message", (event) => {
      if (nativeView?.getAttribute("data-surface") === "revit-pane") return;
      if (event.origin !== location.origin || event.data?.kind !== FOCUS_RETURN) return;
      if ([...document.querySelectorAll("iframe")].some((f) => f.contentWindow === event.source))
        pe.focusReturn();
    });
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
   * Popover openings. An opening runs from the first open `popover` element to the last one closing, and has a
   * generation, minted as it starts (`beforetoggle`, which runs before the element shows; `toggle` is queued for
   * later). `pe.shown(popover)` resolves with that generation once the person can actually see the opening, or 0 if
   * it ends first, so a Page acts only on what is on screen. In a browser or pane that is one painted frame later.
   *
   * On a Revit strip the WebView is a child of Revit's ribbon and clipped at the strip's edge. While the Page holds
   * the keyboard and an opening reaches below the strip, native lifts this same WebView (no reload) into a taller
   * window over the canvas, down to the lowest open popover (at most 320px), and drops it back when none reaches
   * below or the keyboard leaves. Every extent message carries the opening's generation; native answers it with
   * "pe.strip-shown" once placed or "pe.strip-collapsed" when it refuses or drops, and an answer for any other
   * generation is ignored, so a late answer never closes or shows a newer opening. A Page's own close tells native
   * through the extent and needs no answer. While lifted, the root keeps the strip's height, so a Page laid out in %
   * of it (not vh) does not move.
   */
  const openPopovers = new Set();
  const visibility = new Set();
  let opening = 0;
  let minted = 0;
  let visible = 0;
  const settleVisibility = () => visibility.forEach((check) => check());
  let strip;
  document.addEventListener(
    "beforetoggle",
    (event) => {
      const el = event.target;
      if (!(el instanceof Element) || !el.hasAttribute("popover")) return;
      if (event.newState === "open") {
        if (!openPopovers.size) opening = ++minted;
        openPopovers.add(el);
        if (strip) strip.opened(el);
        else {
          // ponytail: two frames is "painted" in a browser; JSDOM has no animation frames.
          const frame = window.requestAnimationFrame ?? ((then) => setTimeout(then, 16));
          const mine = opening;
          frame(() =>
            frame(() => {
              if (opening !== mine) return;
              visible = mine;
              settleVisibility();
            }),
          );
        }
      } else if (openPopovers.delete(el)) {
        if (strip) strip.closed(el);
        if (!openPopovers.size) {
          strip?.ended(opening);
          opening = visible = 0;
        }
      }
      settleVisibility();
    },
    true,
  );
  /** Resolves with the opening's generation once `popover` is open and visible to the person (on a Revit strip: once
   * Revit has placed it over the canvas), or 0 if it closes, Revit refuses it, or a newer opening replaces it. */
  pe.shown = (popover) =>
    new Promise((resolve) => {
      const mine = opening;
      const check = () => {
        const done =
          opening !== mine || !openPopovers.has(popover) ? 0 : visible === mine ? mine : -1;
        if (done < 0) return;
        visibility.delete(check);
        resolve(done);
      };
      if (!mine || !openPopovers.has(popover)) return resolve(0);
      visibility.add(check);
      check();
    });

  if (
    window.top === window &&
    nativeView?.getAttribute("data-surface") === "revit-strip" &&
    window.chrome?.webview
  ) {
    const native = window.chrome.webview;
    const root = document.documentElement.style;
    let reach = 0;
    let told = 0; // the generation the last extent was sent for
    let dropped = 0; // an opening native closed, which needs no extent back
    let height = innerHeight;
    const pin = () => {
      const lifted = reach > height && innerHeight > height;
      if (!lifted) height = innerHeight;
      for (const property of ["height", "min-height", "max-height"])
        if (lifted) root.setProperty(property, `${height}px`, "important");
        else root.removeProperty(property);
    };
    const report = () => {
      if (!opening) return;
      const bottom = Math.ceil(
        Math.max(0, ...[...openPopovers].map((el) => el.getBoundingClientRect().bottom)),
      );
      if (bottom === reach && told === opening) return;
      reach = bottom;
      told = opening;
      native.postMessage({ kind: "pe.strip-extent", height: bottom, generation: opening });
    };
    let sizes; // made at the first opening: a Page that never opens a popover needs none
    strip = {
      opened: (el) => (sizes ??= new ResizeObserver(report)).observe(el),
      closed: (el) => sizes?.unobserve(el),
      ended: (generation) => {
        reach = 0;
        if (generation !== dropped && told === generation)
          native.postMessage({ kind: "pe.strip-extent", height: 0, generation });
      },
    };
    addEventListener("resize", () => {
      pin();
      report();
    });
    // The element's box exists once it shows, which `toggle` follows.
    document.addEventListener("toggle", report, true);
    native.addEventListener("message", ({ data }) => {
      if (!opening || data?.generation !== opening) return;
      if (data.kind === "pe.strip-shown") {
        visible = opening;
        settleVisibility();
      } else if (data.kind === "pe.strip-collapsed") {
        dropped = opening;
        for (const el of [...openPopovers]) el.hidePopover();
      }
    });
  }

  const DO_KINDS = ["op", "script", "page", "tool", "revit"];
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
  const pressListeners = new Set();
  const notifyPress = (id, settledRow) => {
    for (const listener of pressListeners) listener(id, settledRow);
  };
  /**
   * `<pe-do key="op:…" mode="safe|full" input='{"…":…}'>` — one catalog act as a button, by exact key: the row's
   * icon, title and description, its refusal, busy while it runs, and that act's own settled receipt. `mode` is
   * for scripts (safe = ReadOnly; full = the declared mode, or WriteTransaction). A document act captures the
   * binding's opening when pressed. Set `element.input` for input built in code. Every press fires a bubbling
   * `pe-do` event whose `detail` is `{ key, state, receipt, error }` once it settles.
   */
  if (typeof customElements !== "undefined" && !customElements.get("pe-do"))
    customElements.define(
      "pe-do",
      class PeDo extends HTMLElement {
        static observedAttributes = ["key"];
        #row = null;
        #seed = null;
        #seen = 0;
        #unfollow;
        #pressChanged = (id, settledRow) => {
          if (this.#row?.id === id && this.#row !== settledRow) this.#ready();
        };
        connectedCallback() {
          pressListeners.add(this.#pressChanged);
          this.#unfollow = followCatalogTarget(() => void this.resolve());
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
          this.button.addEventListener("click", () => void this.press());
          void this.resolve();
        }
        /** A row from a `pe.find` answer: shown at once and in place, with no read of its own, while it answers the
         * current opening. The page hands in each newer answer; a button removed and mounted again reads afresh. */
        set row(row) {
          if (row === this.#seed) return;
          this.#seed = row;
          if (this.button && this.isConnected) void this.resolve();
        }
        disconnectedCallback() {
          pressListeners.delete(this.#pressChanged);
          this.#unfollow?.();
          this.#seed = null;
          this.#row = null;
          ++this.#seen;
        }
        attributeChangedCallback() {
          if (this.button && this.isConnected) void this.resolve();
        }
        #show(state, text) {
          if (state === "running") this.setAttribute("aria-busy", "true");
          else this.removeAttribute("aria-busy");
          this.dataset.state = state;
          this.status.textContent = text;
        }
        #ready() {
          const { row, id } = this.#row;
          const busy = pendingPresses.has(id);
          const off = row.availability?.state === "unavailable";
          this.#disable(busy || off);
          this.#show(
            busy ? "running" : off ? "refused" : "ready",
            busy ? "Running…" : off ? (row.availability.reason ?? "Unavailable") : "",
          );
        }
        async resolve() {
          const key = this.getAttribute("key") ?? "";
          const seen = ++this.#seen;
          const seed = this.#seed?.key === key && answeredFor.has(this.#seed) ? this.#seed : null;
          if (seed && DO_KINDS.includes(seed.kind)) this.#render(seed, answeredFor.get(seed));
          else if (!this.#row || this.#row.id !== pressKey(key, targetOf(catalogReading))) {
            this.#row = null;
            delete this.dataset.receipt;
            this.#disable(true);
            this.label.textContent = key;
            this.icon.hidden = true;
            this.#show("resolving", "");
          }
          let rows, target;
          try {
            target = await currentCatalogTarget();
            if (seen !== this.#seen) return;
            // A seed read for this opening is the answer; any other opening reads the catalog.
            rows =
              seed && pressKey(key, answeredFor.get(seed)) === pressKey(key, target)
                ? [seed]
                : await readCatalog({ key }, target);
          } catch (error) {
            if (seen === this.#seen) this.#refuse(error.message);
            return;
          }
          if (seen !== this.#seen) return;
          const row = rows.find((r) => r.key === key);
          if (!row || !DO_KINDS.includes(row.kind))
            return this.#refuse(
              row ? `${key} is not an action` : `Nothing in the catalog is named ${key}`,
            );
          this.#render(row, target);
        }
        #render(row, target) {
          const id = pressKey(row.key, target);
          // The same opening keeps its status (ready, running, or a receipt) unless the row's availability changed.
          const stands =
            this.#row?.id === id &&
            this.#row.row.availability?.state === row.availability?.state &&
            this.dataset.state !== "resolving";
          if (this.#row?.id === id) Object.assign(this.#row, { row });
          else {
            this.#row = { row, target, id };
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
          if (!stands) this.#ready();
        }
        #refuse(message) {
          this.#row = null;
          this.#disable(true);
          delete this.dataset.receipt;
          this.#show("refused", message);
        }
        /** Runs the action; resolves with its outcome (`{ key, state, receipt, error }`, also sent as the `pe-do`
         * event), or null when it cannot start (not ready, disabled or already running). */
        async press() {
          if (!this.isConnected || !this.#row || this.#disabled()) return null;
          const opening = this.#row;
          const { row, target, id } = opening;
          if (pendingPresses.has(id)) return null;
          pendingPresses.set(id, opening);
          notifyPress(id);
          const isCurrent = () =>
            this.isConnected &&
            this.#row === pendingPresses.get(id) &&
            opening.row.availability?.state !== "unavailable";
          const mode = row.kind === "script" ? (this.getAttribute("mode") ?? undefined) : undefined;
          let detail;
          try {
            const input = this.input ?? JSON.parse(this.getAttribute("input") ?? "{}");
            let expectedDocument;
            if (row.needs !== "nothing") {
              if (target?.kind === "document" && target.fence)
                expectedDocument = { key: target.key, fence: target.fence };
              else if (row.needs !== "session")
                throw Error("The binding names no exact document opening. Bind it from the chip.");
            }
            const receipt =
              row.kind === "script"
                ? await act(row.key, input, expectedDocument, mode, isCurrent)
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
          if (current) {
            this.#disable(false);
            this.dataset.receipt = detail.receipt?.id ?? "";
            this.#show(
              detail.state,
              detail.state === "succeeded"
                ? "Done"
                : `${detail.state}: ${detail.error ?? ""}`.trim(),
            );
            focusSettled();
          }
          notifyPress(id, current ? opening : undefined);
          this.dispatchEvent(new CustomEvent("pe-do", { bubbles: true, detail }));
          return detail;
        }
        #disable(off) {
          if (this.button === this) this.setAttribute("aria-disabled", String(off));
          else this.button.disabled = off;
        }
        #disabled() {
          return this.button === this
            ? this.getAttribute("aria-disabled") === "true"
            : this.button.disabled;
        }
      },
    );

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
      catalogStream?.close();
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
