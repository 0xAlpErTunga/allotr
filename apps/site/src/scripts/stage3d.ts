// The homepage's shared WebGL stage (Three.js). One fixed, transparent canvas sits over the page; real 3D objects
// (USDC and Allotr coins, the two-bar mark, a shield, an approval ring) are placed at DOM anchors (`data-a`) and move with scroll: in from the screen edges,
// spinning, falling, stretching along their speed and snapping free of elastic bands. The objects are modelled in
// Blender (apps/site/3d); the code-built shapes below are only a fallback.
// Units: 1 world unit = 1 CSS pixel on the z = 0 plane, so DOM rects map straight to positions.
// Cost control: nothing is drawn while no anchor is on screen, and the pixel ratio drops if frames get slow.
import {
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  CurvePath,
  DirectionalLight,
  DoubleSide,
  HemisphereLight,
  ExtrudeGeometry,
  Group,
  LatheGeometry,
  LineCurve3,
  type Object3D,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  PointLight,
  Scene,
  Shape,
  SphereGeometry,
  SRGBColorSpace,
  type Texture,
  TorusGeometry,
  TubeGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { FLOW_HOPS, flowTime } from "./flowclock.ts";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

// ---------- math ----------
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const easeIn = (t: number) => t * t * t;
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const backOut = (t: number) => { const c = 1.9; return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; };
const elasticOut = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : 2 ** (-9 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1);
const rand = (i: number) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

// ---------- studio lighting: soft boxes reflected by every metal surface ----------
function studioEnvironment(renderer: WebGLRenderer): Texture {
  const s = new Scene();
  s.add(new Mesh(new SphereGeometry(60, 32, 16), new MeshBasicMaterial({ color: 0x050608, side: BackSide })));
  const panel = (w: number, h: number, color: number, power: number, x: number, y: number, z: number) => {
    const m = new Mesh(new PlaneGeometry(w, h), new MeshBasicMaterial({ color: new Color(color).multiplyScalar(power), side: DoubleSide }));
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    s.add(m);
  };
  panel(40, 10, 0xffffff, 5, 0, 34, 8);      // big top soft box
  panel(5, 36, 0xdde6ff, 3.2, -32, 2, 12);   // cool strip, left
  panel(5, 36, 0xffeedd, 3.2, 32, 6, -4);    // warm strip, right
  panel(26, 12, 0xffffff, 1.4, 0, -2, 40);   // fill from behind the camera
  panel(30, 6, 0x9fb4ff, 0.6, 0, -30, 0);    // faint floor bounce
  const pm = new PMREMGenerator(renderer);
  const tex = pm.fromScene(s, 0.035).texture;
  pm.dispose();
  return tex;
}

// ---------- materials ----------
const metal = (color: number, roughness = 0.26, extra: Partial<MeshPhysicalMaterial> = {}) =>
  new MeshPhysicalMaterial({ color, metalness: 1, roughness, clearcoat: 0.35, clearcoatRoughness: 0.18, envMapIntensity: 1.7, ...extra });
const chrome = metal(0xeceef2, 0.16);
const glass = new MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.04, transparent: true, opacity: 0.3, clearcoat: 1, iridescence: 0.6, iridescenceIOR: 1.4, depthWrite: false, side: DoubleSide });
const rubber = new MeshPhysicalMaterial({ color: 0xf6f6f7, metalness: 0, roughness: 0.38, clearcoat: 0.8, sheen: 0.4 });
const glowWhite = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
const enamel = new MeshPhysicalMaterial({ color: 0x0c7a50, metalness: 0.15, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.05 });
const amber = metal(0xffb547, 0.22, { emissive: new Color(0x6a3c00), emissiveIntensity: 0.5, transparent: true });

/** Coin finishes: USDC blue and red (anodised), gold and silver (Allotr coins). */
type Finish = "usdc" | "gold" | "silver" | "red";
const FINISH: Record<Finish, { body: number; emboss: number }> = {
  usdc: { body: 0x2775ca, emboss: 0xf2f7ff },
  gold: { body: 0xd9a441, emboss: 0xfff3cf },
  silver: { body: 0xe6e8ec, emboss: 0x3a3e46 },
  red: { body: 0xd8343a, emboss: 0xfff1f1 },
};
const coinMats = new Map<Finish, { body: MeshPhysicalMaterial; emboss: MeshPhysicalMaterial }>();
const coinMat = (f: Finish) => {
  let m = coinMats.get(f);
  if (!m) {
    // Gold and silver are plain metal; USDC and red are anodised (part metal, glossy lacquer, a faint glow) so the
    // colour reads on black.
    const anodised = f === "usdc" || f === "red";
    m = {
      body: !anodised
        ? metal(FINISH[f].body, f === "gold" ? 0.24 : 0.38, { side: DoubleSide, envMapIntensity: 2 })
        : new MeshPhysicalMaterial({ color: FINISH[f].body, metalness: 0.55, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 1.6, emissive: new Color(FINISH[f].body), emissiveIntensity: 0.12, side: DoubleSide }),
      emboss: metal(FINISH[f].emboss, 0.16, { envMapIntensity: 1.5 }),
    };
    coinMats.set(f, m);
  }
  return m;
};
const ALL_FINISHES: Finish[] = ["usdc", "gold", "usdc", "silver"];

// ---------- geometries ----------
/** A coin body: raised rim, recessed faces and a reeded (ridged) edge. Lathe axis = Y, radius 1. */
function coinBodyGeo() {
  const prof = [
    [0, 0.07], [0.7, 0.07], [0.74, 0.1], [0.86, 0.118], [0.95, 0.105], [0.985, 0.075],
    [0.985, -0.075], [0.95, -0.105], [0.86, -0.118], [0.74, -0.1], [0.7, -0.07], [0, -0.07],
  ].map(([x, y]) => new Vector2(x, y));
  const g = new LatheGeometry(prof, 220);
  const p = g.attributes.position as BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i), r = Math.hypot(x, z);
    if (r > 0.98) {
      const a = Math.atan2(z, x);
      const k = 1 + 0.012 * (Math.sin(a * 110) > 0 ? 1 : 0);
      p.setX(i, x * k); p.setZ(i, z * k);
    }
  }
  g.computeVertexNormals();
  return g;
}
const coinGeo = coinBodyGeo();
const barLong = new RoundedBoxGeometry(0.92, 0.17, 0.06, 3, 0.05);
const barShort = new RoundedBoxGeometry(0.52, 0.17, 0.06, 3, 0.05);

function shieldShape() {
  const s = new Shape();
  s.moveTo(0, 1);
  s.bezierCurveTo(0.3, 0.86, 0.6, 0.78, 0.86, 0.74);
  s.lineTo(0.86, 0.02);
  s.bezierCurveTo(0.86, -0.52, 0.46, -0.92, 0, -1.12);
  s.bezierCurveTo(-0.46, -0.92, -0.86, -0.52, -0.86, 0.02);
  s.lineTo(-0.86, 0.74);
  s.bezierCurveTo(-0.6, 0.78, -0.3, 0.86, 0, 1);
  return s;
}
function shieldGeo(scale: number, depth: number, bevel: number) {
  const g = new ExtrudeGeometry(shieldShape(), { depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.8, bevelSegments: 8, curveSegments: 48 });
  g.center();
  g.scale(scale, scale, 1);
  return g;
}
function checkGeo() {
  const p = new CurvePath<Vector3>();
  p.add(new LineCurve3(new Vector3(-0.34, 0.02, 0), new Vector3(-0.1, -0.22, 0)));
  p.add(new LineCurve3(new Vector3(-0.1, -0.22, 0), new Vector3(0.36, 0.28, 0)));
  return new TubeGeometry(p, 32, 0.075, 16, false);
}

// ---------- models made in Blender (apps/site/3d) ----------
// /3d/allotr.glb holds one top-level node per object (names and axes in apps/site/3d/README.md). Each factory below
// uses that model when it's there and falls back to shapes built in code, so the page works without the file.
const MODELS = new Map<string, Object3D>();
async function loadModels(): Promise<void> {
  try {
    const draco = new DRACOLoader().setDecoderPath("/3d/draco/").setDecoderConfig({ type: "wasm" });
    const gltf = await new GLTFLoader().setDRACOLoader(draco).loadAsync("/3d/allotr.glb");
    draco.dispose();
    gltf.scene.traverse((o) => {
      const m = (o as Mesh).material as MeshStandardMaterial | undefined;
      if (m && "envMapIntensity" in m) m.envMapIntensity = 1.6;
    });
    for (const node of [...gltf.scene.children]) MODELS.set(node.name, node);
  } catch {
    // No model file (or it failed to load): keep the code-built shapes.
  }
}
/** A fresh copy of a model, or null. Materials are shared between copies; change them only through `paint`. */
function fromModel(name: string): Object3D | null {
  const m = MODELS.get(name);
  if (!m) return null;
  const c = m.clone(true);
  c.position.set(0, 0, 0);
  return c;
}
/** A model's part: Blender names children `<object>_<part>` (e.g. `cube_screen`). */
function part(root: Object3D, name: string): Object3D | undefined {
  let hit: Object3D | undefined;
  root.traverse((o) => { if (!hit && (o.name === name || o.name.endsWith(`_${name}`))) hit = o; });
  return hit;
}
// ---------- objects ----------

/** Frames at 60 fps since the last render: keeps speed-based stretch the same at any frame rate. */
let frames = 1;

/** A coin. outer = stretch along velocity, mid undoes that rotation, spin = the coin's own rotation. */
class Coin {
  outer = new Group();
  mid = new Group();
  spin = new Group();
  private prev = new Vector3();
  private fresh = true;
  private stretch = 0;
  constructor(scene: Scene, finish: Finish) {
    // From the file: one shared body (coloured here per finish) and the finish's front relief, mirrored for the back.
    // Red has no relief of its own in the file: it borrows the Allotr coins' relief, recoloured.
    const body = fromModel("coin"), relief = fromModel(`coin_relief_${finish === "red" ? "silver" : finish}`);
    if (body && relief) {
      const m = coinMat(finish).body;
      body.traverse((o) => { if ((o as Mesh).isMesh) (o as Mesh).material = m; });
      if (finish === "red") {
        const e = coinMat("red").emboss;
        relief.traverse((o) => { if ((o as Mesh).isMesh) (o as Mesh).material = e; });
      }
      const back = relief.clone(true);
      back.rotation.y = Math.PI;
      this.spin.add(body, relief, back);
    } else this.spin.add(Coin.build(finish));
    this.mid.add(this.spin);
    this.outer.add(this.mid);
    this.outer.visible = false;
    scene.add(this.outer);
  }
  /** Code-built coin: lathe body (axis Y) with embossed faces, turned so its faces point along ±Z like the model. */
  private static build(finish: Finish) {
    const m = coinMat(finish);
    const body = new Mesh(coinGeo, m.body);
    for (const side of [1, -1]) {
      const face = new Group();
      const a = new Mesh(barLong, m.emboss);
      a.position.set(0, 0.16, 0);
      const b = new Mesh(barShort, m.emboss);
      b.position.set(-0.2, -0.16, 0);
      face.add(a, b);
      face.scale.setScalar(0.95);
      // Face plane: lathe top (y = 0.07) facing +Y, or the bottom facing -Y.
      face.rotation.x = side > 0 ? -Math.PI / 2 : Math.PI / 2;
      if (side < 0) face.rotation.z = Math.PI;
      face.position.y = 0.075 * side;
      body.add(face);
    }
    body.rotation.x = Math.PI / 2;
    return body;
  }
  hide() { this.outer.visible = false; this.fresh = true; }
  /** Place at (x, y, z) px with radius r; rx/ry/rz = the coin's own rotation (rz spins it around its face). */
  place(x: number, y: number, z: number, r: number, rx: number, ry: number, rz = 0) {
    const o = this.outer;
    o.visible = r > 0.5;
    o.position.set(x, y, z);
    if (this.fresh) { this.prev.copy(o.position); this.fresh = false; }
    const dx = x - this.prev.x, dy = y - this.prev.y;
    const speed = Math.hypot(dx, dy) / frames;
    this.prev.copy(o.position);
    const target = clamp(speed / Math.max(30, r * 2.2), 0, 0.85);
    this.stretch += (target - this.stretch) * 0.35;
    if (speed > 1.5) o.rotation.z = Math.atan2(dy, dx);
    this.mid.rotation.z = -o.rotation.z;
    const st = this.stretch;
    o.scale.set(r * (1 + st), r / (1 + st * 0.6), r);
    this.spin.rotation.set(rx, ry, rz);
  }
}

/** An elastic band: a tube along a sagging curve, thinner the longer it is. */
class Band {
  // One tube mesh whose vertices are rewritten in place each frame (rebuilding a geometry per frame
  // caused garbage collection and GPU uploads that made the story stutter). The curve lies in the z = 0 plane.
  private static SEG = 48;
  private static RAD = 10;
  mesh: Mesh;
  private pos: BufferAttribute;
  private nor: BufferAttribute;
  constructor(scene: Scene) {
    const { SEG, RAD } = Band;
    const g = new BufferGeometry();
    this.pos = new BufferAttribute(new Float32Array((SEG + 1) * (RAD + 1) * 3), 3);
    this.nor = new BufferAttribute(new Float32Array((SEG + 1) * (RAD + 1) * 3), 3);
    g.setAttribute("position", this.pos);
    g.setAttribute("normal", this.nor);
    const idx: number[] = [];
    for (let i = 0; i < SEG; i++) for (let j = 0; j < RAD; j++) {
      const a = i * (RAD + 1) + j, b = a + RAD + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
    g.setIndex(idx);
    this.mesh = new Mesh(g, rubber);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }
  hide() { this.mesh.visible = false; }
  draw(a: Vector3, b: Vector3, sag: number, r0: number, rest: number) {
    const len = a.distanceTo(b);
    if (len < 2) return this.hide();
    const { SEG, RAD } = Band;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2 - sag;
    const r = r0 * clamp(Math.sqrt(rest / len), 0.3, 1.2);
    const P = this.pos.array as Float32Array, N = this.nor.array as Float32Array;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG, u = 1 - t;
      // quadratic Bézier point and tangent
      const px = u * u * a.x + 2 * u * t * mx + t * t * b.x, py = u * u * a.y + 2 * u * t * my + t * t * b.y;
      let tx = 2 * u * (mx - a.x) + 2 * t * (b.x - mx), ty = 2 * u * (my - a.y) + 2 * t * (b.y - my);
      const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      const nx = -ty, ny = tx; // in-plane normal; the other axis is z
      for (let j = 0; j <= RAD; j++) {
        const th = (j / RAD) * Math.PI * 2, c = Math.cos(th), s2 = Math.sin(th);
        const k = (i * (RAD + 1) + j) * 3;
        N[k] = nx * c; N[k + 1] = ny * c; N[k + 2] = s2;
        P[k] = px + N[k] * r; P[k + 1] = py + N[k + 1] * r; P[k + 2] = N[k + 2] * r;
      }
    }
    this.pos.needsUpdate = true;
    this.nor.needsUpdate = true;
    this.mesh.visible = true;
  }
}

/** The two-bar mark: a chrome bar (the limit) and a glass bar with a glowing core (what's spent). Unit width 1. */
function makeMark(scene: Scene) {
  const model = fromModel("mark");
  const mfill = model && part(model, "fill");
  if (model && mfill) {
    model.visible = false;
    scene.add(model);
    return { g: model, fill: mfill };
  }
  const g = new Group();
  const W = 1, H = 0.17, D = 0.17, R = 0.085;
  const top = new Mesh(new RoundedBoxGeometry(W, H, D, 8, R), chrome);
  top.position.y = 0.13;
  const shell = new Mesh(new RoundedBoxGeometry(W, H, D, 8, R), glass);
  shell.position.y = -0.13;
  const fg = new RoundedBoxGeometry(W - 0.06, H - 0.07, D - 0.07, 6, R - 0.035);
  fg.translate((W - 0.06) / 2, 0, 0);
  const fill = new Mesh(fg, new MeshPhysicalMaterial({ color: 0xffffff, metalness: 0.3, roughness: 0.2, emissive: new Color(0xffffff), emissiveIntensity: 0.7, clearcoat: 1 }));
  fill.position.set(-(W - 0.06) / 2, -0.13, 0);
  g.add(top, shell, fill);
  g.visible = false;
  scene.add(g);
  return { g, fill };
}

/** Chrome shield with an emerald enamel field and a glowing white check. */
function makeShield(scene: Scene) {
  const g = new Group();
  const glow = new PointLight(0x3ddc97, 2.2, 0, 0);
  glow.position.set(0, 0, 1.2);
  g.add(glow);
  g.visible = false;
  scene.add(g);
  const model = fromModel("shield");
  if (model) { g.add(model); return g; }
  const frame = new Mesh(shieldGeo(1, 0.18, 0.12), chrome);
  const field = new Mesh(shieldGeo(0.8, 0.06, 0.05), enamel);
  field.position.z = 0.17;
  const check = new Mesh(checkGeo(), glowWhite);
  check.position.z = 0.27;
  g.add(frame, field, check);
  return g;
}

// ---------- anchors ----------
type Rect = { x: number; y: number; w: number; h: number; on: boolean; top: number; bottom: number };

export async function mountStage(canvas: HTMLCanvasElement): Promise<void> {
  await loadModels();
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
  const mobile = matchMedia("(max-width: 999px)").matches;
  // Phones have 3x screens and the models are small there: at 1.5 they looked blurry. The canvas is small in CSS
  // pixels, so 2.5 costs about as many pixels as a laptop at 1.75; slow frames still lower it, but not below 1.5.
  const dprFloor = mobile ? 1.5 : 1;
  let dpr = Math.min(devicePixelRatio, mobile ? 2.5 : 1.75);
  renderer.setPixelRatio(dpr);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1.2;

  const scene = new Scene();
  scene.environment = studioEnvironment(renderer);
  // Direct light for crisp highlights and shape: a soft key from the top left, a cool rim from behind on the right.
  const key = new DirectionalLight(0xffffff, 1.8);
  key.position.set(-0.6, 1, 0.9);
  const rim = new DirectionalLight(0xb9c8ff, 1.2);
  rim.position.set(1, 0.4, -0.6);
  scene.add(key, rim, new HemisphereLight(0xdfe6ff, 0x1a1410, 0.35));

  const camera = new PerspectiveCamera(30, 1, 1, 10000);
  let vw = 0, vh = 0, D = 0;
  const resize = () => {
    vw = innerWidth; vh = innerHeight;
    renderer.setSize(vw, vh, false);
    camera.aspect = vw / vh;
    D = vh / 2 / Math.tan((camera.fov * Math.PI) / 360);
    camera.position.set(0, 0, D);
    camera.far = D * 4;
    camera.updateProjectionMatrix();
  };
  addEventListener("resize", resize);
  resize();

  const anchor = (name: string): (() => Rect) => {
    const el = document.querySelector<HTMLElement>(`[data-a="${name}"]`);
    return () => {
      if (!el) return { x: 0, y: 0, w: 0, h: 0, on: false, top: 0, bottom: 0 };
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2 - vw / 2, y: vh / 2 - (r.top + r.height / 2), w: r.width, h: r.height, on: r.bottom > -200 && r.top < vh + 200, top: r.top, bottom: r.bottom };
    };
  };
  const A = {
    hero: anchor("hero"), story: anchor("story"), shield: anchor("shield"),
    w0: anchor("w0"), w1: anchor("w1"), w2: anchor("w2"), w3: anchor("w3"),
    closing: anchor("closing"),
  };
  const storySec = document.querySelector<HTMLElement>("[data-sec=story]");
  /** Seconds each story chapter's scene takes (band pull, coin hops, limit hit, approval, revoke). */
  const CHAPTER_SECONDS = [2.4, 2.8, 2.4, 3.2, 2.6];
  let storyIn = false;
  let storyChap = Math.max(0, [...document.querySelectorAll("[data-ch]")].findIndex((el) => el.classList.contains("on")));
  // The chapter the page shows (storyChap) can change faster than its scene plays. The stage plays its own chapter
  // (shownChap) on its own clock (shownTime, seconds into the chapter): when the page has moved on, the scene on
  // screen is finished at triple speed, then the next one starts, so a quick scroll never cuts a scene off halfway.
  let shownChap = storyChap, shownTime = 0;
  const WAIT = 0.45; // the product card arrives before a scene starts
  addEventListener("lp-chapter", (e) => {
    storyChap = Math.min(CHAPTER_SECONDS.length - 1, Math.max(0, (e as CustomEvent<number>).detail));
  });
  const heroSec = document.querySelector<HTMLElement>("[data-sec=hero]");

  let dt = 1 / 60;
  const smooth = new Map<string, number>();
  /** Frame-rate independent easing toward v; f is the per-frame factor at 60 fps. */
  const sm = (k: string, v: number, f = 0.12) => {
    const s = smooth.get(k);
    const a = 1 - (1 - f) ** (dt * 60);
    const n = s === undefined ? v : s + (v - s) * a;
    smooth.set(k, n);
    return n;
  };
  /** 0 when the rect's top meets the bottom of the screen, 1 when its bottom leaves the top. */
  const through = (r: Rect) => clamp((vh - r.top) / (vh + r.h));
  const edgeX = (side: number, pad = 160) => side * (vw / 2 + pad);
  const edgeY = (side: number, pad = 160) => side * (vh / 2 + pad);

  let px = 0, py = 0;
  addEventListener("pointermove", (e) => { px = e.clientX / vw - 0.5; py = e.clientY / vh - 0.5; }, { passive: true });

  // ---------- build ----------
  // The hero's coins: four blue, two gold, two silver and two red (a phone shows the first four).
  const HERO_FINISHES: Finish[] = ["usdc", "gold", "red", "silver", "usdc", "red", "usdc", "silver", "gold", "usdc"];
  const heroCount = mobile ? 4 : HERO_FINISHES.length;
  const heroCoins = Array.from({ length: heroCount }, (_, i) => new Coin(scene, HERO_FINISHES[i]));
  const heroMark = makeMark(scene);
  const heroPos = heroCoins.map(() => ({ x: 0, y: 0, z: 0, r: 0 }));
  const heroSide = new Map<number, number>();
  const markSide = new Map<number, number>();
  const heroZ = heroCoins.map(() => NaN);
  const heroSeed = Math.random(); // turns the coins' home directions round the mark on every page load
  const nav = document.querySelector<HTMLElement>("header");

  const stackFinish: Finish[] = ["usdc", "gold", "usdc", "silver", "usdc", "gold"];
  const stack = stackFinish.map((f) => new Coin(scene, f));
  const bounce = new Coin(scene, "usdc");
  const held = new Coin(scene, "gold");
  /** Where the approval coin and ring were when the chapter was left, so they can finish instead of vanishing. */
  let ringLeft = { x: 0, y: 0, r: 0, ring: 0, open: 0, at: -1 };
  const band = new Band(scene);
  // Story chapter 3's product card: it lights up red when the over-limit coin hits it.
  const blockedCard = document.querySelector<HTMLElement>('.lp-v[data-v="2"]');
  const setBlocked = (on: boolean) => { if (blockedCard && blockedCard.classList.contains("hit") !== on) blockedCard.classList.toggle("hit", on); };
  // The approval ring; its material fades out when the payment is approved.
  const ring: Object3D = fromModel("ring") ?? new Mesh(new TorusGeometry(1, 0.08, 32, 128), amber);
  ring.traverse((o) => { if ((o as Mesh).isMesh) (o as Mesh).material = amber; });
  ring.visible = false; scene.add(ring);
  const storyShield = makeShield(scene);

  // Wallet section: the steps are HTML product cards; USDC coins hop from card to card over the arrows.
  const flow = Array.from({ length: 3 }, () => new Coin(scene, "usdc"));

  const bentoShield = makeShield(scene);
  let shieldAt = -1;

  const closeMark = makeMark(scene);
  const closeCoins = Array.from({ length: mobile ? 4 : 7 }, (_, i) => new Coin(scene, ALL_FINISHES[i % ALL_FINISHES.length]));

  // Compile every shader and upload every texture now. Three.js otherwise does it the first time an object becomes
  // visible, which froze the page for a moment exactly when a story chapter brought in the ring or the shield.
  {
    const hidden: Object3D[] = [];
    scene.traverse((o) => { if (!o.visible) { hidden.push(o); o.visible = true; } });
    renderer.compile(scene, camera);
    scene.traverse((o) => {
      const m = (o as Mesh).material;
      if (!m) return;
      for (const mat of Array.isArray(m) ? m : [m]) {
        for (const v of Object.values(mat)) if (v && (v as Texture).isTexture) renderer.initTexture(v as Texture);
      }
    });
    hidden.forEach((o) => { o.visible = false; });
  }

  const t0 = performance.now();
  const tmpA = new Vector3();

  // ---------- scenes (each returns whether it drew anything) ----------
  function heroScene(t: number): boolean {
    // Pages without the homepage hero (inner pages load the stage only for the closing) never show its coins.
    if (!heroSec) { heroCoins.forEach((c) => c.hide()); heroMark.g.visible = false; return false; }
    const r = A.hero();
    const hp = heroSec ? sm("hp", clamp(-heroSec.getBoundingClientRect().top / heroSec.offsetHeight)) : 0;
    if (!r.on && hp >= 1) { heroCoins.forEach((c) => c.hide()); heroMark.g.visible = false; return false; }
    // The coins only fly until the story: once it reaches the top of the screen they are gone for good below it.
    const exit = storySec ? clamp((vh * 0.75 - storySec.getBoundingClientRect().top) / (vh * 0.6)) : 0;
    if (storySec && storySec.getBoundingClientRect().top < vh * 0.15) { heroCoins.forEach((c) => c.hide()); heroMark.g.visible = false; return false; }
    const intro = clamp((t - 0.15) / 1.6);
    // The mark keeps the same size in every language: a title scaled down to fit (Turkish) has a smaller slot, so
    // on wide screens the mark grows to the size the full-size title gives and extends to the right of the slot.
    const markW = vw >= 900 ? Math.max(r.w, Math.min(vw * 0.15, 215)) : r.w;
    const size = markW * 1.05;
    const markX = r.x + (markW - r.w) / 2;
    const m = heroMark.g;
    m.visible = hp < 0.85;
    const fly = easeIn(seg(hp, 0.05, 0.8));
    m.position.set(markX + fly * vw * 0.18, r.y + fly * vh * 0.25, fly * D * 0.75);
    m.scale.setScalar(Math.max(0.001, size * backOut(seg(t, 0.1, 1.3))));
    m.rotation.set(-0.35 + py * 0.4 + Math.sin(t * 0.8) * 0.06 + fly * 1.2, -0.6 + px * 0.7 + Math.sin(t * 0.5) * 0.2 + fly * 3.5, 0.08);
    heroMark.fill.scale.x = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 0.9));

    // The coins fly freely round the mark: each one wanders on its own smooth random path (a few slow sine waves with
    // per-coin speeds and phases) inside a box that reaches from below the navbar down past the second title line.
    const cx = markX, cy = r.y;
    const spanX = mobile ? Math.max(r.w, 90) * 1.2 : Math.min(vw * 0.24, 400);
    const xL = cx - spanX, xR = Math.min(vw / 2 - (mobile ? 30 : 60), cx + spanX);
    // Highest a coin's centre may go (stage y is up): below the navbar, counting the perspective of each coin.
    const navBottom = nav ? nav.getBoundingClientRect().bottom : 0;
    const yTop = vh / 2 - navBottom - 24;
    const yLow = cy - (mobile ? 120 : Math.min(vh * 0.3, 280));
    const wave = (u: number, s: number) =>
      (Math.sin(u * 0.9 + s * 6.1) + 0.6 * Math.sin(u * 1.47 + s * 3.7) + 0.35 * Math.sin(u * 2.31 + s * 9.3)) / 1.95;
    heroCoins.forEach((c, i) => {
      const k = i / heroCount;
      const rad = (mobile ? 13 : 32) * (0.75 + rand(i + 9) * 0.6);
      const u = t * (0.16 + rand(i + 3) * 0.12);
      const oz = mobile ? wave(u * 0.8, rand(i + 13) + 2) * 50 : wave(u * 0.8, rand(i + 13) + 2) * 230 + (i % 2 ? 70 : -70);
      // the ceiling follows this coin's own (smoothly changing) depth, so it moves with the coin instead of cutting it
      const yHi = (yTop - 40) * Math.max(1, D - oz) / D - rad * 1.1;
      // Each coin has its own home direction round the mark, spread all round it (left, right, above, below) and
      // turned at random on every page load; it wanders well away from it, in angle and in distance, so the coins
      // mix instead of settling on the two sides of the mark.
      const home = (heroSeed + (i + rand(i + 41) * 0.7) / heroCount) * Math.PI * 2;
      const ang = home + wave(u * 0.6, rand(i + 43) + 3) * 1.1;
      const rn = 0.55 + 0.45 * (0.5 + 0.5 * wave(u * 0.9, rand(i + 7)));
      const ca = Math.cos(ang), sa = Math.sin(ang);
      let x = cx + ca * rn * Math.max(0, ca > 0 ? xR - rad - cx : cx - xL - rad) + px * 70;
      let y = cy + sa * rn * Math.max(0, sa > 0 ? yHi - cy : cy - yLow) - py * 40;
      const e = backOut(clamp(intro * 1.4 - k * 0.5));
      if (mobile) {
        // A phone has no room round the title: the coins keep to the empty part of the mark's own row (to its right),
        // come in from the right edge and leave that way, and never cross the headline, the text or the chat below.
        const x0 = r.x + r.w / 2 + rad + 8, x1 = Math.max(x0, vw / 2 - 16 - rad);
        const y0 = r.y - r.h / 2 + rad, y1 = Math.max(y0, r.y + r.h / 2 - rad);
        const gone = easeInOut(seg(hp, 0.0, 0.6));
        const hm = heroPos[i];
        // The area is small, so each coin has its own quarter of it (2 × 2) and wanders only there: sharing the whole
        // area made them fly through each other (coins are only pushed apart in depth, which a small screen hides).
        // each quarter gives up 1.15 radii at the shared border, so two neighbours' edges never touch
        const col = i % 2, row = (i >> 1) % 2, gapX = 16 * 1.15, gapY = 16 * 1.15;
        const cw = (x1 - x0) / 2, ch = (y1 - y0) / 2;
        const ax = x0 + col * cw + (col ? gapX : 0), bx = x0 + (col + 1) * cw - (col ? 0 : gapX);
        const ay = y0 + row * ch + (row ? gapY : 0), by = y0 + (row + 1) * ch - (row ? 0 : gapY);
        hm.x = lerp(vw / 2 + rad * 3 + k * 80, lerp(ax, Math.max(ax, bx), 0.5 + 0.5 * wave(u, rand(i + 7))), e) + gone * vw * 0.7;
        hm.y = lerp(ay, Math.max(ay, by), 0.5 + 0.5 * wave(u * 1.3, rand(i + 43) + 3));
        hm.z = oz; hm.r = rad;
        return;
      }
      // each coin flies in from beyond the screen on its home side: from the sides, above or below
      const a = home;
      x = lerp(cx + Math.cos(a) * vw * 0.75, x, e);
      y = lerp(cy + Math.sin(a) * vh * 0.85, y, e);
      // Scrolling away, each coin drifts off slowly in its own random direction (left, right, up or down, fixed
      // per coin so it never swings back), coming a little nearer as it goes.
      const out = easeInOut(seg(hp, 0.0, 0.8));
      const fa = rand(i + 61) * Math.PI * 2, fd = 0.75 + rand(i + 63) * 0.5;
      x += Math.cos(fa) * fd * out * vw * 0.6;
      y += Math.sin(fa) * fd * out * vh * 0.6;
      let z = oz + out * 250;
      // Scrolling on, the coins roam on their own (by time, not by scroll) over an area much bigger than the
      // screen, so over the next section a few at a time fly in across it and out again at random.
      // a long, gentle hand-over (smoothstep over most of the scroll), so no coin suddenly races to its roaming path
      const rw = seg(hp, 0.3, 1.05), roam = rw * rw * (3 - 2 * rw);
      if (roam > 0) {
        const v = t * (0.13 + rand(i + 51) * 0.1); // about one coin in every two seconds
        // fewer and bigger over there: a wide area (most of it off screen) and nearer the camera
        const rx = wave(v, rand(i + 53) + 6) * (vw / 2 + 260) * 1.9;
        const ry = wave(v * 1.2, rand(i + 55) + 7) * (vh / 2 + 200) * 1.9;
        x = lerp(x, rx, roam); y = lerp(y, ry, roam); z = lerp(z, oz * 0.3 + 600, roam);
      }
      const hc = heroPos[i];
      hc.x = x; hc.y = y; hc.z = z; hc.r = rad;
    });
    // Keep every coin clear of the others and of the mark: two coins closer than their radii allow are pushed apart
    // in depth only (the picture stays where it is). Each pair keeps the side it had when they first met, so the
    // correction grows smoothly from zero instead of jumping.
    const markR = size * 0.6;
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < heroCount; i++) {
        const A1 = heroPos[i];
        const mdx = A1.x - m.position.x, mdy = A1.y - m.position.y, need = (A1.r + markR) ** 2 - mdx * mdx - mdy * mdy;
        // like the pairs below, a coin keeps the side of the mark it had when they first met: deciding by the sign
        // of dz every frame made a coin crossing the mark's depth jump from in front to behind in one frame
        if (need <= 0) markSide.delete(i);
        else {
          const dz = A1.z - m.position.z, s = Math.sqrt(need);
          let side = markSide.get(i);
          if (side === undefined) { side = dz >= 0 ? 1 : -1; markSide.set(i, side); }
          if (side * dz < s) A1.z = m.position.z + side * s;
        }
        for (let j = i + 1; j < heroCount; j++) {
          const B1 = heroPos[j], key = i * 64 + j;
          const ddx = A1.x - B1.x, ddy = A1.y - B1.y, gap = (A1.r + B1.r) * 1.1;
          const need2 = gap * gap - ddx * ddx - ddy * ddy;
          if (need2 <= 0) { heroSide.delete(key); continue; }
          const dz = A1.z - B1.z, s = Math.sqrt(need2);
          let side = heroSide.get(key);
          if (side === undefined) { side = dz >= 0 ? 1 : -1; heroSide.set(key, side); }
          const fix = side * s - dz;
          if (side * dz < s) { A1.z += fix / 2; B1.z -= fix / 2; }
        }
      }
    }
    heroCoins.forEach((c, i) => {
      const hc = heroPos[i];
      // The depth pushes above can still change a coin's depth a lot in one frame (when it stops overlapping the
      // mark or another coin and returns to its own depth); glide there over a few frames instead of jumping.
      const zs = heroZ[i];
      heroZ[i] = Number.isNaN(zs) ? hc.z : zs + (hc.z - zs) * (1 - 0.85 ** frames);
      hc.z = heroZ[i];
      // Perspective pushes coins nearer the camera further from the centre on screen; keep the top of each coin
      // below the navbar where it is actually drawn (only before the page is scrolled).
      if (hp <= 0) {
        const k = D / Math.max(1, D - hc.z), lim = yTop / k - hc.r * 1.1;
        if (hc.y > lim) hc.y = lim;
      }
      // Mostly face-on so the logos read, with a slow wobble, and every few seconds a whole turn: over the top
      // (heads, tails, heads again) or round its upright axis, carrying on in the same direction instead of
      // turning half over and back. Each coin keeps its own rhythm and direction.
      const P = 7 + rand(i + 31) * 4, T = t + rand(i + 33) * P, n = Math.floor(T / P);
      // a whole turn ends where it started, so only the turn in progress counts: no jump between turns
      const turn = easeInOut(clamp((T - n * P) / 2.2)) * Math.PI * 2 * (rand(i + 35) < 0.5 ? 1 : -1);
      const overTop = (n + i) % 3 !== 0; // two turns over the top, then one round the upright axis
      // As the story comes in, any coin still on screen flies straight off it (away from the screen centre), so
      // none just vanishes when they are hidden at the story.
      if (exit > 0) {
        const g = easeIn(clamp(exit * 1.3 - (i / heroCount) * 0.3));
        const el = Math.hypot(hc.x, hc.y) || 1;
        hc.x += (hc.x / el) * g * vw * 0.9;
        hc.y += (hc.y / el) * g * vw * 0.9;
      }
      c.place(hc.x, hc.y, hc.z, hc.r, Math.sin(t * 0.9 + i) * 0.45 + (overTop ? turn : 0), Math.sin(t * 0.6 + i * 2) * 0.6 + (overTop ? 0 : turn), Math.sin(t * 0.4 + i) * 0.3);
    });
    return true;
  }

  function storyScene(t: number): boolean {
    const all = [...stack, bounce, held];
    const hide = () => { ringLeft.r = 0; ringLeft.ring = 0; all.forEach((c) => c.hide()); band.hide(); setBlocked(false); ring.visible = false; storyShield.visible = false; return false; };
    if (mobile || !storySec) return hide();
    const sr = storySec.getBoundingClientRect();
    // Restart the chapter's clock when the story comes into view, so the first scene (the budget pulled in) plays
    // when you arrive instead of having finished while you were still above.
    const inView = sr.top < vh * 0.25 && sr.bottom > vh * 0.75;
    if (inView && !storyIn) { shownChap = storyChap; shownTime = 0; }
    storyIn = inView;
    if (sr.bottom < -100 || sr.top > vh + 100) return hide();
    // The chapter on screen comes from the page (one chapter per scroll gesture); its scene plays on a clock from
    // the moment it came in, after a short wait for the product card to arrive.
    const f = A.story();
    if (shownChap !== storyChap && shownTime >= WAIT + CHAPTER_SECONDS[shownChap]) {
      // the scene on screen has finished: going forward, play the chapters in between too (quickly unless it is the
      // one the page shows); going back, go straight to it
      shownChap = storyChap > shownChap ? shownChap + 1 : storyChap;
      shownTime = shownChap === storyChap ? 0 : WAIT;
    }
    shownTime += dt * (shownChap === storyChap ? 1 : 3);
    const chap = shownChap;
    // Until the story is in view the first chapter hasn't started: the budget is still off screen, waiting for the
    // band to bring it in (otherwise the stack would show by the card, vanish when the clock restarts, then come in).
    const l = chap === 0 && !storyIn ? 0 : clamp((shownTime - WAIT) / CHAPTER_SECONDS[chap]);
    const R = clamp(f.w * 0.06, 28, 44);
    const cardRight = f.x + Math.min(f.w / 2, 240);
    const stackX = cardRight + R * 0.6, stackY = f.y - f.h * 0.3;
    const ex = edgeX(1, R * 3);

    let sx = stackX, sy = stackY, bandOn = false, tug = 0;
    const bandEnd = new Vector3();
    // Chapter 0: the budget is pulled in from the right edge on a band, which snaps; the stack springs home.
    if (chap === 0) {
      const pull = easeInOut(seg(l, 0.05, 0.5));
      if (l < 0.5) { sx = lerp(ex, lerp(ex, stackX, 0.82), pull); sy = stackY + Math.sin(l * 20) * 4 * pull; bandOn = l > 0.05; bandEnd.set(sx, sy, 0); }
      else {
        sx = lerp(lerp(ex, stackX, 0.82), stackX, elasticOut(seg(l, 0.5, 0.85)));
        const back = easeOut(seg(l, 0.5, 0.62));
        bandOn = back < 1;
        bandEnd.set(lerp(lerp(ex, stackX, 0.82), ex, back), stackY + Math.sin(l * 60) * 30 * (1 - back), 0);
      }
    }
    // Chapter 4: the band shoots back, tugs, and yanks the leftover home off the right edge.
    if (chap === 4) {
      const reach = easeOut(seg(l, 0.0, 0.25));
      tug = Math.sin(seg(l, 0.25, 0.5) * Math.PI) * -40;
      const yank = easeIn(seg(l, 0.5, 0.72));
      sx = lerp(stackX + tug, ex + 300, yank);
      bandOn = l < 0.75;
      bandEnd.set(reach < 1 ? lerp(ex, stackX, reach) : sx, stackY, 0);
    }
    if (bandOn) {
      tmpA.set(edgeX(1, 0), stackY + 40, 0);
      const len = tmpA.distanceTo(bandEnd);
      band.draw(tmpA, bandEnd, chap === 0 && l > 0.5 ? 0 : Math.max(0, 70 - len * 0.35), 5, 160);
    } else band.hide();

    // Stack: in chapter 1 the top four coins hop into the chat one by one (the AI paying).
    const showStack = true;
    stack.forEach((c, i) => {
      if (!showStack) return c.hide();
      const top = 5 - i;
      let x = sx + (i % 2) * 2, y = sy + i * R * 0.27, rad = R, rx = -1.12;
      const gone = chap > 1 && top < 4;
      if (chap === 1 && top < 4) {
        const u = seg(l, 0.15 + top * 0.13, 0.15 + top * 0.13 + 0.2);
        if (u > 0) {
          const ux = easeInOut(u);
          x = lerp(x, f.x - 40 + top * 24, ux);
          y = lerp(y, f.y - 20, ux) + Math.sin(u * Math.PI) * 180;
          rad = R * (1 - 0.8 * easeIn(u));
          rx += u * 9;
          if (u >= 1) rad = 0;
        }
      }
      if (gone || (chap === 4 && sx > vw / 2 + 200)) return c.hide();
      c.place(x, y, 0, rad, rx + Math.sin(t + i) * 0.04, 0, t * 0.3 + i);
    });

    // Chapter 2: a big coin rushes the limit-check card, the card lights up red (refused), and the coin drops off the
    // bottom of the screen.
    if (chap === 2) {
      const BR = R * 1.6, stop = cardRight + BR * 0.3, wy = f.y + f.h * 0.05;
      const hit = seg(l, 0.36, 0.46);
      setBlocked(l > 0.36 && l < 0.78);
      let x: number, y: number, rx = 0.2, ry = 0, sq = 1;
      if (l < 0.36) { const u = easeIn(seg(l, 0.12, 0.36)); x = lerp(ex + BR * 2, stop, u); y = wy + 40 * (1 - u); ry = u * 6; }
      else if (l < 0.46) { x = stop + Math.sin(hit * Math.PI) * BR * 0.3; y = wy; sq = 1 - Math.sin(hit * Math.PI) * 0.4; }
      else { const u = seg(l, 0.46, 0.8); x = stop + BR * 0.4 + u * 60; y = wy + Math.sin(Math.min(u * 4, 1) * Math.PI) * 30 - easeIn(u) * (vh * 0.5 + f.y + BR * 4); rx += u * 9; ry = u * 5; }
      if (l > 0.8) bounce.hide();
      else {
        bounce.place(x, y, 0, BR, rx, ry);
        if (sq !== 1) bounce.outer.scale.set(BR * sq, BR / Math.sqrt(sq), BR);
      }
    } else { bounce.hide(); setBlocked(false); }

    // Chapter 3: a coin is caught in an amber ring above the card until approved, then is paid out in place.
    if (chap === 3) {
      const hx = f.x + Math.min(f.w / 2, 240) - R * 0.5, hy = f.y + f.h * 0.33;
      const fall = backOut(seg(l, 0.02, 0.3));
      // once approved the ring opens and the coin is paid out where it is (it spins down to nothing)
      const release = seg(l, 0.7, 0.86);
      const y = lerp(edgeY(1, R * 2), hy, fall) + easeOut(release) * R;
      const hr = R * 1.3 * (1 - easeIn(release));
      const open = seg(l, 0.7, 0.85);
      if (release >= 1) held.hide();
      else held.place(hx, y + Math.sin(t * 2) * 6 * (1 - release), 0, hr, Math.sin(t * 1.5) * 0.25, Math.sin(t) * 0.5 + release * 12);
      ring.visible = fall > 0.05 && open < 1;
      ring.position.set(hx, hy, 0);
      ring.scale.setScalar(R * 2.1 * fall * (1 + open * 1.4));
      ring.rotation.set(1.1 + Math.sin(t) * 0.2, t * 1.4, 0);
      amber.opacity = 1 - open;
      ringLeft = { x: hx, y, r: release >= 1 ? 0 : hr, ring: ring.visible ? ring.scale.x : 0, open, at: -1 };
    } else if (ringLeft.r > 0.5 || ringLeft.ring > 0) {
      // Scrolled on before the approval finished: instead of vanishing, the coin is paid out where it is (it spins
      // down to nothing) and the ring opens and fades, as at the end of the chapter, only quicker.
      if (ringLeft.at < 0) ringLeft.at = t;
      const k = clamp((t - ringLeft.at) / 0.45);
      if (ringLeft.r > 0.5 && k < 1) held.place(ringLeft.x, ringLeft.y + easeOut(k) * R, 0, ringLeft.r * (1 - easeIn(k)), 0, k * 12);
      else held.hide();
      const o = Math.max(ringLeft.open, k);
      ring.visible = ringLeft.ring > 0 && o < 1;
      ring.scale.setScalar(ringLeft.ring * (1 + (o - ringLeft.open) * 1.4));
      ring.rotation.set(1.1 + Math.sin(t) * 0.2, t * 1.4, 0);
      amber.opacity = 1 - o;
      if (k >= 1) { ringLeft.r = 0; ringLeft.ring = 0; }
    } else { held.hide(); ring.visible = false; }

    // Chapter 4: the shield slams down next to the card once everything is stopped.
    if (chap === 4) {
      const hit = backOut(seg(l, 0.55, 0.8));
      storyShield.visible = hit > 0;
      const S = R * 2.4;
      storyShield.position.set(cardRight + S * 0.2, lerp(edgeY(1, S * 2), f.y + f.h * 0.22, hit), 0);
      storyShield.scale.setScalar(S);
      storyShield.rotation.set(0.12, -0.2, 0);
    } else storyShield.visible = false;
    return true;
  }

  function walletScene(_t: number): boolean {
    const slots = [A.w0(), A.w1(), A.w2(), A.w3()];
    if (!slots.some((r) => r.on)) { flow.forEach((c) => c.hide()); return false; }
    // Only hops between cards side by side in one row (none when the cards are stacked on a phone).
    const side = (k: number) => Math.abs(slots[k + 1].y - slots[k].y) < 40 && slots[k + 1].x > slots[k].x;
    // The cards' loop and the coins share one clock (flowclock.ts): a short stream of coins leaves card k
    // and lands on card k + 1 inside that hop's window.
    const T = flowTime();
    const k = FLOW_HOPS.findIndex(([a, b]) => T >= a && T < b + 0.25);
    if (k < 0 || !side(k)) { flow.forEach((c) => c.hide()); return true; }
    const [h0, h1] = FLOW_HOPS[k];
    const a = slots[k], b = slots[k + 1];
    const R = clamp(a.w * 0.075, 13, 22);
    const x0 = a.x + a.w * 0.32, x1 = b.x - b.w * 0.32;
    flow.forEach((c, i) => {
      const lu = (T - h0 - i * 0.12) / (h1 - h0);
      if (lu <= 0 || lu >= 1) return c.hide();
      const y = lerp(a.y, b.y, lu) + Math.sin(lu * Math.PI) * Math.min(120, (x1 - x0) * 0.5);
      // pops out of one card, shrinks into the next; trailing coins are smaller
      const size = R * (1 - i * 0.18) * Math.min(1, Math.sin(lu * Math.PI) * 2.2);
      c.place(lerp(x0, x1, easeInOut(lu)), y, 140, Math.max(0.01, size), 0.3, lu * 9 + i);
    });
    return true;
  }

  function bentoScene(t: number): boolean {
    const r = A.shield();
    if (!r.on) { bentoShield.visible = false; return false; }
    // The drop plays once on a clock when the card is a little way into view (it used to follow the scroll position,
    // so its spring bounced back and forth as you scrolled); it sits at the page's depth so it scrolls with the card.
    if (shieldAt < 0 && through(r) > 0.12) shieldAt = t;
    if (through(r) <= 0) shieldAt = -1;
    const drop = shieldAt < 0 ? 0 : backOut(clamp((t - shieldAt) / 0.8));
    const S = Math.min(r.w, r.h) * 0.34;
    bentoShield.visible = drop > 0;
    bentoShield.position.set(r.x, lerp(edgeY(1, S * 2), r.y, drop), 0);
    bentoShield.scale.setScalar(S);
    // Like a looping gif: it faces the camera exactly wherever the card is on screen (the camera has perspective,
    // so a fixed rotation is seen from below near the top and from above near the bottom, which read as rocking
    // while scrolling), then slowly turns round its own upright axis on a clock, with nothing tied to the scroll.
    bentoShield.lookAt(0, 0, D);
    bentoShield.rotateX(0.12);
    bentoShield.rotateY(t * 0.9);
    return true;
  }

  function closingScene(t: number): boolean {
    const r = A.closing();
    if (!r.on) { closeMark.g.visible = false; closeCoins.forEach((c) => c.hide()); return false; }
    const p = sm("closing", through(r));
    const e = elasticOut(seg(p, 0.08, 0.4));
    const m = closeMark.g;
    const size = Math.min(r.w * 0.8, 440);
    m.visible = e > 0;
    m.scale.setScalar(size);
    m.position.set(r.x, lerp(edgeY(-1, 300), r.y, e), 0);
    m.rotation.set(-0.3 + py * 0.4 + (1 - e) * 2, -0.5 + px * 0.8 + Math.sin(t * 0.5) * 0.25 + (1 - e) * 4, 0.06);
    closeMark.fill.scale.x = 0.2 + 0.8 * (0.5 + 0.5 * Math.sin(t * 0.7));
    closeCoins.forEach((c, i) => {
      const k = i / closeCoins.length;
      const ang = k * Math.PI * 2 + t * 0.35;
      const ce = backOut(seg(p, 0.15 + k * 0.15, 0.45 + k * 0.15));
      const x = lerp(edgeX(i % 2 ? 1 : -1, 200), r.x + Math.cos(ang) * size * 0.75, ce);
      const y = lerp(r.y + (rand(i) - 0.5) * vh, r.y + Math.sin(ang) * size * 0.28, ce);
      c.place(x, y, Math.sin(ang) * 200, 26, Math.sin(t + i) * 0.5, Math.sin(t * 0.7 + i) * 0.6, t * 0.3);
    });
    return true;
  }

  // ---------- loop: draw only while something is on screen; lower the resolution if frames are slow ----------
  let raf = 0, last = 0, drewLast = true, slow = 0, count = 0;
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    if (document.hidden) return;
    const t = (now - t0) / 1000;
    dt = Math.min(1, Math.max(0.001, t - last));
    last = t;
    frames = dt * 60;
    // Run every scene (each hides its objects when off screen), then draw only if one is visible.
    const on = [heroScene(t), storyScene(t), walletScene(t), bentoScene(t), closingScene(t)].some(Boolean);
    if (!on && !drewLast) return;
    drewLast = on;
    renderer.render(scene, camera);
    if (on && dt < 0.25) {
      slow += dt > 1 / 40 ? 1 : 0;
      if (++count >= 90) {
        if (slow > 45 && dpr > dprFloor) { dpr = Math.max(dprFloor, dpr - 0.25); renderer.setPixelRatio(dpr); resize(); }
        slow = 0; count = 0;
      }
    }
  };
  raf = requestAnimationFrame(frame);
  // Dev only: step the stage by hand (the in-app browser pane throttles animation frames).
  if (import.meta.env.DEV) {
    let fake = 0;
    (window as unknown as { __stage: (n: number) => void }).__stage = (n) => {
      for (let i = 0; i < n; i++) { fake += 1000 / 60; frame(performance.now() + fake); cancelAnimationFrame(raf); }
      raf = requestAnimationFrame(frame);
    };
  }
  addEventListener("pagehide", () => cancelAnimationFrame(raf));
}
