import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { getPalette, type ThemePalette } from "../palette";
import type { PickableInfo, TlcSnapshot } from "../types";
import {
  hostWorldTopologyKey,
  isHostWorldState,
  type CameraPreset,
  type WorldLayout,
} from "./layout-contract";
import { createGenericTlaLayout } from "./variant-generic";
import { createSwitchyardLayout } from "./variant-switchyard";
import { canRenderDocIdentityStation, createDocIdentityStation } from "./station-doc-identity";
import {
  canRenderQueueLadderStation,
  createQueueLadderStation,
  queueLadderTopologyKey,
} from "./station-queue-ladder";
import { canRenderWorkCommitStation, createWorkCommitStation } from "./station-work-commit";
import {
  canRenderShellReadingsStation,
  createShellReadingsStation,
} from "./station-shell-readings";

export interface StageCallbacks {
  onSelectPart(partId: string | null): void;
}

export class HostWorldStage {
  private readonly hostEl: HTMLElement;
  private readonly labelsEl: HTMLElement;
  private readonly callbacks: StageCallbacks;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private gridHelper: THREE.GridHelper;
  private readonly ambientLight: THREE.HemisphereLight;
  private readonly dirLight: THREE.DirectionalLight;
  private readonly pivotRing: THREE.Mesh;
  private readonly pivotMat: THREE.MeshBasicMaterial;

  private palette: ThemePalette = getPalette(false);
  private layout: WorldLayout | null = null;
  private lastSnapshot: TlcSnapshot | null = null;
  private selectedPartId: string | null = null;
  private hoveredPartId: string | null = null;
  private paused = false;

  private labelDom = new Map<string, HTMLButtonElement>();
  private camGoal: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private rafId = 0;
  private lastTime = performance.now();
  private motionTimeSec = 0;
  private pointerDownXY = { x: 0, y: 0 };

  constructor(hostEl: HTMLElement, labelsEl: HTMLElement, callbacks: StageCallbacks) {
    this.hostEl = hostEl;
    this.labelsEl = labelsEl;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.palette.bg);

    const w = Math.max(300, hostEl.clientWidth);
    const h = Math.max(240, hostEl.clientHeight);
    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.2, 160);
    this.camera.position.set(0.5, 16.5, 22.0);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Neutral tone mapping keeps the token hues honest (ACES drifts blue/green toward cyan).
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    hostEl.appendChild(this.renderer.domElement);

    this.ambientLight = new THREE.HemisphereLight(this.palette.paper, this.palette.slab, 1.05);
    this.scene.add(this.ambientLight);

    this.dirLight = new THREE.DirectionalLight(this.palette.paper, 1.15);
    this.dirLight.position.set(12, 22, 14);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.set(2048, 2048);
    this.dirLight.shadow.camera.near = 2;
    this.dirLight.shadow.camera.far = 65;
    const d = 18;
    this.dirLight.shadow.camera.left = -d;
    this.dirLight.shadow.camera.right = d;
    this.dirLight.shadow.camera.top = d;
    this.dirLight.shadow.camera.bottom = -d;
    this.dirLight.shadow.bias = -0.0005;
    this.scene.add(this.dirLight);

    const fillLight = new THREE.DirectionalLight(this.palette.paper, 0.4);
    fillLight.position.set(-14, 10, -12);
    this.scene.add(fillLight);

    this.gridHelper = new THREE.GridHelper(40, 40, this.palette.grid, this.palette.grid);
    this.gridHelper.position.y = -0.29;
    this.scene.add(this.gridHelper);

    // Subtle 3D reticle marking the active selection (never cuts camera on click, per N1)
    this.pivotMat = new THREE.MeshBasicMaterial({
      color: this.palette.host,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
    });
    this.pivotRing = new THREE.Mesh(new THREE.RingGeometry(0.65, 0.82, 28), this.pivotMat);
    this.pivotRing.rotation.x = -Math.PI / 2;
    this.pivotRing.visible = false;
    this.scene.add(this.pivotRing);

    // Matches Pe.Tools gestures.ts scheme: left-drag orbits, middle/right/Shift+left pans, wheel zooms
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.PAN,
    };
    this.controls.maxPolarAngle = Math.PI * 0.485;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 48;
    this.controls.addEventListener("start", () => {
      this.camGoal = null;
    });

    this.bindEvents();
    this.startLoop();
  }

  private bindEvents() {
    const dom = this.renderer.domElement;
    // Prevent browser pinch-zoom/scroll bleed inside the 3D canvas (Doctrine N2)
    dom.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });
    dom.addEventListener("contextmenu", (e) => e.preventDefault());
    dom.addEventListener("pointerdown", (e) => {
      this.pointerDownXY = { x: e.clientX, y: e.clientY };
    });
    dom.addEventListener("pointermove", (e) => {
      const hit = this.pickAt(e.clientX, e.clientY);
      this.hoveredPartId = hit;
      dom.style.cursor = hit ? "pointer" : "grab";
    });
    dom.addEventListener("pointerup", (e) => {
      const dist = Math.hypot(e.clientX - this.pointerDownXY.x, e.clientY - this.pointerDownXY.y);
      if (dist > 5 || e.button !== 0) return;
      const hit = this.pickAt(e.clientX, e.clientY);
      this.selectPart(hit);
    });
    dom.addEventListener("dblclick", (e) => {
      const hit = this.pickAt(e.clientX, e.clientY);
      if (hit) {
        this.selectPart(hit);
        this.frameSelection();
      } else {
        this.applyCameraPreset("iso");
      }
    });

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(this.hostEl);
  }

  private pickAt(clientX: number, clientY: number): string | null {
    if (!this.layout) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObjects(this.layout.root.children, true);
    for (const h of hits) {
      let partId: string | undefined;
      let obj: THREE.Object3D | null = h.object;
      while (obj) {
        if (!obj.visible) break;
        if (typeof obj.userData.partId === "string") partId ??= obj.userData.partId;
        obj = obj.parent;
      }
      if (!obj && partId) return partId;
    }
    return null;
  }

  selectPart(partId: string | null) {
    this.selectedPartId = partId;
    // Doctrine N1: clicking selects and places the reticle without cutting the camera.
    const pos = partId && this.layout ? this.layout.getPartPosition(partId) : null;
    if (pos) {
      this.pivotRing.position.set(pos.x, 0.04, pos.z);
      this.pivotRing.visible = true;
    } else {
      this.pivotRing.visible = false;
    }
    this.callbacks.onSelectPart(partId);
  }

  frameSelection() {
    if (!this.layout) return;
    if (this.selectedPartId) {
      const p = this.layout.getPartPosition(this.selectedPartId);
      if (p) {
        const offset = this.camera.position
          .clone()
          .sub(this.controls.target)
          .normalize()
          .multiplyScalar(9.5);
        if (offset.y < 3.5) offset.y = 4.6;
        this.camGoal = { pos: p.clone().add(offset), target: p.clone() };
        return;
      }
    }
    this.applyCameraPreset("iso");
  }

  applyCameraPreset(key: "iso" | "top" | "front" | "revits", immediate = false) {
    if (!this.layout) return;
    const p: CameraPreset = this.layout.presets[key];
    const pos = new THREE.Vector3(...p.pos);
    const target = new THREE.Vector3(...p.target);
    if (immediate) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.camGoal = null;
    } else {
      this.camGoal = { pos, target };
    }
  }

  setPaused(paused: boolean) {
    this.paused = paused;
  }

  setDark(dark: boolean) {
    this.palette = getPalette(dark);
    this.scene.background = new THREE.Color(this.palette.bg);
    this.ambientLight.color.setHex(this.palette.paper);
    this.ambientLight.groundColor.setHex(this.palette.slab);
    this.ambientLight.intensity = dark ? 1.25 : 1.05;
    this.dirLight.intensity = dark ? 1.35 : 1.15;
    this.pivotMat.color.setHex(this.palette.host);
    this.scene.remove(this.gridHelper);
    this.gridHelper.dispose();
    this.gridHelper = new THREE.GridHelper(40, 40, this.palette.grid, this.palette.grid);
    this.gridHelper.position.y = -0.29;
    this.scene.add(this.gridHelper);
    if (this.lastSnapshot) this.rebuildLayout(this.lastSnapshot, false);
  }

  updateSnapshot(snapshot: TlcSnapshot) {
    const desiredTopology = isHostWorldState(snapshot.state)
      ? hostWorldTopologyKey(snapshot.state)
      : canRenderDocIdentityStation(snapshot)
        ? `doc-identity:${snapshot.modelId}`
        : canRenderQueueLadderStation(snapshot)
          ? queueLadderTopologyKey(snapshot)
          : `generic:${snapshot.modelId}:${Object.keys(snapshot.state).sort().join(",")}`;
    const needsRebuild =
      !this.layout ||
      this.layout.topologyKey !== desiredTopology ||
      this.lastSnapshot?.shellQueueCapacity !== snapshot.shellQueueCapacity;
    this.lastSnapshot = snapshot;
    if (needsRebuild) {
      this.rebuildLayout(snapshot, true);
    } else {
      this.layout?.applyState(snapshot, this.palette);
    }
  }

  private rebuildLayout(snapshot: TlcSnapshot, resetCamera: boolean) {
    if (this.layout) {
      this.scene.remove(this.layout.root);
      this.layout.dispose();
      this.layout = null;
    }
    this.labelsEl.replaceChildren();
    this.labelDom.clear();

    if (isHostWorldState(snapshot.state)) {
      this.layout = createSwitchyardLayout(snapshot.state, this.palette);
    } else if (canRenderDocIdentityStation(snapshot)) {
      this.layout = createDocIdentityStation(snapshot, this.palette);
    } else if (canRenderWorkCommitStation(snapshot)) {
      this.layout = createWorkCommitStation(snapshot, this.palette);
    } else if (canRenderQueueLadderStation(snapshot)) {
      this.layout = createQueueLadderStation(snapshot, this.palette);
    } else if (canRenderShellReadingsStation(snapshot)) {
      this.layout = createShellReadingsStation(snapshot, this.palette);
    } else {
      this.layout = createGenericTlaLayout(snapshot, this.palette);
    }

    this.scene.add(this.layout.root);
    this.layout.applyState(snapshot, this.palette);
    if (resetCamera) this.applyCameraPreset("iso", true);
    // Refresh selection reticle position if part still exists
    if (this.selectedPartId) {
      const p = this.layout.getPartPosition(this.selectedPartId);
      if (p) {
        this.pivotRing.position.set(p.x, 0.04, p.z);
        this.pivotRing.visible = true;
      } else {
        this.pivotRing.visible = false;
      }
    }
  }

  private resize() {
    const w = Math.max(240, this.hostEl.clientWidth);
    const h = Math.max(200, this.hostEl.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  /**
   * Projects pins as callouts with a leader stem. Pins are placed in priority order (faults first) and any pin
   * that would overlap an already-placed one climbs its stem until it is clear, so no view stacks text on text.
   */
  private syncLabels() {
    if (!this.layout) return;
    const labels = this.layout.getLabels() as Array<
      PickableInfo & { tone?: string; priority?: number }
    >;
    const w = this.hostEl.clientWidth;
    const h = this.hostEl.clientHeight;
    const seen = new Set<string>();
    const v = new THREE.Vector3();
    const placed: Array<{ l: number; t: number; r: number; b: number }> = [];
    const pad = 4;
    const header = this.hostEl.parentElement?.querySelector<HTMLElement>(".hw-stage-head");
    const key = this.hostEl.parentElement?.querySelector<HTMLElement>(".hw-key");
    const minY = header ? header.offsetTop + header.offsetHeight + pad : pad;
    if (key && !key.hidden) {
      placed.push({
        l: key.offsetLeft,
        r: key.offsetLeft + key.offsetWidth,
        t: key.offsetTop,
        b: h,
      });
    }

    const ordered = labels
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => (a.item.priority ?? 5) - (b.item.priority ?? 5) || a.idx - b.idx);

    for (const { item } of ordered) {
      seen.add(item.id);
      let btn = this.labelDom.get(item.id);
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.selectPart(item.id);
        });
        btn.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          this.selectPart(item.id);
          this.frameSelection();
        });
        this.labelsEl.appendChild(btn);
        this.labelDom.set(item.id, btn);
      }

      // Generic TLA+ layouts carry no tone; keep their legacy alarm words as the fallback.
      const tone =
        item.tone ??
        (/MODAL|HUNG|CRASHED/.test(item.label) ||
        ["VIOLATION", "INVARIANT BROKEN", "RESTARTING"].includes(item.sublabel ?? "")
          ? "alarm"
          : "");
      const cls = `hw-pin hw-pin--${item.kind}${tone ? ` hw-pin--tone-${tone}` : ""}${
        this.selectedPartId === item.id ? " hw-pin--selected" : ""
      }${this.hoveredPartId === item.id ? " hw-pin--hover" : ""}`;
      if (btn.className !== cls) btn.className = cls;

      const subHtml = item.sublabel
        ? `<span class="hw-pin-sub">${escapeText(item.sublabel)}</span>`
        : "";
      const html = `<span class="hw-pin-main">${escapeText(item.label)}</span>${subHtml}`;
      if (btn.innerHTML !== html) btn.innerHTML = html;
      const title = item.sublabel ? `${item.label} · ${item.sublabel}` : item.label;
      if (btn.title !== title) btn.title = title;

      v.set(item.worldPos[0], item.worldPos[1], item.worldPos[2]).project(this.camera);
      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      if (v.z > 1 || sx < -40 || sx > w + 40 || sy < 0 || sy > h + 40) {
        btn.style.display = "none";
        continue;
      }
      btn.style.display = "flex";
      const bw = btn.offsetWidth;
      const bh = btn.offsetHeight;
      const left = Math.round(THREE.MathUtils.clamp(sx - bw / 2, pad, w - bw - pad));
      const maxY = h - bh - pad;
      const preferred = Math.round(THREE.MathUtils.clamp(sy - bh - 10, minY, maxY));
      const neighbors = placed.filter((r) => left < r.r + pad && r.l < left + bw + pad);
      const candidates = [preferred, ...neighbors.flatMap((r) => [r.t - bh - pad, r.b + pad])];
      const top = candidates
        .filter(
          (t) =>
            t >= minY && t <= maxY && neighbors.every((r) => t >= r.b + pad || t + bh <= r.t - pad),
        )
        .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))[0];
      if (top === undefined) {
        btn.style.display = "none";
        continue;
      }
      const below = top > sy;
      const lead = below ? top - sy : sy - top - bh;
      placed.push({ l: left, t: top, r: left + bw, b: top + bh });
      btn.classList.toggle("hw-pin--below", below);
      btn.style.setProperty("--lead", `${Math.max(0, Math.round(lead))}px`);
      btn.style.setProperty("--stem-x", `${Math.round(sx - left)}px`);
      btn.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    }

    for (const [id, el] of this.labelDom.entries()) {
      if (!seen.has(id)) {
        el.remove();
        this.labelDom.delete(id);
      }
    }
  }

  private startLoop() {
    const frame = (now: number) => {
      this.rafId = requestAnimationFrame(frame);
      const dt = Math.min(0.05, (now - this.lastTime) / 1000);
      this.lastTime = now;
      if (!this.paused) this.motionTimeSec += dt;

      if (this.camGoal) {
        const a = Math.min(1, dt * 6);
        this.camera.position.lerp(this.camGoal.pos, a);
        this.controls.target.lerp(this.camGoal.target, a);
        if (
          this.camera.position.distanceTo(this.camGoal.pos) < 0.05 &&
          this.controls.target.distanceTo(this.camGoal.target) < 0.05
        ) {
          this.camGoal = null;
        }
      }

      this.controls.update();
      this.layout?.tick(this.motionTimeSec, now / 1000, dt, this.paused, this.palette);
      const p = this.selectedPartId && this.layout?.getPartPosition(this.selectedPartId);
      this.pivotRing.visible = Boolean(p);
      if (p) this.pivotRing.position.set(p.x, 0.04, p.z);
      this.renderer.render(this.scene, this.camera);
      this.syncLabels();
    };
    this.rafId = requestAnimationFrame(frame);
  }

  dispose() {
    cancelAnimationFrame(this.rafId);
    this.layout?.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }
}

function escapeText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
