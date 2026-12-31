(() => {
  const RUNTIME = "__PE_RUNTIME_SLOT__";
  if (typeof RUNTIME !== "object" || RUNTIME === null)
    throw new Error("pe.js was not served by a Pe host; load it from /pages/pe.js");
  const pe = {
    slug: (location.pathname.match(/^\/pages\/([^/]+)/) || [])[1] || "",
    page:
      (typeof document !== "undefined" &&
        document.querySelector?.('meta[name="pe-page"]')?.getAttribute("content")) ||
      null,
    lastRun: null,
  };
  const address = new URLSearchParams(location.search);
  const target = address.get("target");
  const session = address.get("session") || undefined;
  const nativeSurface = address.get("surface");
  const scope = { target: target ?? undefined, session };
  Object.defineProperty(pe, "doc", { value: target, enumerable: true });
  const pageInput = (body) => ({
    params: { slug: pe.slug },
    query: scope,
    body,
  });
  pe.fetch = (input, init = {}) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      location.href,
    );
    if (url.origin !== location.origin) return fetch(input, init);
    const h = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    h.set(RUNTIME.header, RUNTIME.service);
    if (RUNTIME.build) h.set("x-pe-web-build", RUNTIME.build);
    if (pe.slug) h.set("x-pe-page", pe.slug);
    if (address.get("at")) h.set("x-pe-history-point", address.get("at"));
    return fetch(input, { ...init, headers: h });
  };
  const client = "__PE_CLIENT_SLOT__";
  const streamUrl = (path) => {
    const url = new URL(path, location.href);
    url.searchParams.set(RUNTIME.query, RUNTIME.service);
    return url.href;
  };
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
          const moved =
            r.headers.get("x-pe-refusal") === "read.refresh-needed" &&
            tries < DISCOVERY_WAITS.length;
          if ((expiry?.code !== "pod.discovery.exceeded" && !moved) || stopped) return r;
          message = moved
            ? "reading again: the values changed while they were read"
            : `waiting for the Pods folder: ${expiry.message}`;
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
  const fail = async (r, body) => {
    const b = body === undefined ? await r.text().catch(() => "") : body;
    let m = typeof b === "string" ? b : "";
    let j = null;
    try {
      j = typeof b === "string" ? JSON.parse(b) : b;
      if (j.error && typeof j.error === "object")
        j = { ...j.error.details, message: j.error.message };
      m = j.message || j.reason || j.refusal?.detail || j.error || j.title || m;
    } catch {}
    const issue = j?.issues?.[0] ?? j?.evidence?.issues?.[0];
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
  const json = async (r) => {
    if (!r.ok) return fail(r);
    const body = await r.json();
    const capture = r.headers.get("x-pe-capture-url");
    if (capture && body && typeof body === "object")
      Object.assign(body, { captureUrl: capture, captureId: r.headers.get("x-pe-capture-id") });
    return body;
  };

  pe.run = async (request) => {
    const runId = request?.runId ?? crypto.randomUUID();
    const req = { sessionId: session, documentKey: target ?? undefined, ...request, runId };
    const res = await sendAct(() =>
      pe.fetch("/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      }),
    ).catch((e) => {
      throw Object.assign(e, { runId, status: "unknown", effect: "unknown" });
    });
    const body = await json(res);
    const effect = (body.effect ??= body.status === "succeeded" ? "unchanged" : "unknown");
    pe.lastRun = body;
    if (body.status === "succeeded" && effect !== "unknown") return body;
    const msg =
      `Run ${body.runId} ${body.status} (effect: ${effect}): ${body.error || body.verdict || ""}`.trim();
    if (effect !== "unchanged") banner(msg);
    throw Object.assign(new Error(msg), {
      run: body,
      runId: body.runId,
      status: body.status,
      effect,
    });
  };

  pe.target = async () => {
    if (target === null) return null;
    const { document } = await pe.read("revit.context.summary");
    return { title: document.title, kind: document.isFamilyDocument ? "family" : "project" };
  };

  pe.documentAct = async () => {
    if (target === null) throw new Error("This Page was opened on no document.");
    const r = await operationRead("revit.context.summary", {});
    if (!r.ok) return fail(r);
    const opened = openingOf(r);
    if (!opened) throw new Error(`The host named no exact opening of ${target}.`);
    return { key: opened.key, session: opened.session, fence: opened.fence };
  };

  pe.sameDocumentAct = (first, second) =>
    !!first?.fence &&
    !!second?.fence &&
    first.key === second.key &&
    first.fence.openId === second.fence.openId &&
    first.fence.incarnationId === second.fence.incarnationId &&
    first.fence.keyEpoch === second.fence.keyEpoch;

  const catalogListeners = new Set();
  const openingOf = (r) => {
    const key = r.headers.get("x-pe-resolved-document-key");
    const fence = r.headers.get("x-pe-resolved-fence");
    const resolved = r.headers.get("x-pe-resolved-session");
    return key &&
      fence &&
      decodeURIComponent(key) === target &&
      resolved &&
      (!session || session === resolved)
      ? {
          kind: "document",
          key: target,
          session: resolved,
          fence: JSON.parse(decodeURIComponent(fence)),
        }
      : null;
  };
  const catalogChanged = () => {
    answeredFor = new WeakMap();
    for (const change of catalogListeners) change();
  };
  pe.followCatalog = (listener) => {
    catalogListeners.add(listener);
    return () => void catalogListeners.delete(listener);
  };
  let answeredFor = new WeakMap();
  const readCatalog = async (query) => {
    const answers = answeredFor;
    const response = await whenDiscovered(() =>
      client.response("capabilities.find", { query: { ...query, ...scope } }),
    );
    const answer = await json(response);
    const opened = openingOf(response);
    if (query.key?.startsWith("op:")) {
      const key = query.key.slice(3);
      if (Object.hasOwn(RUNTIME.commands, key) || Object.hasOwn(RUNTIME.operations, key))
        answer.capabilities.push({
          key: query.key,
          kind: "op",
          title: key,
          description: key,
          icon: { glyph: "Zap" },
          needs: RUNTIME.commands[key] ?? RUNTIME.operations[key],
        });
    }
    for (const row of answer.capabilities) answers.set(row, opened);
    return answer;
  };

  pe.find = async (words = "", { kind, actions = false } = {}) =>
    readCatalog({
      query: words,
      ...(kind ? { kind } : {}),
      ...(actions ? { actions: "true" } : {}),
    });

  const checkOpening = (expected) => {
    if (expected && (expected.key !== target || !expected.fence))
      throw Error("Expected the opening of this Page's document.");
  };
  let modelReadAt;
  const readModelAt = ({ fence, revision }) => {
    if (
      JSON.stringify(modelReadAt?.fence) !== JSON.stringify(fence) ||
      modelReadAt.revision < revision
    )
      modelReadAt = { fence, revision };
  };
  const operationRead = async (key, request, expected) => {
    checkOpening(expected);
    if (expected && RUNTIME.operations[key] === "nothing")
      throw Error(`'${key}' selects its evidence in its request`);
    const headers = expected && {
      "x-pe-document-fence": encodeURIComponent(JSON.stringify(expected.fence)),
    };
    const args = { key, request, ...(target && { document: target }) };
    const response = await whenDiscovered(() =>
      client.response("reads.value", { body: { read: "operation", args } }, { headers }),
    );
    if (response.ok && expected && !pe.sameDocumentAct(openingOf(response), expected))
      throw Error("The document opening changed. Read it again before acting.");
    return response;
  };
  pe.read = async (key, request = {}, expectedDocument) => {
    const read = key.replace(/^op:/, "");
    if (Object.hasOwn(RUNTIME.operations, read)) {
      const response = await operationRead(read, request, expectedDocument);
      const answer = await json(response);
      const revision = response.headers.get("x-pe-resolved-revision");
      const opened = revision && openingOf(response);
      if (opened) readModelAt({ fence: opened.fence, revision: Number(revision) });
      return answer.value ?? null;
    }
    if (expectedDocument) throw Error(`'${read}' selects its evidence in its request`);
    const answer = await json(
      await whenDiscovered(() => client.response("reads.value", { body: { read, args: request } })),
    );
    return answer.value ?? null;
  };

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

  const act = async (key, input, expectedDocument, canOpen = () => true) => {
    const requestId = crypto.randomUUID();
    const opens = key.startsWith("page:") || (key.startsWith("route:") && key.endsWith(".open"));
    const frameOpen = opens && window.parent && window.parent !== window ? beginFrameOpen() : null;
    let reply = null;
    try {
      if (frameOpen) await frameOpen.ready;
      checkOpening(expectedDocument);
      let opening;
      if (opens) {
        const { hostStart, ticket } = await json(
          await whenDiscovered(() => client.response("places.get", {})),
        );
        opening = { requestId, hostStart, ticket };
      }
      const doKey = key.includes(":") ? key : `op:${key}`;
      const name = doKey.slice(3);
      const needs = RUNTIME.commands[name] ?? RUNTIME.operations[name];
      if (
        doKey.startsWith("op:") &&
        !Object.hasOwn(RUNTIME.commands, name) &&
        RUNTIME.reads.includes(name)
      )
        return { state: "succeeded", result: await pe.read(name, input, expectedDocument) };
      const destination = target
        ? {
            kind: "document",
            key: target,
            session: expectedDocument?.session ?? session,
            fence: expectedDocument?.fence,
          }
        : session && (opens || needs === "session")
          ? { kind: "session", session }
          : needs === "session"
            ? undefined
            : { kind: "host" };
      const body = {
        key: doKey,
        input,
        id: requestId,
        opening,
        target: destination,
        surface: nativeSurface || "web",
      };
      const outcome = doKey.startsWith("op:")
        ? {
            kind: "executed",
            result: {
              kind: "receipt",
              receipt: await json(
                await sendAct(() =>
                  client.response("actions.admit", {
                    body: {
                      id: requestId,
                      key: name,
                      input,
                      target:
                        needs === "nothing"
                          ? { kind: "host" }
                          : needs === "session"
                            ? { kind: "session", session }
                            : destination,
                    },
                  }),
                ),
              ),
            },
          }
        : await json(await sendAct(() => client.response("pages.launch", { body })));
      if (outcome.kind === "refused") {
        banner(outcome.reason, outcome);
        throw Object.assign(new Error(outcome.reason), {
          refusal: outcome,
          code: outcome.code,
          actionId: outcome.actionId,
        });
      }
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
      if (outcome.result.waiting) banner(outcome.result.waiting, { code: "revit.dialog" });
      while (row.state === "running") {
        const rows = await json(
          await whenDiscovered(() =>
            client.response(
              "actions.read",
              { query: { id, wait: 30000 } },
              {
                headers:
                  row.target.kind === "document"
                    ? { "x-pe-document-key": encodeURIComponent(row.target.key) }
                    : {},
              },
            ),
          ),
        );
        if (rows[0]?.id !== id) throw Error(`Action ${id} is unconfirmed. Check its receipt.`);
        row = rows[0];
      }
      if (outcome.result.waiting) banner("");
      return row;
    } catch (error) {
      error.actionId ??= requestId;
      throw error;
    } finally {
      frameOpen?.finish(reply);
    }
  };

  pe.do = async (key, input = {}, expectedDocument) => {
    if (key.startsWith("script:")) {
      if (
        input !== undefined &&
        (typeof input !== "object" || input === null || Array.isArray(input))
      )
        throw new Error("pe.do script options must be a plain object.");
      return pe.script(key, {
        ...input,
        ...(expectedDocument !== undefined ? { expectedDocument } : {}),
      });
    }
    const row = await act(key, input, expectedDocument);
    const waiting = row.suggestionsWaiting ? { suggestionsWaiting: row.suggestionsWaiting } : {};
    if (row.state !== "succeeded")
      throw Object.assign(
        new Error(`${key} ${row.state}: ${row.message || row.error || ""}`.trim()),
        { actionId: row.id, targets: row.targets, state: row.state, ...waiting },
      );
    if (row.targets) return { ...row.result, targets: row.targets, actionId: row.id, ...waiting };
    return row.result?.previewOnly
      ? { ...row.result, previewRef: row.id, ...waiting }
      : row.suggestionsWaiting && row.result && typeof row.result === "object"
        ? { ...row.result, ...waiting }
        : row.result;
  };

  const scriptKey = (path) => {
    const at = /^page:@([^/]+)\/(pages\/[^/]+)$/.exec(pe.page || "");
    if (!at || at[1] === "pages") return null;
    const base = path.startsWith("./") || path.startsWith("../") ? `${at[2]}/` : "";
    const member = decodeURIComponent(new URL(path, `http://pod/${base}`).pathname.slice(1));
    return `script:@${at[1]}/${member}`;
  };

  const SCRIPT_OPTION_KEYS = new Set([
    "input",
    "rollback",
    "allowIrreversible",
    "timeoutSeconds",
    "expectedDocument",
  ]);
  const DIFF_OPTION_KEYS = new Set([
    "script",
    "input",
    "timeoutSeconds",
    "expect",
    "expectedDocument",
  ]);
  const assertPlainObject = (value, label) => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error(`${label} must be a plain object.`);
  };
  const validateScriptOptions = (options, allowedKeys, label) => {
    assertPlainObject(options, label);
    for (const key of Object.keys(options)) {
      if (!allowedKeys.has(key))
        throw new Error(
          `${label} does not accept option '${key}'. Scripts own their Revit transactions natively; pass { rollback: true } to pe.script(keyOrPath, { input, rollback: true, expectedDocument }) to preview changes.`,
        );
    }
    if (
      "rollback" in options &&
      options.rollback !== undefined &&
      typeof options.rollback !== "boolean"
    )
      throw new Error(`${label} option 'rollback' must be a boolean.`);
    if (
      "allowIrreversible" in options &&
      options.allowIrreversible !== undefined &&
      typeof options.allowIrreversible !== "boolean"
    )
      throw new Error(`${label} option 'allowIrreversible' must be a boolean.`);
    if (options.rollback && options.allowIrreversible)
      throw new Error(`${label} cannot combine 'rollback' with 'allowIrreversible'.`);
    if (
      "timeoutSeconds" in options &&
      options.timeoutSeconds !== undefined &&
      (typeof options.timeoutSeconds !== "number" || !Number.isFinite(options.timeoutSeconds))
    )
      throw new Error(`${label} option 'timeoutSeconds' must be a finite number.`);
  };

  pe.script = async (keyOrPath, options = {}) => {
    validateScriptOptions(options, SCRIPT_OPTION_KEYS, "pe.script");
    const { input, rollback, allowIrreversible, timeoutSeconds, expectedDocument } = options;
    const inline = keyOrPath.includes("\n") || !/^script:@|\.csx?$/i.test(keyOrPath);
    let key = inline || keyOrPath.startsWith("script:@") ? keyOrPath : scriptKey(keyOrPath);
    let scriptContent = inline ? keyOrPath : undefined;
    if (key === null) {
      const r = await whenDiscovered(() =>
        pe.fetch(new URL(keyOrPath, location.href), { cache: "no-store" }),
      );
      if (!r.ok) return fail(r);
      scriptContent = await r.text();
    }
    const body = {
      ...(input === undefined ? {} : { input }),
      ...(rollback === undefined ? {} : { rollback }),
      ...(allowIrreversible === undefined ? {} : { allowIrreversible }),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    };
    const row =
      scriptContent === undefined
        ? await act(key, body, expectedDocument)
        : await act("op:scripting.execute", { ...body, scriptContent }, expectedDocument);
    const answered = row.result ?? row.evidence?.result;
    const record = answered && typeof answered === "object" ? answered : null;
    pe.lastRun = record;
    if (row.state === "succeeded" && record?.status === "Succeeded") {
      if (record.changes?.after) readModelAt(record.changes.after.basis);
      return record.data ?? null;
    }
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

  pe.reading = async (source, run) => {
    const rows = await run();
    return { source, at: Date.now(), rows };
  };

  pe.diff = async (run, parameterNames = []) => {
    if (
      Array.isArray(run) ||
      typeof run !== "object" ||
      run === null ||
      typeof run.script !== "string"
    )
      throw new Error(
        'pe.diff takes the run itself: pe.diff({ script: "heals/x.csx", input, expect: [ids], expectedDocument }, parameterNames).',
      );
    if ("rollback" in run && run.rollback !== undefined)
      throw new Error(
        "pe.diff does not support rollback because it reads after-values after Revit finishes; use pe.script(keyOrPath, { input, rollback: true, expectedDocument }) to preview changes.",
      );
    validateScriptOptions(run, DIFF_OPTION_KEYS, "pe.diff");
    const { script, input, timeoutSeconds, expect = [], expectedDocument } = run;
    if (!expectedDocument)
      throw new Error("pe.diff requires the document act that produced its input.");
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
    const ids = (changes, ...kinds) =>
      kinds.flatMap((kind) => (changes?.[kind]?.elements || []).map((element) => element.id));
    const before = await read([...new Set(expect)]);
    const data = await pe.script(script, { input, timeoutSeconds, expectedDocument });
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
      elements,
      rows,
      unchanged,
      unread,
      truncated: total(changes) > elements.length || elements.length > cap,
    };
  };

  const FOCUS_RETURN = "pe.focus-return";
  const TYPED =
    /^(?:text|search|email|url|tel|password|number|date|datetime-local|month|week|time)$/;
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
  const keepsFocus = (node) => {
    if (near(node, "[data-pe-keep-focus]")) return true;
    let html = node;
    while (html && platform(HTMLElement, "isContentEditable", html) === undefined)
      html = platform(Node, "parentElement", html);
    if (html && platform(HTMLElement, "isContentEditable", html)) return true;
    if (field(near(node, "input,textarea,select"))) return true;
    const label = near(node, "label");
    return !!label && field(platform(HTMLLabelElement, "control", label));
  };
  pe.focusReturn = () => {
    if (window.top === window) window.chrome?.webview?.postMessage({ kind: FOCUS_RETURN });
    else window.parent.postMessage({ kind: FOCUS_RETURN }, location.origin);
  };
  const focusSettled = () => {
    if (document.hasFocus?.() && !keepsFocus(document.activeElement)) pe.focusReturn();
  };
  if (typeof document !== "undefined" && document.addEventListener) {
    const returnAfterClick = (event) => {
      if (!event.isTrusted || keepsFocus(event.target)) return;
      const before = document.activeElement;
      setTimeout(() => {
        const now = document.activeElement;
        if (now === before || !keepsFocus(now)) pe.focusReturn();
      });
    };
    document.addEventListener("click", returnAfterClick, { capture: true });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) pe.focusReturn();
    });
  }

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
    const isPopover = (el) => {
      try {
        return Element.prototype.hasAttribute.call(el, "popover");
      } catch {
        return false;
      }
    };
    const hide = (el) => {
      try {
        HTMLElement.prototype.hidePopover.call(el);
      } catch {}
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
    addEventListener("blur", () => {
      for (const el of document.querySelectorAll("[popover]")) hide(el);
    });
    let sizes;
    document.addEventListener(
      "toggle",
      (event) => {
        const el = event.target;
        if (!isPopover(el)) return;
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
  const pendingPresses = new Map();
  const pressListeners = new Set();
  const notifyPress = (id, settledRow) => {
    for (const listener of pressListeners) listener(id, settledRow);
  };
  const UNSUPPORTED_DO_ATTRIBUTES = ["mode", "permission-mode", "permissionmode", "rollback"];
  const DO_SCRIPT_INPUT_KEYS = new Set([
    "input",
    "rollback",
    "allowIrreversible",
    "timeoutSeconds",
  ]);
  if (typeof customElements !== "undefined" && !customElements.get("pe-do"))
    customElements.define(
      "pe-do",
      class PeDo extends HTMLElement {
        static observedAttributes = ["key", ...UNSUPPORTED_DO_ATTRIBUTES];
        #row = null;
        #receipt = null;
        #seed = null;
        #seen = 0;
        #problem;
        #queued = null;
        #unfollow;
        #pressChanged = (id, settledRow) => {
          if (this.#row?.id === id && this.#row !== settledRow) this.#ready();
        };
        connectedCallback() {
          if (this.#unfollow) return void this.resolve();
          pressListeners.add(this.#pressChanged);
          this.#unfollow = pe.followCatalog(() => void this.resolve());
          if (this.button) {
            void this.resolve();
            return;
          }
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
          void this.resolve();
        }
        set row(row) {
          if (row === this.#seed) return;
          this.#seed = row;
          if (this.button && this.isConnected) void this.resolve();
        }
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
        attributeChangedCallback(name) {
          if (!this.button || !this.isConnected) return;
          if (name === "key") void this.resolve();
          else if (this.#row) this.#ready();
          else {
            const attrError = this.#attributeError();
            if (attrError) this.#refuse(attrError);
            else void this.resolve();
          }
        }
        #attributeError() {
          const bad = UNSUPPORTED_DO_ATTRIBUTES.find((name) => this.hasAttribute(name));
          if (!bad) return null;
          return bad === "rollback"
            ? "<pe-do> does not support a 'rollback' attribute; pass { rollback: true } in input or call pe.script(keyOrPath, { input, rollback: true, expectedDocument })."
            : `<pe-do> does not support '${bad}'; script modes were removed. Pass { rollback: true } in input or call pe.script(keyOrPath, { input, rollback: true, expectedDocument }) to preview changes.`;
        }
        #show(state, text, busy = false) {
          if (busy) this.setAttribute("aria-busy", "true");
          else this.removeAttribute("aria-busy");
          this.dataset.state = state;
          this.status.textContent = text;
          this.status.title = text;
        }
        #ready() {
          const { row, id } = this.#row;
          const busy = pendingPresses.has(id);
          const attrError = this.#attributeError();
          this.#disable(busy || this.#blocked(this.#row));
          if (attrError) this.#show("refused", attrError, busy);
          else if (this.#problem) this.#show("refused", this.#problem, busy);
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
            if (!seed) {
              await Promise.resolve();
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
            const glyphs = "__PE_GLYPHS_SLOT__";
            const name = Object.hasOwn(glyphs.assets, row.icon.glyph)
              ? row.icon.glyph
              : glyphs.fallback[row.kind];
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
          };
        }
        press() {
          if (!this.isConnected || !this.#row) return undefined;
          const opening = this.#row;
          if (this.#blocked(opening) || pendingPresses.has(opening.id)) return undefined;
          const clicked = {
            id: opening.id,
            ...this.#pressInput(),
          };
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
          this.#receipt = null;
          notifyPress(opening.id);
          return { key: opening.row.key, settled: this.#run(opening, clicked) };
        }
        async #run(opening, clicked) {
          const { row, target, id } = opening;
          const isCurrent = () =>
            this.isConnected && this.#row === pendingPresses.get(id) && !this.#blocked(opening);
          let detail;
          try {
            const attrError = this.#attributeError();
            if (attrError) throw Error(attrError);
            const input = clicked.input ?? JSON.parse(clicked.inputText ?? "{}");
            if (row.kind === "script")
              validateScriptOptions(input, DO_SCRIPT_INPUT_KEYS, "<pe-do> script input");
            let expectedDocument;
            if (row.needs !== "nothing") {
              if (target?.kind === "document" && target.fence)
                expectedDocument = {
                  key: target.key,
                  session: target.session,
                  fence: target.fence,
                };
              else if (row.needs !== "session")
                throw Error("This Page has no open document to act on.");
            }
            const receipt = await act(row.key, input, expectedDocument, isCurrent);
            const run = row.kind === "script" ? (receipt.result ?? receipt.evidence?.result) : null;
            const state = run && run.status !== "Succeeded" ? "failed" : receipt.state;
            const why = run?.diagnostics
              ?.find((d) => d.severity === "Error")
              ?.message.split("\n")[0];
            detail = { key: row.key, state, receipt, error: why ?? receipt.error ?? null };
          } catch (error) {
            detail = {
              key: row.key,
              state: "refused",
              receipt: null,
              error: error.message,
              actionId: error.actionId,
            };
          }
          const current = isCurrent();
          pendingPresses.delete(id);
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
              console.error("pe-do: could not return focus after a run", error);
            }
          }
          notifyPress(id, current ? opening : undefined);
          this.dispatchEvent(new CustomEvent("pe-do", { bubbles: true, detail }));
          return detail;
        }
        #blocked(opening) {
          return !!this.#attributeError() || !!this.#problem || unavailable(opening.row);
        }
        #disable(off) {
          if (this.button === this) this.setAttribute("aria-disabled", String(off));
          else this.button.disabled = off;
        }
      },
    );

  let streamOpened = false;
  let stopped = false;
  let retryMs = 1000;
  let heard = Date.now();
  let retry;
  let watchdog;
  const follow = () => {
    if (stopped) return;
    const es = new EventSource(streamUrl(client.url("page.events", pageInput())));
    pe.events = es;
    heard = Date.now();
    es.onopen = () => {
      retryMs = 1000;
      heard = Date.now();
      workChanged(null);
      readingChanged(null);
      if (streamOpened) catalogChanged();
      streamOpened = true;
    };
    es.addEventListener("ping", () => {
      heard = Date.now();
    });
    es.addEventListener("catalog", () => {
      heard = Date.now();
      catalogChanged();
    });
    es.addEventListener("work", (message) => {
      heard = Date.now();
      workChanged(JSON.parse(message.data));
    });
    es.addEventListener("reading", (message) => {
      heard = Date.now();
      readingChanged(JSON.parse(message.data));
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
  const workListeners = new Set();
  const workChanged = (key) => {
    for (const changed of workListeners) changed(key);
  };
  const readingListeners = new Set();
  const readingChanged = (dep) => {
    for (const changed of readingListeners) changed(dep);
  };
  const subjectOf = (id) =>
    `UniqueId:${String(id).replace(/[%:~@#/]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
  const elementOf = (subject) =>
    /^UniqueId:[^~@#]*$/.test(subject) ? decodeURIComponent(subject.slice(9)) : subject;
  const podOf = (call, instead = "") => {
    const pod = /^page:@([^/]+)\/pages\//.exec(pe.page || "")?.[1];
    if (!pod) throw new Error(`${call} is for a Page inside a Pod. ${instead}`.trim());
    return pod;
  };
  const noModel = "This Page was opened on no model";
  const consumed = new WeakMap();
  pe.consume = async (name, { request = {}, expectedDocument } = {}) => {
    const pod = podOf("pe.consume");
    if (target === null) return { ok: false, reason: noModel };
    if (Object.hasOwn(RUNTIME.operations, name)) {
      const declared = await pe.read("pods.product", { pod });
      if (!declared?.consumes.includes(name))
        return {
          ok: false,
          reason: `pod.json of '${pod}' does not declare that it consumes '${name}'.`,
        };
      return pe.read(name, request, expectedDocument).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, reason: error.message }),
      );
    }
    const answer = await pe.read("readings.value", { name, document: target });
    if (!answer.ok) return answer;
    const rows = answer.rows.map(({ subject, ...shown }) => {
      const row = { element: elementOf(subject), ...shown };
      consumed.set(row, { reading: name, subject, values: structuredClone(row.values) });
      return row;
    });
    return { ...answer, rows };
  };
  pe.followReading = (name, listener) => {
    const heard = [null, `document:${target}`, `reading:${name}/${target}`];
    const hear = (changed) => void (heard.includes(changed) && listener());
    readingListeners.add(hear);
    const unfollow = pe.followCatalog(() => listener());
    return () => {
      readingListeners.delete(hear);
      unfollow();
    };
  };
  let publishing = Promise.resolve();
  const publish = async (name, rows) => {
    podOf("pe.publish");
    if (target === null) return { ok: false, error: noModel };
    const body = {
      name,
      document: target,
      ...(modelReadAt !== undefined && { readAt: modelReadAt }),
      rows: rows && rows.map(({ element, ...row }) => ({ subject: subjectOf(element), ...row })),
    };
    const sent = publishing.then(() =>
      sendAct(() => client.response("readings.publish", { body })).then(json),
    );
    publishing = sent.catch(() => {});
    return sent;
  };
  pe.publish = (name, rows) => publish(name, [...rows]);
  pe.withdraw = (name) => publish(name, null);
  const view = (route, query) =>
    whenDiscovered(() => client.response("work.get", { params: { route }, query })).then((r) =>
      r.status === 404 ? null : json(r),
    );
  const inTurn = (run) => {
    let running = Promise.resolve();
    let waiting = null;
    return () =>
      (waiting ??= running = running
        .catch(() => {})
        .then(() => {
          waiting = null;
          return run();
        }));
  };
  const editCells = (edits, seen, label, product) =>
    sendAct(() =>
      client.response("cells.edit", {
        body: {
          product,
          edits,
          seen,
          meta: { surface: { kind: "page", id: pe.page }, gestureId: crypto.randomUUID() },
          ...(label && { label }),
        },
      }),
    ).then(json);
  const timeline = (works) => pe.read("work.timeline", { works });
  const step = async (works, direction, refresh) => {
    const [first] = works;
    if (!first) return { ok: false, error: "This Page keeps no drafts" };
    const history = await timeline(works);
    const expected = history[direction];
    if (!expected)
      return {
        ok: false,
        error: history.refusal[direction] ?? `You have nothing to ${direction} here`,
      };
    const answer = await sendAct(() =>
      client.response("work.history", {
        params: { route: first.route },
        query: first.file
          ? { file: `${first.file.home}/${first.file.path}` }
          : { target: first.target },
        body: { works, direction, expected },
      }),
    ).then(json);
    await refresh();
    return { ...answer, ok: answer.ok !== false, label: expected.label };
  };
  pe.parameters = async ({ onChange } = {}) => {
    if (target === null) throw Error(noModel);
    const route = "parameter-values";
    const listeners = new Set(onChange ? [onChange] : []);
    let draft;
    const refresh = inTurn(async () => {
      const next = await view(route, { target });
      if (!next) throw Error("Parameter Work is unavailable");
      if (draft?.handle.revision === next.handle.revision) return;
      draft = next;
      for (const listener of listeners) listener(parameters);
    });
    const changed = (key) => {
      if (!key || (key.route === route && key.target === target)) refresh().catch(console.error);
    };
    const stage = async (edits, label, seen) => {
      const answer = await editCells(edits, [seen], label).catch((e) => ({
        ok: false,
        error: String(e),
      }));
      await refresh();
      return {
        ...answer,
        refused: answer.cells ?? [],
        revision: draft.handle.revision,
        stale: answer.code === "stale_revision",
      };
    };
    const edit = (changes, label, seen = draft.handle) =>
      stage(
        changes.map(({ target: owner, ...write }) => ({
          ...write,
          target: { ...(owner.ownerKind ? { canonical: owner } : owner), at: "parameter" },
        })),
        label,
        seen,
      );
    const preview = async (command, input) => ({
      ...(await pe.do(command, input)),
      input,
    });
    const apply = async (command, plan) => {
      try {
        return await pe.do(
          command,
          { ...plan.input, previewRef: plan.previewRef },
          plan.seal.documentMark,
        );
      } finally {
        await refresh().catch(console.error);
      }
    };
    function Table({ ariaLabel, height = 220, onDone, ...grid }) {
      const {
        h,
        useEffect,
        useState,
        useSyncExternalStore,
        Button,
        Grid,
        PutBackList,
        OutcomeLine,
      } = pe.ui;
      const snapshot = useSyncExternalStore(parameters.subscribe, parameters.getSnapshot);
      const [name] = useState(() => `--pe.parameters.write-${crypto.randomUUID()}`);
      const [history, setHistory] = useState();
      const [written, setWritten] = useState();
      const [outcome, setOutcome] = useState();
      const report = (r) =>
        setOutcome(r.ok ? null : { kind: "refused", text: r.cells?.[0]?.reason ?? r.error });
      const fail = (e) =>
        setOutcome(pe.ui.targetOutcome(e.targets, String(e), e.suggestionsWaiting));
      const table = pe.ui.useParameterTable(parameters, grid, report);
      useEffect(() => {
        let live = true;
        const read = async () => {
          const [timeline, receipts] = await Promise.all([
            parameters.timeline(),
            parameters.written(),
          ]);
          if (!live) return;
          setHistory(timeline);
          setWritten(receipts.values);
        };
        read().catch((e) => live && fail(e));
        return () => {
          live = false;
        };
      }, [snapshot]);
      const move = (dir) => parameters[dir]().then(report, fail);
      const confirm = async (plan, rows) => {
        try {
          const r = await (rows ? parameters.putBack(plan) : parameters.apply(plan));
          return rows
            ? pe.ui.restored(rows, r, r.targets)
            : pe.ui.targetOutcome(r.targets, undefined, r.suggestionsWaiting);
        } catch (e) {
          return pe.ui.targetOutcome(e.targets, String(e), e.suggestionsWaiting);
        } finally {
          onDone?.();
        }
      };
      return h(
        pe.ui.Fragment,
        null,
        h(
          "div",
          { className: "flex flex-wrap items-center gap-gutter" },
          h(
            "span",
            { "data-work-rev": parameters.revision },
            `rev ${parameters.revision} · ${table.targets.length} staged`,
          ),
          ...["undo", "redo"].map((dir) =>
            h(Button, {
              key: dir,
              "data-action": dir,
              label: dir === "undo" ? "Undo" : "Redo",
              kind: "quiet",
              refusal: history?.[dir] ? null : (history?.refusal[dir] ?? "No history"),
              onPress: () => move(dir),
            }),
          ),
          outcome && h(OutcomeLine, outcome),
          h(Button, {
            name,
            label: "Preview",
            "data-action": "preview",
            refusal: table.refusal,
            plan: async () => {
              setOutcome(null);
              const plan = await parameters.plan({ targets: table.targets });
              const shown = table.present(plan);
              const left = plan.suggestionsWaiting
                ? `${plan.suggestionsWaiting} ${plan.suggestionsWaiting === 1 ? "suggestion" : "suggestions"} left waiting`
                : "";
              return {
                ...shown,
                sentence: [shown.sentence, left].filter(Boolean).join(" · "),
                apply: () => confirm(plan),
              };
            },
          }),
        ),
        h(Grid, { ...table.grid, ariaLabel, height, onUndo: () => move("undo") }),
        table.review,
        written &&
          h(PutBackList, {
            rows: written,
            all: true,
            empty: "No confirmed writes yet.",
            plan: async (values) => {
              const plan = await parameters.planPutBack({ values });
              return async () => {
                const result = await confirm(plan, values);
                setOutcome(result);
                return result;
              };
            },
          }),
      );
    }
    const parameters = {
      Table,
      get handle() {
        return draft.handle;
      },
      get key() {
        return draft.handle.key;
      },
      get revision() {
        return draft.handle.revision;
      },
      get doc() {
        return draft.doc;
      },
      get targets() {
        return draft.doc.targets;
      },
      getSnapshot: () => draft,
      refresh,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {
        workListeners.delete(changed);
        listeners.clear();
      },
      edit,
      stage: edit,
      timeline: () => timeline([draft.handle.key]),
      undo: () => step([draft.handle.key], "undo", refresh),
      redo: () => step([draft.handle.key], "redo", refresh),
      plan: ({ targets } = {}) => {
        if (!Array.isArray(targets)) throw Error("Choose the visible parameter targets first");
        return preview("sheet.plan", { work: draft.handle, targets });
      },
      apply: (plan) => apply("sheet.apply", plan),
      written: (input) => pe.do("sheet.written", input),
      async planPutBack({ values: selected }) {
        const values = selected.map(({ receipt, value, ...target }) => {
          const { uniqueId, parameterId } = value?.wrote ?? target;
          return { receipt, uniqueId, parameterId };
        });
        const to = { at: "cell", product: route, cell: "putBack" };
        const staged = await stage([{ target: to, value: { values } }], "Put back", draft.handle);
        if (!staged.ok) throw Object.assign(Error(staged.error), staged);
        return preview("sheet.plan-put-back", { work: staged.drafts[0] });
      },
      putBack: (plan) => apply("sheet.put-back", plan),
      evidence: (input) => pe.do("decisions.read", input),
      citationUrl: ({ sha256, page }) =>
        streamUrl(
          client.url("decisions.citation", { params: { sha256 }, query: { document: target } }),
        ) + (page ? `#page=${page}` : ""),
    };
    workListeners.add(changed);
    try {
      await refresh();
      return parameters;
    } catch (error) {
      parameters.dispose();
      throw error;
    }
  };
  pe.cells = async (render = () => {}) => {
    const pod = podOf(
      "pe.cells",
      `A scratch Page stores nothing. For a diagram or an explainer that is right: keep the choice in a variable while the Page is open. If this is a tool, or must remember a choice after a reload, it takes two steps. 1. In a TypeScript commit run, move this Page into a new Pod with host("actions.admit", { body: { id: crypto.randomUUID(), key: "pod.promote", target: { kind: "host" }, input: { page: "${pe.slug}", id: "<pod-id>" } } }). 2. Declare each value under cells in that Pod's pod.json, then call pe.cells in its Page. Promotion alone declares no cells. A cell is kept on this computer: coworkers do not see it, and a Pe.Tools update may clear it while Pe is in beta. If the choice must last, write it to a Revit parameter or a file in the project folder.`,
    );
    const held = { work: null, settings: null, product: null, drafts: {} };
    const setting = (name) => held.settings?.declared?.[`${pod}.${name}`]?.home;
    const loadDrafts = inTurn(async () => {
      const { settings } = held;
      const work = target === null ? null : await view(pod, { target });
      const homes = { user: "user", firm: "firm", project: settings.projectHome };
      const declares = Object.keys(settings.declared ?? {}).some((name) =>
        name.startsWith(`${pod}.`),
      );
      const drafts = Object.fromEntries(
        await Promise.all(
          Object.entries(homes).map(async ([tier, home]) => [
            tier,
            declares && home
              ? await view("settings", { file: `${home}/Settings/${pod}.json` })
              : null,
          ]),
        ),
      );
      Object.assign(held, { work, drafts });
    });
    const load = inTurn(async () => {
      const settings = await pe.read(
        "settings.machine",
        target === null ? {} : { document: target },
      );
      const product = await pe.read("pods.product", { pod });
      Object.assign(held, { settings, product });
      await loadDrafts();
    });
    let sending = Promise.resolve();
    const own = new Map();
    const named = (key) =>
      key.file ? `${key.file.home}/${key.file.path}` : `${key.route}@${key.target}`;
    const send = async (changes, label) => {
      const seen = new Map();
      const refused = [];
      const edits = [];
      for (const { cell, value, at } of changes) {
        const home = setting(cell);
        const draft = home ? held.drafts[at ?? "user"] : held.work;
        if (!draft) {
          refused.push({
            cell,
            at,
            reason: home
              ? `No ${at ?? "user"} settings file is open for this Page`
              : target === null
                ? "This Page was opened on no model, so it keeps no drafts"
                : `Nothing declares '${pod}' cells. Check pod.json.`,
          });
          continue;
        }
        const revision = own.get(named(draft.handle.key)) ?? draft.handle.revision;
        seen.set(draft, { ...draft.handle, revision });
        const to = home
          ? { at: "setting", tier: at ?? "user", owner: pod, path: home.path }
          : {
              at: "cell",
              product: pod,
              cell,
              ...(at !== undefined && { subject: subjectOf(at) }),
            };
        edits.push({
          target: to,
          ...(value == null
            ? { clear: true }
            : typeof value === "string"
              ? { text: value }
              : { value }),
        });
      }
      if (refused.length) return { ok: false, error: "A cell was refused.", refused };
      const wire = await editCells(edits, [...seen.values()], label, pod);
      for (const { key, revision } of wire.drafts ?? []) own.set(named(key), revision);
      await loadDrafts();
      render(cells);
      if (wire.ok) return { ok: true, ...(wire.kept && { kept: wire.kept }) };
      return {
        ok: false,
        error: wire.error,
        refused: (wire.cells ?? []).map(({ target: to, reason }) => ({
          cell: to.cell ?? to.path?.at(-1) ?? to.parameter,
          at: to.subject ? elementOf(to.subject) : (to.tier ?? to.element),
          reason,
        })),
      };
    };
    const inOrder = (run) => {
      const mine = (sending = sending.catch(() => {}).then(() => run()));
      return mine.finally(() => sending === mine && own.clear());
    };
    const fields = new Map();
    const saw = new Map();
    const team = async (name, key, input) => {
      const cell = held.product?.cells[name];
      const error =
        target === null
          ? noModel
          : !cell
            ? `pod.json declares no cell '${name}'`
            : !cell.record
              ? `The cell '${name}' is not marked "record": true in pod.json, so it cannot be recorded`
              : null;
      if (error) return { ok: false, error };
      try {
        const row = await act(
          key,
          input(cell),
          key === "decisions.record" ? await pe.documentAct() : undefined,
        );
        return row.state === "succeeded"
          ? { ok: true, result: row.result }
          : { ok: false, error: row.message || row.error || `${key} ${row.state}` };
      } catch (failure) {
        return { ok: false, error: failure.message };
      }
    };
    const visible = (cell) => {
      const { edit, suggestion } = cell ?? {};
      if (!edit && !suggestion) return;
      return {
        ...(edit && { value: edit.value ?? null, by: edit.by }),
        ...(suggestion && { suggestion: { value: suggestion.value ?? null, by: suggestion.by } }),
      };
    };
    const cells = {
      async recorded(name) {
        if (target !== null) {
          if (!held.settings.projectHome) await load();
          if (!held.settings.projectHome)
            return {
              ok: false,
              error: "This model has no project folder yet, and recorded decisions are kept there.",
            };
        }
        const read = await team(name, "decisions.read", () => ({}));
        if (!read.ok) return read;
        const { decisions, unusable } = read.result;
        const mine = decisions.filter(
          ({ key }) => key.product === pod && key.cell === name && !key.ruling && !key.pair,
        );
        saw.set(name, new Map(mine.map(({ key, replaces }) => [key.subject, replaces])));
        const shown = mine.filter(({ inEffect, contested }) => inEffect || contested);
        const bases = shown.map(({ inEffect }) => inEffect?.decision.basis ?? null);
        const reviews = bases.some(Boolean)
          ? await pe
              .read("readings.check", { document: target, bases })
              .catch(({ message }) =>
                bases.map((basis) => basis && { state: "cant-check", reason: message }),
              )
          : bases;
        const values = shown.map(({ key, inEffect, contested }, i) => ({
          element: elementOf(key.subject),
          value: inEffect?.decision.value,
          unit: inEffect?.decision.unit,
          by: inEffect?.decision.recordedBy,
          at: inEffect?.decision.recordedAt,
          why: inEffect?.decision.why,
          contested,
          review: reviews[i],
        }));
        return { ok: true, values, unusable };
      },
      async record(name, element, options = "") {
        const {
          why = "",
          from = [],
          calc = `${pod}.${name}`,
        } = typeof options === "string" ? { why: options } : options;
        const inputs = [from].flat().map((row) => consumed.get(row));
        if (inputs.includes(undefined))
          return {
            ok: false,
            error:
              "Nothing was recorded. from takes the row objects pe.consume answered, not copies, missing rows or the value of a Revit operation.",
          };
        await sending.catch(() => {});
        const chosen = cells.get(name, element);
        if (held.product?.cells[name]?.record && !chosen?.by)
          return { ok: false, error: "Nothing is chosen for this element yet" };
        const subject = subjectOf(element);
        const { result, ...answer } = await team(name, "decisions.record", ({ label, unit }) => ({
          decision: {
            kind: "value",
            key: { product: pod, cell: name, subject },
            label,
            value: chosen.value,
            ...(unit && { unit }),
            why,
            ...(inputs.length && { basis: { inputs, covers: [subject], calc } }),
          },
          saw: saw.get(name)?.get(subject) ?? [],
          ...(chosen.by === "pea" && { proposedBy: { kind: "pea" } }),
        }));
        if (answer.ok) {
          if (!saw.has(name)) saw.set(name, new Map());
          saw.get(name).set(subject, result.standing.replaces);
        }
        return answer;
      },
      problems: () => held.work?.problems ?? [],
      get(name, element) {
        const home = setting(name);
        if (home) {
          const saved = held.settings.cells.find((cell) => cell.binding === `${pod}.${name}`);
          const staged = Object.entries(held.drafts).flatMap(([tier, draft]) => {
            const cell = visible(draft?.doc?.fields?.[`/${home.path.join("/")}`]);
            return cell ? [{ tier, ...cell }] : [];
          });
          return { value: saved?.value, by: saved?.source, ...(staged.length && { staged }) };
        }
        const kept = held.work?.doc?.[name];
        return visible(element === undefined ? kept : kept?.[subjectOf(element)]);
      },
      elements(name) {
        return Object.entries(held.work?.doc?.[name] ?? {}).flatMap(([subject, cell]) => {
          const shown = visible(cell);
          return shown ? [{ element: elementOf(subject), ...shown }] : [];
        });
      },
      set: (name, value, at) => cells.edit([{ cell: name, value, at }]),
      edit: (changes, label) => inOrder(() => send(changes, label)),
      field(name, at, { part, label = held.product?.cells[name]?.label ?? name } = {}) {
        const id = JSON.stringify([name, at, part]);
        if (fields.has(id)) return fields.get(id);
        const kept = () => {
          const cell = cells.get(name, at);
          return (
            cell?.staged?.find(
              (e) => e.tier === (at ?? "user") && (e.suggestion || e.value !== null),
            ) ?? cell
          );
        };
        const now = () => {
          const cell = kept();
          const value = (cell?.suggestion ?? cell)?.value;
          return String((part ? value?.[part] : value) ?? "");
        };
        let text, from, clash, trouble, sent;
        const field = {
          get suggestion() {
            return kept()?.suggestion;
          },
          get text() {
            return text ?? (now() || null);
          },
          get says() {
            if (!clash) {
              if (text !== undefined || !field.suggestion) return trouble ?? "";
              const proposed = now();
              if (part && !proposed && !kept()?.value?.[part]) return "";
              return proposed
                ? `Pea proposes ${proposed} for ${label}.`
                : `Pea proposes clearing ${label}.`;
            }
            return `${label} ${from ? `changed to ${from}` : "was cleared"} while you were typing. Press ${clash} to ${text ? `save ${text}` : "clear it"}.`;
          },
          type(next) {
            const before = field.says;
            if (text === undefined) from = now();
            text = next;
            trouble = undefined;
            if (field.says !== before) render(cells);
          },
          async save({ type, key, ctrlKey, repeat, target: box } = {}) {
            const area = box?.tagName === "TEXTAREA";
            if (type === "keydown" && (key !== "Enter" || repeat || (area && !ctrlKey))) return;
            if (text === undefined || sent === text || (type === "blur" && trouble)) return;
            const told = clash && type === "keydown" && from;
            const typed = (sent = text);
            const settle = async (again) => {
              if (box?.validity?.badInput) throw Error(`${label} takes a number.`);
              if (now() !== typed) {
                if (clash && from !== told) return;
                if (now() !== from) {
                  clash = area ? "Ctrl+Enter" : "Enter again";
                  return void (from = now());
                }
                if (again) own.clear();
                const value = part ? { ...kept()?.value, [part]: typed || undefined } : typed;
                const answer = await send([{ cell: name, value: value || null, at }]);
                if (!answer.ok) {
                  await load();
                  if (!again || now() !== from) return settle(true);
                  throw Error(answer.refused?.[0]?.reason ?? answer.error);
                }
              }
              clash = trouble = undefined;
              from = field.suggestion ? typed : now();
              if (text === typed) text = undefined;
            };
            await inOrder(settle).catch((e) => text === typed && (trouble = e.message));
            if (sent === typed) sent = undefined;
            render(cells);
          },
        };
        fields.set(id, field);
        return field;
      },
      async undo() {
        await sending.catch(() => {});
        const works = [held.work, ...Object.values(held.drafts)].flatMap((draft) =>
          draft ? [draft.handle.key] : [],
        );
        return step(works, "undo", async () => {
          await loadDrafts();
          render(cells);
        });
      },
      refresh: async () => {
        await load();
        render(cells);
      },
    };
    const first = load();
    workListeners.add((key) => {
      const mine = key?.file
        ? key.file.path === `Settings/${pod}.json`
        : !key || (key.route === pod && key.target === target);
      if (mine) first.then(() => cells.refresh()).catch(console.error);
    });
    pe.followCatalog(() => void first.then(() => cells.refresh()).catch(console.error));
    await first;
    setTimeout(() => render(cells));
    return cells;
  };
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
  pe.uiReady = new Promise((resolve, reject) => {
    if (!document.head || !document.createElement) return resolve(null);
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = "/pages/ui/pe-ui.css";
    const script = document.createElement("script");
    script.src = "/pages/ui/pe-ui.js";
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
