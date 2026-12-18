// Types for the bundled engine (engine/engine.mjs), for typed consumers such as ../converged.
export declare const ENGINE: { readonly id: "fans-pod-engine"; readonly version: string };
export declare function run(input: { capture: unknown; criteria: unknown; proposal: unknown }): unknown;
export declare function forkedCriteria(fork: unknown): Record<string, unknown>;
export declare function observedState(e: unknown): unknown;
