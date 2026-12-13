/**
 * The element-id buffer: what the picture shows at each pixel, as data. A face material that draws
 * an element also writes which element it is, its view normal and its drawn opacity, through the
 * very fragment path that draws it. Section cuts, bent-polygon clips, the veil fade and per-element
 * visibility therefore hold by construction: a pixel names an element only where the picture
 * drew it. Picking is one pixel read; the edge pass (`edge-pass.ts`) reads the same buffer.
 */
import * as THREE from "three";

/** The subject pass draws only the faces on this layer: the solid batch and its section caps. */
export const ID_LAYER = 9;

/** The id attachment's alpha names the kind of surface holding the pixel; zero is no element. */
const KIND = { subject: 255, shell: 191, context: 128 } as const;

/** Shared by every id-writing material of one renderer: on while the id passes draw. */
export type IdUniforms = { sceneIdPass: { value: boolean } };
export const idUniforms = (): IdUniforms => ({ sceneIdPass: { value: false } });

/** What an id pixel names: an instance of the solid or translucent batch part. */
export type ElementCode = { instance: number; translucent: boolean; context: boolean };

const write = /* glsl */ `
sceneAux = vec4(normalize(sceneFacing) * 0.5 + 0.5, clamp(gl_FragColor.a, 0.0, 1.0));
if (sceneIdPass) {
  float n = sceneElement + 1.0;
  gl_FragColor = vec4(
    mod(n, 256.0), mod(floor(n / 256.0), 256.0), floor(n / 65536.0),
    sceneTier == 0.0 ? ${KIND.context}.0 : sceneTier > 1.0 ? ${KIND.shell}.0 : ${KIND.subject}.0
  ) / 255.0;
}`;

/**
 * Extend a tiered face material (the batch, or one section cap) to write element ids. The batch
 * reads each instance's index from its draw id; a cap names `element`, its instance's index. The
 * batch alpha already encodes the tier (`surfaceAlpha`), which here becomes the pixel's kind. On
 * a single-attachment target the second output is simply dropped.
 */
export function writeElementIds(material: THREE.Material, u: IdUniforms, element = 0) {
  const before = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    before.call(material, shader, renderer);
    shader.uniforms.sceneIdPass = u.sceneIdPass;
    shader.uniforms.sceneElementId = { value: element };
    shader.vertexShader =
      `flat varying float sceneElement;\nuniform float sceneElementId;\n${shader.vertexShader}`.replace(
        "#include <color_vertex>",
        `#include <color_vertex>
#ifdef USE_BATCHING
  sceneElement = getIndirectIndex(gl_DrawID);
#else
  sceneElement = sceneElementId;
#endif`,
      );
    shader.fragmentShader =
      `layout(location = 1) out highp vec4 sceneAux;\nflat varying float sceneElement;\nuniform bool sceneIdPass;\n${shader.fragmentShader}`
        .replace(
          "#include <color_fragment>",
          "#include <color_fragment>\nfloat sceneTier = diffuseColor.a;",
        )
        .replace(
          "#include <normal_fragment_maps>",
          "#include <normal_fragment_maps>\nvec3 sceneFacing = normal;",
        )
        .replace("#include <dithering_fragment>", `#include <dithering_fragment>\n${write}`);
  };
  const key = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => `${key()}|scene-ids`;
}

const BLACK = new THREE.Color(0, 0, 0);

/** The offscreen target: ids, then view normal + drawn opacity, over one depth texture. */
export function createIdBuffer(renderer: THREE.WebGLRenderer) {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    count: 2,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    generateMipmaps: false,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
  });
  const pixel = new Uint8Array(4);
  const clear = new THREE.Color();
  let alpha = 1;
  const decode = (p: Uint8Array): ElementCode | null =>
    p[3] === 0
      ? null
      : {
          instance: p[0]! + p[1]! * 256 + p[2]! * 65536 - 1,
          translucent: p[3]! < (KIND.subject + KIND.shell) / 2,
          context: p[3]! < (KIND.shell + KIND.context) / 2,
        };
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < target.width && y < target.height;
  return {
    ids: target.textures[0]!,
    aux: target.textures[1]!,
    depth: target.depthTexture!,
    width: () => target.width,
    height: () => target.height,
    setSize(width: number, height: number) {
      if (target.width !== width || target.height !== height) target.setSize(width, height);
    },
    /** Bind and clear to "no element"; `end` restores the canvas and its clear colour. */
    begin() {
      renderer.getClearColor(clear);
      alpha = renderer.getClearAlpha();
      renderer.setClearColor(BLACK, 0);
      renderer.setRenderTarget(target);
      renderer.clear();
    },
    end() {
      renderer.setRenderTarget(null);
      renderer.setClearColor(clear, alpha);
    },
    /** The element at a buffer pixel (origin bottom-left), read now. */
    read(x: number, y: number): ElementCode | null {
      if (!inside(x, y)) return null;
      renderer.readRenderTargetPixels(target, x, y, 1, 1, pixel, undefined, 0);
      return decode(pixel);
    },
    /** The same read through a pixel-pack buffer: it never waits on the GPU. */
    async readSoon(x: number, y: number): Promise<ElementCode | null> {
      if (!inside(x, y)) return null;
      try {
        const out = new Uint8Array(4);
        await renderer.readRenderTargetPixelsAsync(target, x, y, 1, 1, out, undefined, 0);
        return decode(out);
      } catch {
        // The context went away under the read: there is no element to report.
        return null;
      }
    },
    dispose() {
      target.depthTexture?.dispose();
      target.dispose();
    },
  };
}

export type IdBuffer = ReturnType<typeof createIdBuffer>;
