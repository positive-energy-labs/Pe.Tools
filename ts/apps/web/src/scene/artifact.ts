/** The PSC1 bytes of one captured scene, by its artifact id (a SHA-256). */
import { hostFetch } from "@pe/web-kernel/host/runtime";

export async function fetchSceneArtifact(id: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Scene id must be a SHA-256 artifact id");
  // Content-addressed by SHA-256 and served `immutable`; honor the browser HTTP cache.
  const response = await hostFetch(`/pe/space/scenes/${id}/artifact`, {
    cache: "force-cache",
    signal,
  });
  if (!response.ok)
    throw Error(
      `Scene artifact unavailable (${response.status}). Capture it from its document again.`,
    );
  return response.arrayBuffer();
}
