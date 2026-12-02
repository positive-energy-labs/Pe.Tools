import { prepareGeometry, type PreparationInput } from "./prepare-geometry";

addEventListener("message", ({ data }: MessageEvent<PreparationInput>) => {
  try {
    const result = prepareGeometry(data);
    const buffers = [
      result.positions.buffer,
      result.normals.buffer,
      result.continuation.buffer,
      result.field.data.buffer,
      ...result.edges.flatMap((edge) => (edge ? [edge.buffer] : [])),
    ];
    postMessage({ result }, { transfer: buffers });
  } catch (error) {
    postMessage({ error: String(error) });
  }
});
