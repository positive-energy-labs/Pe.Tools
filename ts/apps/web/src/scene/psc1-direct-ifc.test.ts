import { describe, expect, test } from "vite-plus/test";
import { decodeScene, SCENE_FORMAT } from "./psc1";

function buildPsc1(metadata: unknown, vertices: Float32Array): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));
  const offset = Math.ceil((8 + metaBytes.byteLength) / 4) * 4;
  const buf = new ArrayBuffer(offset + vertices.byteLength);
  const view = new DataView(buf);
  view.setUint32(0, 0x31435350, true); // "PSC1"
  view.setUint32(4, metaBytes.byteLength, true);
  new Uint8Array(buf, 8, metaBytes.byteLength).set(metaBytes);
  new Uint8Array(buf, offset, vertices.byteLength).set(
    new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength),
  );
  return buf;
}

describe("decodeScene direct-ifc completeness class", () => {
  test("accepts completeness.class === 'direct-ifc' and preserves it without coercing to exact", () => {
    const verts = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const metadata = {
      format: SCENE_FORMAT,
      evidence: {
        documentKey: "host-doc",
        revision: 1,
        observedAt: "2026-12-19T08:00:00Z",
        frame: "host-internal-ft",
        resolved: {
          sources: ["IfcLink"],
          categories: ["Structural Framing"],
          kinds: ["Mesh"],
          layers: [],
          exclusions: [],
          bounds: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0 },
          detail: "mesh",
          acquisitionRequested: true,
        },
        sources: [],
        acquisition: [],
        coverage: [],
      },
      bounds: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0 },
      triangles: 1,
      elements: [
        {
          handle: {
            documentKey: "ifc-doc",
            placement: { hostDocumentKey: "host-doc", linkUniqueId: "link-1" },
            elementId: 0,
            uniqueId: "ifc:G1_BEAM_1",
            category: "Structural Framing",
            kind: "Mesh",
          },
          firstVertex: 0,
          vertexCount: 3,
          bounds: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0 },
          focus: false,
          categoryId: null,
          representation: "mesh",
          run: null,
        },
      ],
      requestedElementIds: [],
      omittedElements: 0,
      sources: [
        {
          placement: { hostDocumentKey: "host-doc", linkUniqueId: "link-1" },
          documentKey: "ifc-doc",
          linkInstanceId: 9001,
          sourceToHost: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          state: "loaded",
          name: "ifc-link",
          read: null,
        },
      ],
      phase: "context",
      unavailableElements: [],
      work: {
        broadCandidates: 1,
        extractedElements: 1,
        extractedTriangles: 1,
        nativeMilliseconds: 0,
      },
      completeness: {
        complete: true,
        deferredCandidates: 0,
        acquisitionLimitedElements: 0,
        limitReason: null,
        approximateElements: 0,
        class: "direct-ifc",
        directIfc: true,
      },
      detachedElementIds: [],
      levels: {
        sources: [],
        planes: [],
        work: { nativeMilliseconds: 0, startPrivateBytes: 0, endPrivateBytes: 0 },
      },
    };

    const decoded = decodeScene(buildPsc1(metadata, verts));
    expect(decoded.metadata.completeness.class).toBe("direct-ifc");
    expect(decoded.metadata.completeness.directIfc).toBe(true);
    expect(decoded.metadata.completeness.class).not.toBe("exact");
    expect(decoded.meshes.instances.length).toBe(1);

    // Direct-IFC provenance MUST survive when a direct-IFC scene is also Limited or Approximate.
    const limitedDirect = decodeScene(
      buildPsc1(
        {
          ...metadata,
          completeness: {
            complete: false,
            deferredCandidates: 0,
            acquisitionLimitedElements: 2,
            limitReason: "missing-geometry",
            approximateElements: 0,
            class: "limited",
            directIfc: true,
          },
        },
        verts,
      ),
    );
    expect(limitedDirect.metadata.completeness.class).toBe("limited");
    expect(limitedDirect.metadata.completeness.directIfc).toBe(true);
  });
});
