import type { BugSearchResult, ModelInfo, TlcSnapshot } from "./types";

async function jsonPost<T>(url: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status}: ${txt}`);
  }
  return res.json() as Promise<T>;
}

async function jsonGet<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status}: ${res.statusText}`);
  return res.json() as Promise<T>;
}

export class TlcClient {
  async listModels(): Promise<ModelInfo[]> {
    const data = await jsonGet<{ models: ModelInfo[] }>("/api/models");
    return data.models;
  }

  async getState(): Promise<TlcSnapshot> {
    return jsonGet<TlcSnapshot>("/api/state");
  }

  async load(modelId: string, cfg?: string, initIndex = 0): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>(
      "/api/load",
      cfg ? { modelId, cfg, initIndex } : { modelId, initIndex },
    );
  }

  async reload(): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/reload");
  }

  async stepWeighted(weights: Record<string, number>): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/step", { weights });
  }

  async stepAction(action: string, target?: string): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/step", target ? { action, target } : { action });
  }

  async stepTransition(transitionId: number): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/step", { transitionId });
  }

  async back(): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/back");
  }

  async jump(index: number): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/jump", { index });
  }

  async reset(): Promise<TlcSnapshot> {
    return jsonPost<TlcSnapshot>("/api/reset");
  }

  async findBug(opts?: {
    skipActions?: string[];
    skipPasses?: string[][];
    ignoreVars?: string[];
    maxStates?: number;
    maxDepth?: number;
  }): Promise<BugSearchResult> {
    return jsonPost<BugSearchResult>("/api/find-bug", opts ?? {});
  }

  async getSource(opts?: {
    modelId?: string;
    module?: string;
  }): Promise<{ modelId: string; sourcePath: string; source: string }> {
    const query = new URLSearchParams();
    if (opts?.module !== undefined) query.set("module", opts.module);
    if (opts?.modelId !== undefined) query.set("modelId", opts.modelId);
    return jsonGet(query.size ? `/api/source?${query}` : "/api/source");
  }
}
