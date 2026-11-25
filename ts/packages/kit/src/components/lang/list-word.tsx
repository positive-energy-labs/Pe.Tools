import { useEffect, useRef, useState, type ReactNode } from "react";
import "./list-word.css";

/** A slot's word, keyed by its text: a changed word mounts afresh and drops in (`list-word.css`),
 *  and the old one is cut. The first paint never drops. */
export function WordInk({ children }: { children: ReactNode }) {
  const text = typeof children === "string" ? children : null;
  const painted = useRef(false);
  useEffect(() => {
    painted.current = true;
  }, []);
  return (
    <Ink key={text ?? undefined} drop={painted.current && text !== null}>
      {children}
    </Ink>
  );
}
/** The drop is decided once, at mount: a later re-render must not cut the running animation. */
function Ink({ drop, children }: { drop: boolean; children: ReactNode }) {
  const [dropped] = useState(drop);
  return (
    <span data-word-ink="" data-drop={dropped ? "" : undefined}>
      {children}
    </span>
  );
}

/** The word face's states, shared by a picker's trigger and a door. */
export type WordState = {
  /** face=word: an optional blank, set in the second ink. */
  unset?: boolean;
  /** face=word: a blank the window cannot work without, in the control frame. */
  must?: boolean;
  /** face=word: why the last press did nothing, hung under the slot until the next act. */
  refusal?: string | null;
};
export const wordData = ({ unset, must, refusal }: WordState) => ({
  "data-unset": unset ? "" : undefined,
  "data-must": must ? "" : undefined,
  "data-refused": refusal ? "" : undefined,
});
export function WordSlot({ refusal, children }: { refusal?: string | null; children: ReactNode }) {
  return (
    <span data-word-slot="">
      {children}
      {refusal ? (
        <span role="status" data-word-refusal="">
          {refusal}
        </span>
      ) : null}
    </span>
  );
}
