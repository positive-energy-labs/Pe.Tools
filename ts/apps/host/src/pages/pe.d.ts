type PeData = Record<string, unknown>;
type PeOpening = { key: string; fence: PeData };
type PeScript = {
  input?: unknown;
  rollback?: boolean;
  allowIrreversible?: boolean;
  timeoutSeconds?: number;
  expectedDocument?: PeOpening;
};
type PeRequest = ({ source: string; member?: never } | { member: string; source?: never }) & {
  runId?: string;
  language: "ts" | "cs";
  mode?: "read" | "preview" | "commit";
  input?: unknown;
  optIn?: string[];
  sessionId?: string;
  documentKey?: string;
  allowIrreversible?: boolean;
  timeoutMs?: number;
  expectedFence?: {
    documentKeyId: string;
    openIncarnationId: string;
    openSequence: number;
    revisionSequence: number;
    keyEpoch?: number;
  };
};
interface PeRun<T> {
  runId: string;
  status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown";
  verdict?: string;
  effect: "confirmed" | "unchanged" | "unknown";
  failureClass?: string;
  result?: T;
  error?: string;
  invokedCalls: string[];
  imports: string[];
  childRunIds: string[];
}
interface PeCells {
  get<T = unknown>(
    name: string,
    element?: string,
  ): { value: T; by?: string; staged?: PeData[] } | undefined;
  set(name: string, value: unknown, at?: string): Promise<PeData>;
  edit(changes: { cell: string; value: unknown; at?: string }[], label?: string): Promise<PeData>;
  elements(name: string): Array<{ element: string; value: unknown }>;
  field(
    name: string,
    at?: string,
    options?: { part?: string; label?: string },
  ): {
    readonly text: string | null;
    readonly says: string;
    readonly suggestion?: PeData;
    type(text: string): void;
    save(event?: Event): Promise<void>;
  };
  recorded(name: string): Promise<PeData>;
  record(
    name: string,
    element: string,
    options?: string | { why?: string; from?: unknown[]; calc?: string },
  ): Promise<PeData>;
  problems(): unknown[];
  undo(): Promise<unknown>;
  refresh(): Promise<void>;
}
interface PeParameters {
  readonly key: unknown;
  readonly revision: number;
  readonly handle: PeData;
  readonly doc: PeData;
  readonly targets: unknown[];
  getSnapshot(): PeData;
  refresh(): Promise<unknown>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
  Table(props: PeData): unknown;
  edit(edits: unknown[], label?: string): Promise<PeData>;
  stage: PeParameters["edit"];
  timeline(): Promise<PeData>;
  undo(): Promise<unknown>;
  redo(): Promise<unknown>;
  plan(request: { targets: unknown[] }): Promise<PeData>;
  apply(plan: PeData): Promise<PeData>;
  written(input: PeData): Promise<PeData>;
  planPutBack(input: { values: PeData[] }): Promise<PeData>;
  putBack(plan: PeData): Promise<PeData>;
  evidence(input: PeData): Promise<PeData>;
  citationUrl(input: { sha256: string; page?: number }): string;
}
interface PePage {
  readonly slug: string;
  readonly page: string | null;
  readonly doc: string | null;
  readonly lastRun: PeData | null;
  readonly events?: EventSource;
  readonly uiReady: Promise<PeUI>;
  readonly ui?: PeUI;
  fetch: typeof fetch;
  run<T = unknown>(request: PeRequest): Promise<PeRun<T>>;
  target(): Promise<{ title: string; kind: "family" | "project" } | null>;
  documentAct(): Promise<PeOpening>;
  sameDocumentAct(first: PeOpening, second: PeOpening): boolean;
  followCatalog(listener: () => void): () => void;
  find(
    words?: string,
    options?: { kind?: string; actions?: boolean },
  ): Promise<{ capabilities: PeData[] }>;
  read<T = PeData>(key: string, request?: PeData, expectedDocument?: PeOpening): Promise<T>;
  do<T = PeData>(key: string, input?: PeData, expectedDocument?: PeOpening): Promise<T>;
  script<T = unknown>(keyOrPath: string, options?: PeScript): Promise<T | null>;
  picture(
    elementIds: number[],
    options?: {
      name?: string;
      paddingFeet?: number;
      pixelSize?: number;
      marginPercent?: number;
      expectedDocument?: PeOpening;
    },
  ): Promise<
    {
      url: string;
      sha: string | null;
      at: number;
      width: number;
      height: number;
      viewId: number;
      viewName: string;
    } & PeData
  >;
  reading<T>(
    source: string,
    run: () => Promise<T>,
  ): Promise<{ source: string; at: number; rows: T }>;
  diff(
    run: PeScript & { script: string; expect?: number[] },
    parameterNames?: string[],
  ): Promise<{
    data: unknown;
    changes: unknown;
    elements: PeData[];
    rows: PeData[];
    unchanged: number;
    unread: number;
    truncated: boolean;
  }>;
  focusReturn(): void;
  consume<T = PeData>(
    name: string,
    options?: { request?: PeData; expectedDocument?: PeOpening },
  ): Promise<{ ok: true; rows: T[] } | { ok: true; value: T } | { ok: false; reason: string }>;
  followReading(name: string, listener: () => void): () => void;
  publish(name: string, rows: Iterable<PeData>): Promise<PeData>;
  withdraw(name: string): Promise<PeData>;
  parameters(options?: { onChange?: () => void }): Promise<PeParameters>;
  cells(render?: (cells: PeCells) => void): Promise<PeCells>;
}
interface PeUI {
  h(component: unknown, props?: PeData | null, ...children: unknown[]): unknown;
  createRoot(element: Element): { render(node: unknown): void; unmount(): void };
  useState<T>(initial: T): [T, (next: T | ((previous: T) => T)) => void];
  [name: string]: unknown;
}
interface Window {
  pe: PePage;
}
declare const pe: PePage;
