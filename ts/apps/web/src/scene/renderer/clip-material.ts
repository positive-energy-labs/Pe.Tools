import { center } from "@pe/web-kernel/scene/orbit";
import { clipContains, rebaseClip, sectionPlanes } from "@pe/web-kernel/scene/section";
import type { Bounds, ClipVolume } from "@pe/web-kernel/scene/types";
import type * as THREE from "three";

/** Points per axis polygon the shader reads; `space/state.ts` packs its cuts against it. */
const CLIP_POINTS = 64;

const clipping = `
varying vec3 vClipPosition;
uniform vec4 clipPolygon[${(3 * CLIP_POINTS) / 2}];
uniform int clipCount[3];
uniform int clipKeep[3];
uniform vec4 sectionPlane[6];
uniform int sectionCount;
vec2 clipPoint(int a, int i) {
  vec4 q = clipPolygon[a * ${CLIP_POINTS / 2} + i / 2];
  return (i % 2 == 0) ? q.xy : q.zw;
}
vec2 frameOf(int a, vec3 p) { return a == 0 ? p.xy : a == 1 ? vec2(-p.x, p.z) : p.yz; }
void sceneClip() {
  for (int i = 0; i < 6; i++) {
    if (i >= sectionCount) break;
    if (dot(sectionPlane[i].xyz, vClipPosition) + sectionPlane[i].w < -0.000001) discard;
  }
  for (int a = 0; a < 3; a++) {
    int n = clipCount[a];
    if (n < 3) continue;
    vec2 q = frameOf(a, vClipPosition);
    bool inside = false;
    for (int i = 0; i < ${CLIP_POINTS}; i++) {
      if (i >= n) break;
      vec2 A = clipPoint(a, i), B = clipPoint(a, i == 0 ? n - 1 : i - 1);
      if ((A.y > q.y) != (B.y > q.y) && q.x < (B.x - A.x) * (q.y - A.y) / (B.y - A.y) + A.x)
        inside = !inside;
    }
    if (inside != (clipKeep[a] == 1)) discard;
  }
}`;

export function createClipState(origin: THREE.Vector3) {
  const uniforms = {
    sceneOrigin: { value: origin },
    clipPolygon: { value: new Float32Array(3 * CLIP_POINTS * 2) as Float32Array },
    clipCount: { value: [0, 0, 0] },
    clipKeep: { value: [1, 1, 1] },
    sectionPlane: { value: new Float32Array(24) },
    sectionCount: { value: 0 },
  };
  const originScratch: [number, number, number] = [0, 0, 0];
  let clipVolume: ClipVolume | null | undefined;
  let clipStamp = "";

  const applyClip = (target: THREE.Material) => {
    if (target.userData.sceneClipped) return;
    target.userData.sceneClipped = true;
    const before = target.onBeforeCompile.bind(target);
    target.onBeforeCompile = (shader, renderer) => {
      before(shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader =
        `uniform vec3 sceneOrigin;\nvarying vec3 vClipPosition;\n${shader.vertexShader}`.replace(
          "#include <fog_vertex>",
          "#include <fog_vertex>\nvClipPosition = (inverse(viewMatrix) * mvPosition).xyz - sceneOrigin;",
        );
      shader.fragmentShader = `${clipping}\n${shader.fragmentShader}`.replace(
        "#include <fog_fragment>",
        "sceneClip();\n#include <fog_fragment>",
      );
    };
    const key = target.customProgramCacheKey.bind(target);
    target.customProgramCacheKey = () => `${key()}|scene-clip-world-v3`;
  };

  const contains = (point: readonly number[]) => {
    originScratch[0] = origin.x;
    originScratch[1] = origin.y;
    originScratch[2] = origin.z;
    return clipContains(clipVolume, point, originScratch);
  };

  /** Updates clip uniforms and returns true if the clip volume changed. */
  const setClip = (volume: ClipVolume | null | undefined, sourceBounds: Bounds): boolean => {
    const sourceOrigin = center(sourceBounds);
    const originArray = origin.toArray();
    // The same cut under a new object clips, caps and redraws nothing.
    const stamp = JSON.stringify([
      volume && [
        Array.from(volume.data),
        volume.counts,
        volume.keepInside,
        volume.section,
        volume.preview,
      ],
      sourceOrigin,
      originArray,
    ]);
    if (stamp === clipStamp) return false;
    clipStamp = stamp;
    const rebased = rebaseClip(volume, sourceOrigin, originArray);
    clipVolume = rebased;
    uniforms.clipPolygon.value = rebased?.data.length
      ? rebased.data
      : new Float32Array(3 * CLIP_POINTS * 2);
    uniforms.clipCount.value = rebased?.counts ?? [0, 0, 0];
    uniforms.clipKeep.value = (rebased?.keepInside ?? [true, true, true]).map(Number);
    const planes = sectionPlanes(rebased?.section ?? null);
    uniforms.sectionCount.value = planes.length;
    const packed = new Float32Array(24);
    planes.forEach((p, i) =>
      packed.set(
        [p[0]!, p[1]!, p[2]!, p[3]! + p[0]! * origin.x + p[1]! * origin.y + p[2]! * origin.z],
        i * 4,
      ),
    );
    uniforms.sectionPlane.value = packed;
    return true;
  };

  return {
    applyClip,
    contains,
    volume: () => clipVolume,
    setClip,
  };
}
