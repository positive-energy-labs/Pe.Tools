import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import {
  decisionsReadingSchema,
  type DecisionKey,
  type DecisionsReading,
} from "@pe/host-contracts/agent";
import { decisionSubject } from "@pe/host-contracts/agent/decision-key";
import { uniqueIdSchema } from "@pe/host-contracts/agent/subject-code";
import { rulingDecision } from "@pe/ducts-domain/rulings";
import { snapshot } from "@pe/ducts-domain/test-fixture";
import { Decisions, type DecisionDraftRow } from "@pe/web-kernel/decisions";
import { decisionLabels } from "./screen.tsx";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const RECORDED_AT = "2026-12-25T12:00:00.000Z";

function readingOf(
  entries: readonly {
    key: DecisionKey;
    label: string;
    value?: string;
    contested?: boolean;
  }[],
): DecisionsReading {
  return decisionsReadingSchema.parse({
    problem: null,
    decisions: entries.map(({ key, label, value = "ignore", contested = false }) => {
      const open = [
        {
          sha256: SHA_A,
          decision: {
            v: 1,
            kind: "value" as const,
            key,
            label,
            value,
            recordedBy: "alex@firm.com",
            recordedAt: RECORDED_AT,
            proposedBy: { kind: "person" as const, key: "alex@firm.com" },
            replaces: [],
            why: "confirmed open",
          },
        },
        ...(contested
          ? [
              {
                sha256: SHA_B,
                decision: {
                  v: 1,
                  kind: "value" as const,
                  key,
                  label,
                  value: "connect",
                  recordedBy: "sam@firm.com",
                  recordedAt: "2026-12-25T11:00:00.000Z",
                  proposedBy: { kind: "person" as const, key: "sam@firm.com" },
                  replaces: [],
                  why: "different take",
                },
              },
            ]
          : []),
      ];
      return {
        key,
        open,
        replaces: open.map((entry) => entry.sha256),
        contested,
        inEffect: open[0],
      };
    }),
    heard: [],
    unusable: 0,
  });
}

const renumberedSnapshot = {
  ...snapshot,
  segments: snapshot.segments.map((segment) =>
    segment.uniqueId === "fixture-1" ? { ...segment, id: 5840521 } : segment,
  ),
};

const renderDecisions = (
  reading: DecisionsReading,
  options?: {
    labelOf?: (key: DecisionKey) => string | null | undefined;
    drafts?: readonly DecisionDraftRow[];
  },
) =>
  renderToStaticMarkup(
    <Decisions
      reading={reading}
      at={{ target: null }}
      drafts={options?.drafts}
      labelOf={options?.labelOf}
      record={async () => null}
    />,
  );

test("decisionLabels.live resolves renumbered element IDs by UniqueId and requires every end", () => {
  const { live, labelOf } = decisionLabels(renumberedSnapshot);
  const singleKey = rulingDecision("assumptions", "open-end:fixture-1:0");
  const pairBothIn = rulingDecision("assumptions", "proximity:fixture-1:0|fixture-3:0");
  const pairOneMissing = rulingDecision("assumptions", "proximity:fixture-1:0|fixture-999:0");
  const missingKey = rulingDecision("assumptions", "open-end:fixture-999:0");
  const roleKey = rulingDecision(
    "roles",
    decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fixture-100") }),
  );

  expect(live(singleKey)).toBe("open end at 8 in duct · #5840521");
  expect(live(pairBothIn)).toBe("proximity at 8 in duct · #5840521 and 8 in duct · #3");
  expect(live(pairOneMissing)).toBeUndefined();
  expect(live(missingKey)).toBeUndefined();
  expect(live(roleKey)).toBe("role at FC-1 · #100");
  expect(labelOf(missingKey)).toBe("open end at an element outside this read");
});

test("Decisions displays the live renumbered element ID when labelOf resolves", () => {
  const key = rulingDecision("assumptions", "open-end:fixture-1:0");
  const stale = "open end at 8 in duct · #5840517";
  const expected = "open end at 8 in duct · #5840521";
  const { live } = decisionLabels(renumberedSnapshot);

  const html = renderDecisions(readingOf([{ key, label: stale }]), { labelOf: live });

  expect(html).toContain(`data-decision="${expected}"`);
  expect(html).toContain(`<p>${expected}</p>`);
  expect(html).toContain(`aria-label="Why, for ${expected}"`);
  expect(html).not.toContain("#5840517");
});

test("Decisions falls back to the stored label when an element is outside the open snapshot or labelOf returns empty", () => {
  const missingKey = rulingDecision("assumptions", "open-end:fixture-999:0");
  const stored = "open end at 6″ duct · #4864719";
  const reading = readingOf([{ key: missingKey, label: stored }]);
  const { live } = decisionLabels(renumberedSnapshot);

  for (const resolver of [live, () => null, () => undefined, () => ""]) {
    const html = renderDecisions(reading, { labelOf: resolver });
    expect(html).toContain(`data-decision="${stored}"`);
    expect(html).toContain(`<p>${stored}</p>`);
    expect(html).toContain(`aria-label="Why, for ${stored}"`);
    expect(html).not.toContain("outside this read");
  }
});

test("Decisions without labelOf keeps the stored label unchanged", () => {
  const key = rulingDecision("assumptions", "open-end:fixture-1:0");
  const stored = "open end at 8 in duct · #5840517";

  const html = renderDecisions(readingOf([{ key, label: stored }]));

  expect(html).toContain(`data-decision="${stored}"`);
  expect(html).toContain(`<p>${stored}</p>`);
  expect(html).toContain(`aria-label="Why, for ${stored}"`);
});

test("Decisions applies live label resolution for combined standing+draft rows and contested rows", () => {
  const inKey = rulingDecision("assumptions", "open-end:fixture-1:0");
  const outKey = rulingDecision("assumptions", "open-end:fixture-999:0");
  const { live, labelOf } = decisionLabels(renumberedSnapshot);

  const contestedHtml = renderDecisions(
    readingOf([{ key: inKey, label: "open end at 8 in duct · #5840517", contested: true }]),
    { labelOf: live },
  );
  expect(contestedHtml).toContain('data-decision="open end at 8 in duct · #5840521"');
  expect(contestedHtml).toContain('aria-label="Why, for open end at 8 in duct · #5840521"');
  expect(contestedHtml).not.toContain("#5840517");

  const draftHtml = renderDecisions(
    readingOf([
      { key: inKey, label: "open end at 8 in duct · #5840517" },
      { key: outKey, label: "open end at 6″ duct · #4864719" },
    ]),
    {
      labelOf: live,
      drafts: [
        { key: inKey, label: labelOf(inKey), value: null },
        { key: outKey, label: labelOf(outKey), value: null },
      ],
    },
  );
  expect(draftHtml).toContain('data-decision="open end at 8 in duct · #5840521"');
  expect(draftHtml).toContain('data-decision="open end at 6″ duct · #4864719"');
  expect(draftHtml).not.toContain("#5840517");
  expect(draftHtml).not.toContain("outside this read");
});
