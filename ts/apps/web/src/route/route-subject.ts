import { useContext, useEffect, useRef } from "react";
import { canonicalRouteInput, withoutWindowKeys } from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { observeSubject, subjectScopeKey, type SubjectState } from "@pe/web-kernel/shell/subject";

export interface RouteSubject<I extends string = string> {
  /** The address field that holds the subject. */
  readonly field: string;
  readonly noun: string;
  /** The roster's choices; null while it is being read. */
  readonly options: readonly { readonly id: I; readonly label: string }[] | null;
  /** The chosen subject, or null with none chosen. */
  readonly chosen: I | null;
  choose(id: I): void;
}

/**
 * Hand a plain route's one subject (an operation, a Page) to the frame: the line's subject chooser
 * lists `options` and writes through `choose`, and the Place's tab is titled with the chosen one.
 * `search` is the route's own address, the scope a question about another Place is refused by.
 */
export function useRouteSubject<I extends string>(
  route: string,
  search: string,
  subject: RouteSubject<I>,
) {
  const visible = useContext(RouteVisibility);
  const now = useRef({ search, subject, visible });
  now.current = { search, subject, visible };
  const listeners = useRef(new Set<() => void>());
  useEffect(() => {
    let mounted = true;
    const read = (given: Record<string, unknown>): SubjectState | null => {
      const { search, subject } = now.current;
      const own = new URLSearchParams(search);
      if (subjectScopeKey(given) !== subjectScopeKey(Object.fromEntries(own))) return null;
      const asked = given[subject.field];
      if (asked !== undefined && String(asked) !== (own.get(subject.field) ?? "")) return null;
      if (!subject.options)
        return { ready: false, refusal: `Reading the ${subject.noun} list`, label: "" };
      const chosen = subject.options.find((option) => option.id === subject.chosen);
      if (subject.chosen !== null && !chosen)
        return {
          ready: false,
          refusal: `A ${subject.noun} in this link is not in this model; choose it again from the roster`,
          label: "",
        };
      const link = withoutWindowKeys(own);
      link.delete("thread");
      const path = routeManifest.find((entry) => entry.key === route)?.path ?? `/${route}`;
      return {
        ready: true,
        refusal: null,
        label: chosen?.label ?? "",
        link: `${path}${link.size ? `?${link}` : ""}`,
      };
    };
    const stop = observeSubject(route, {
      current: () => mounted && now.current.visible,
      read,
      picker: () => {
        const { subject } = now.current;
        return {
          noun: subject.noun,
          options: subject.options ?? [],
          chosen: subject.chosen === null ? [] : [canonicalRouteInput(subject.chosen)],
          refusal: subject.options ? null : `Reading the ${subject.noun} list`,
          // The frame hands back an id this route listed.
          choose: (id) => {
            const option = now.current.subject.options?.find((o) => o.id === id);
            if (option) now.current.subject.choose(option.id);
          },
        };
      },
      subscribe: (notify) => {
        listeners.current.add(notify);
        return () => void listeners.current.delete(notify);
      },
    });
    return () => {
      mounted = false;
      stop();
    };
  }, [route]);
  // The frame reads the subject again when what this route says about it changed.
  useEffect(() => {
    for (const notify of listeners.current) notify();
  }, [search, subject.options, subject.chosen, visible]);
}
