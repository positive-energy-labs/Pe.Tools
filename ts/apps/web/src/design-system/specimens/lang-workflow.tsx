import { useState } from "react";
import type { CellLike } from "@pe/agent-contracts";
import { Save } from "lucide-react";

import { ArtifactFrame } from "@pe/kit/lang/artifact-frame";
import {
  reviewAddresses,
  ReviewRow,
  UnstageAll,
  WorkSentence,
  WorkStanding,
  workSummary,
  type CellWire,
} from "@pe/web-kernel/components/work/band";
import { StateCell } from "@pe/kit/lang/cell";
import { Tag } from "@pe/kit/lang/chip";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { Button } from "@pe/kit/lang/button";

import { SpecimenFrame } from "./recipe-grid";

const noop = () => {};

/** Open, contested and Pea-agreed edit: the three verb sets the reviewer draws. */
const REVIEW_SPECIMEN: Record<string, CellLike> = {
  "Neck Width": { edit: { value: "10in", confidence: "high" } },
  "Face Width": {
    edit: { value: "Neck Width + 6in" },
  },
  "Neck Height": { edit: { value: "10in" } },
};
const wire: CellWire = { segment: "fields", write: async () => null, revision: 4 };

export function LangWorkflowSpecimens() {
  return (
    <>
      <ReviewLandingSpecimen />
      <SpecimenFrame name="KeyHint" importPath="@pe/kit/lang/key-hint">
        <div className="flex items-center gap-2">
          <KeyHint>⌘K</KeyHint>
          <KeyHint mute>Esc</KeyHint>
        </div>
      </SpecimenFrame>
      <SpecimenFrame
        name="WorkSentence · WorkStanding · ReviewRow · UnstageAll"
        importPath="#/components/work/band"
      >
        <WorkSentence
          summary={workSummary(REVIEW_SPECIMEN, { groupOf: (key) => [key] }, ["field"])}
          cells={REVIEW_SPECIMEN}
          wire={wire}
          commit={
            <Button label="save" reason="Write every edit field" onClick={noop}>
              save
            </Button>
          }
        />
        <UnstageAll wire={wire} cells={REVIEW_SPECIMEN} keys={["Face Width"]} done={noop} />
        {reviewAddresses(REVIEW_SPECIMEN).map(([address, cell]) => (
          <ReviewRow
            key={address}
            wire={wire}
            address={address}
            label={address}
            cell={cell}
            facts={{ value: String(cell.edit?.value) }}
          />
        ))}
        <WorkStanding
          unresolved={["another writer changed this Work; your last write did not land"]}
          conflict
          reload={noop}
        />
      </SpecimenFrame>
      <SpecimenFrame name="ArtifactFrame" importPath="@pe/kit/lang/artifact-frame">
        <ArtifactFrame
          head={<Tag>door 421</Tag>}
          foot={
            <>
              <Tag>2 unsaved</Tag>
              <Button
                kind="commit"
                label="save"
                icon={Save}
                reason="Writes both values"
                onClick={noop}
              >
                save
              </Button>
            </>
          }
        >
          <div className="grid grid-cols-2 gap-3 px-3 py-3">
            <StateCell value="24 in" />
            <StateCell value="36 in" stage="edit" />
          </div>
        </ArtifactFrame>
      </SpecimenFrame>
    </>
  );
}

/** The Staged Work link and its destination share the product's existing kit treatments. */
function ReviewLandingSpecimen() {
  const [landing, setLanding] = useState(0);
  return (
    <SpecimenFrame name="Review link - landing pulse" importPath="@pe/kit/lang/button">
      <Button
        kind="nav"
        direction="forward"
        label="review Round Elbow in Families"
        reason="Open Round Elbow in Families, on its row"
        onClick={() => setLanding((n) => n + 1)}
      >
        review
      </Button>
      <button
        type="button"
        key={landing}
        data-landed={landing ? "" : undefined}
        data-selected={landing ? "" : undefined}
        className="dl-row px-2 py-1"
        onClick={() => setLanding(0)}
      >
        Round Elbow - click this row to clear the landing
      </button>
    </SpecimenFrame>
  );
}
