import type { SpaceReplayQuestionContract } from "../generated/host-ops.generated.ts";

type SpaceQuestion = SpaceReplayQuestionContract.SpaceReplayQuestion;

const room = { kind: "box", box: [0, 0, 0, 32, 20, 12] };

export const spaceQuestionExamples: readonly SpaceQuestion[] = [
  {
    kind: "sweep",
    sweep: {
      region: room,
      polyline: [
        [2, 10, 7.5],
        [30, 10, 7.5],
      ],
      widthFt: 2,
      heightFt: 1,
      clearanceFt: 0.167,
    },
  },
  {
    kind: "sweep",
    sweep: {
      region: room,
      polyline: [
        [2, 10, 9],
        [30, 10, 9],
      ],
      widthFt: 1.167,
      heightFt: 1.167,
      clearanceFt: 0,
      filter: {
        exclusions: [
          {
            documentKey: "the model's documentKey",
            placement: { hostDocumentKey: "the model's documentKey", linkUniqueId: null },
            subjectUniqueId: "UniqueId of the existing duct being checked",
          },
        ],
      },
    },
  },
  {
    kind: "route",
    route: {
      corridor: [0, 0, 0.5, 32, 20, 11.5],
      from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
      to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
      widthFt: 1,
      heightFt: 1,
      clearanceFt: 0.167,
      cellFt: 0.25,
      maxOptions: 3,
    },
  },
  { kind: "corridor", corridor: { box: [0, 0, 8, 32, 20, 12] } },
  { kind: "census", census: { box: [0, 0, 0, 32, 20, 12], filter: { sources: ["RevitLink"] } } },
  { kind: "probe", probe: { region: room, at: [15, 10, 4], purpose: "RoomHeights" } },
  { kind: "slice", slice: { region: room, z0: 6.5, z1: 8.5, maxPieces: 500 } },
  { kind: "containment", containment: { point: [15, 10, 7.5] } },
];
