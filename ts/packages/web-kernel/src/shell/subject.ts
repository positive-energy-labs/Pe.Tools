import { createContext, useContext, useSyncExternalStore } from "react";
import { canonicalRouteInput } from "@pe/host-contracts/agent";

export type SubjectState = Readonly<{
  ready: boolean;
  refusal: string | null;
  label: string;
  link?: string | null;
}>;
const waiting: SubjectState = Object.freeze({ ready: false, refusal: null, label: "" });
export type SubjectPicking = Readonly<{
  noun: string;
  options: readonly Readonly<{ id: unknown; label: string }>[];
  chosen: readonly string[];
  refusal: string | null;
  choose(id: unknown): void;
}>;
type SubjectReader = {
  current(): boolean;
  read(search: Record<string, unknown>): SubjectState | null;
  picker?(): SubjectPicking | null;
  subscribe(notify: () => void): () => void;
};
const readers = new Map<string, Set<SubjectReader>>();
const listeners = new Set<() => void>();
let revision = 0;
export const subjectScopeKey = (search: Record<string, unknown>) =>
  canonicalRouteInput(["target", "work", "fixture"].map((key) => search[key] ?? null));
function changed() {
  revision++;
  for (const notify of listeners) notify();
}
export function observeSubject(route: string, reader: SubjectReader) {
  const entries = readers.get(route) ?? new Set<SubjectReader>();
  readers.set(route, entries);
  entries.add(reader);
  const stop = reader.subscribe(changed);
  changed();
  return () => {
    if (!entries.delete(reader)) return;
    stop();
    if (!entries.size && readers.get(route) === entries) readers.delete(route);
    changed();
  };
}
export function useSubjects() {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    () => revision,
    () => revision,
  );
}
export function subjectState(route: string, search: Record<string, unknown>): SubjectState {
  for (const reader of [...(readers.get(route) ?? [])].reverse()) {
    if (!reader.current()) continue;
    const state = reader.read(search);
    if (state) return state;
  }
  return waiting;
}

export function subjectPicker(route: string): SubjectPicking | null {
  for (const reader of [...(readers.get(route) ?? [])].reverse())
    if (reader.current()) return reader.picker?.() ?? null;
  return null;
}

export interface AdmittedSubject {
  all(): void;
  clear(): void;
  toggle(id: unknown): void;
  toggleRefusal(id: unknown): string | null;
  add(ids: readonly unknown[]): void;
  remove(id: unknown): void;
  select(ids: readonly unknown[]): void;
  setActive(id: unknown): void;
}
export const SubjectDoor = createContext<AdmittedSubject | null>(null);
export const useAdmittedSubject = () => useContext(SubjectDoor);
