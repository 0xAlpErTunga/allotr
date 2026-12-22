// The homepage's shared WebGL stage (Three.js). One fixed, transparent canvas sits over the page; real 3D objects
// (USDC and Allotr coins, the two-bar mark, a shield) are placed at DOM anchors (`data-a`) and move with scroll: in from the screen edges,
// spinning, falling, stretching along their speed and snapping free of elastic bands. The objects are modelled in
// Blender (apps/site/3d); the code-built shapes below are only a fallback.
// Units: 1 world unit = 1 CSS pixel on the z = 0 plane, so DOM rects map straight to positions.
// Cost control: nothing is drawn while no anchor is on screen, and the pixel ratio drops if frames get slow.
import {
  BackSide,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CurvePath,
  CylinderGeometry,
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
import { moveLoupe } from "./loupe.ts";
import { A as PAID, B as FAILED, CHECKS, TILL, printing, routeTime, tillTime } from "./routeclock.ts";
import { BUDGET, CUT, CUT_END, JOIN, JOIN_END, PAY, PAYS, REFUSED, REFUSED_TURN, SHARES, SUM, spentBy, splitTime } from "./splitclock.ts";
import { AT_GATE, BLOCK, CHANGE, FLY, LIMIT, POP, change, passAt, passed, popAt, vaultTime } from "./vaultclock.ts";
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
// The long bars: satin instead of mirror. A mirror-smooth long cylinder shows only thin bright lines, like a neon tube.
const satin = metal(0xf4f5f8, 0.42, { envMapIntensity: 2.1, clearcoat: 0.6, clearcoatRoughness: 0.3, emissive: new Color(0xffffff), emissiveIntensity: 0.05 });
const glass = new MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.04, transparent: true, opacity: 0.3, clearcoat: 1, iridescence: 0.6, iridescenceIOR: 1.4, depthWrite: false, side: DoubleSide });
const tubeGlass = new MeshPhysicalMaterial({ color: 0xdfe7f5, metalness: 0, roughness: 0.05, transparent: true, opacity: 0.5, clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.6, depthWrite: false });
// Real glass is clear where you look straight through it and bright towards its edges; a flat opacity made a grey slab.
tubeGlass.onBeforeCompile = (sh) => {
  sh.fragmentShader = sh.fragmentShader.replace("#include <opaque_fragment>", `
    float edge = 1.0 - abs(dot(normalize(normal), normalize(vViewPosition)));
    diffuseColor.a *= 0.05 + 0.95 * pow(edge, 3.0);
    #include <opaque_fragment>`);
};
const rubber = new MeshPhysicalMaterial({ color: 0xf6f6f7, metalness: 0, roughness: 0.38, clearcoat: 0.8, sheen: 0.4 });
const glowWhite = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
const enamel = new MeshPhysicalMaterial({ color: 0x0c7a50, metalness: 0.15, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.05 });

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
  /** Place without the stretch along the velocity (coins at rest in a tube must not stretch while the page scrolls). */
  set(x: number, y: number, z: number, r: number, rx: number, ry: number, rz = 0) {
    this.outer.visible = r > 0.5;
    this.outer.position.set(x, y, z);
    this.outer.rotation.z = this.mid.rotation.z = 0;
    this.outer.scale.setScalar(r);
    this.spin.rotation.set(rx, ry, rz);
    this.fresh = true;
  }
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

/** An open glass tube along X (length 1, radius 1) with a polished rim at each end; `size` lays it out. */
function makeTube(scene: Scene) {
  const g = new Group();
  const wall = new Mesh(new CylinderGeometry(1, 1, 1, 64, 1, true), tubeGlass);
  wall.rotation.z = Math.PI / 2;
  const rims = [-1, 1].map(() => {
    const m = new Mesh(new TorusGeometry(1, 0.045, 20, 96), chrome);
    m.rotation.y = Math.PI / 2;
    g.add(m);
    return m;
  });
  g.add(wall);
  g.visible = false;
  scene.add(g);
  return {
    g,
    size(len: number, r: number) {
      wall.scale.set(r, len, r);
      rims.forEach((m, i) => { m.scale.setScalar(r); m.position.x = (i ? 0.5 : -0.5) * len; });
    },
  };
}

/** The limit: a polished ring with one lamp per coin allowed today, and a red pane that shuts it. Radius 1, faces +Z. */
function makeGate(scene: Scene, lamps: number) {
  const g = new Group();
  g.add(new Mesh(new TorusGeometry(1, 0.1, 32, 128), chrome));
  const off = new MeshStandardMaterial({ color: 0x23262d, roughness: 0.4, metalness: 0.2 });
  const on = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  const red = new MeshBasicMaterial({ color: 0xff5c5c, toneMapped: false });
  const green = new MeshBasicMaterial({ color: 0x3ddc97, toneMapped: false });
  const dots = Array.from({ length: lamps }, (_, i) => {
    const m: Mesh = new Mesh(new SphereGeometry(0.075, 24, 16), off);
    const a = Math.PI / 2 - (i - (lamps - 1) / 2) * 0.34;
    m.position.set(Math.cos(a) * 1.24, Math.sin(a) * 1.24, 0.02);
    g.add(m);
    return m;
  });
  const pane = new Mesh(new CylinderGeometry(0.93, 0.93, 0.04, 96), new MeshPhysicalMaterial({ color: 0xff4a4a, emissive: new Color(0xff3030), emissiveIntensity: 0.8, roughness: 0.15, clearcoat: 1, transparent: true, opacity: 0 }));
  pane.rotation.x = Math.PI / 2;
  g.add(pane);
  g.visible = false;
  scene.add(g);
  return {
    g,
    state(lit: number, shut: number, passed = false) {
      dots.forEach((d, i) => { d.material = shut > 0.5 ? red : passed ? green : i < lit ? on : off; });
      pane.visible = shut > 0.01;
      (pane.material as MeshPhysicalMaterial).opacity = shut * 0.72;
      pane.scale.set(shut, 1, shut);
    },
  };
}


/** A magnifying glass: a polished ring (inner radius 1) with a handle down to the right. The lens itself is HTML. */
function makeLoupe(scene: Scene) {
  const g = new Group(), RIM = 0.075, OUT = 1 + RIM;
  const ring = new Mesh(new TorusGeometry(OUT, RIM, 28, 128), chrome);
  const arm = new Group();
  arm.rotation.z = -Math.PI / 4;
  const neck = new Mesh(new CylinderGeometry(0.05, 0.05, 0.24, 24), chrome);
  neck.rotation.z = Math.PI / 2;
  neck.position.x = OUT + RIM + 0.08;
  arm.add(neck);
  makePill(arm, satin).set(OUT + RIM + 0.16, OUT + RIM + 1.2, 0, 0.105);
  g.add(ring, arm);
  g.visible = false;
  scene.add(g);
  return g;
}

/** A bar with round ends along X that can be any length: two half balls and a tube between them (no stretched ends). */
function makePill(parent: Group, material: MeshPhysicalMaterial) {
  const g = new Group();
  const mid = new Mesh(pillMid, material);
  const caps = [-1, 1].map((side) => {
    const m = new Mesh(pillCap, material);
    m.rotation.z = -side * Math.PI / 2;
    g.add(m);
    return m;
  });
  mid.rotation.z = Math.PI / 2;
  g.add(mid);
  parent.add(g);
  return {
    g,
    /** From x0 to x1 (ends included) at height y, radius r. */
    set(x0: number, x1: number, y: number, r: number) {
      g.visible = x1 - x0 > 0.5;
      const half = Math.max(0.01, (x1 - x0) / 2 - r), c = (x0 + x1) / 2;
      mid.position.set(c, y, 0);
      mid.scale.set(r, half * 2, r);
      caps.forEach((m, i) => { m.position.set(c + (i ? half : -half), y, 0); m.scale.setScalar(r); });
    },
  };
}
const pillMid = new CylinderGeometry(1, 1, 1, 64, 1, true);
const pillCap = new SphereGeometry(1, 64, 24, 0, Math.PI * 2, 0, Math.PI / 2);

/** The seller's API: three slabs with a row of lamps each. Width 1. */
function makeServer(scene: Scene) {
  const g = new Group(), SLABS = 3, LAMPS = 3;
  const slab = new RoundedBoxGeometry(1, 0.25, 0.62, 6, 0.07);
  const lamp = new SphereGeometry(0.026, 20, 14);
  const lamps: { m: Mesh; c: MeshBasicMaterial }[] = [];
  for (let i = 0; i < SLABS; i++) {
    const m = new Mesh(slab, satin);
    m.position.y = (1 - i) * 0.285;
    g.add(m);
    for (let k = 0; k < LAMPS; k++) {
      const c = new MeshBasicMaterial({ color: 0x23262d, toneMapped: false });
      const l = new Mesh(lamp, c);
      l.position.set(0.18 + k * 0.1, m.position.y, 0.315);
      g.add(l);
      lamps.push({ m: l, c });
    }
  }
  g.visible = false;
  scene.add(g);
  return { g, lamps };
}
/** A block: a glass cube in a polished frame that lights up when it's sealed. Side 1. */
function makeBlock(scene: Scene) {
  const g = new Group(), H = 0.5, r = 0.034;
  const frame = metal(0xf4f5f8, 0.24, { emissive: new Color(0x000000) });
  const edge = new CylinderGeometry(r, r, 1, 20), knob = new SphereGeometry(r, 20, 14);
  for (const a of [-H, H]) for (const b of [-H, H]) {
    const x = new Mesh(edge, frame), y = new Mesh(edge, frame), z = new Mesh(edge, frame);
    x.rotation.z = Math.PI / 2; x.position.set(0, a, b);
    y.position.set(a, 0, b);
    z.rotation.x = Math.PI / 2; z.position.set(a, b, 0);
    g.add(x, y, z);
    for (const c of [-H, H]) { const k = new Mesh(knob, frame); k.position.set(a, b, c); g.add(k); }
  }
  const fill = new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, toneMapped: false });
  const pane = new Mesh(new RoundedBoxGeometry(0.98, 0.98, 0.98, 2, 0.02), fill);
  g.add(pane);
  g.visible = false;
  scene.add(g);
  return { g, frame, fill };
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
  // The browser scrolls the page a frame or two before a script can redraw, so objects on a canvas fixed to the screen
  // trail behind the text they belong to. The canvas therefore scrolls with the page (`layer`) and is moved back over
  // the screen on every draw; `pad` is the strip drawn above and below the screen for the scroll in between. Only the hero
  // and the pinned story, whose objects belong to the screen, use a fixed canvas.
  const layer = document.createElement("div");
  layer.className = "lp-gl-page";
  document.body.append(layer);
  layer.append(canvas);
  let vw = 0, vh = 0, D = 0, pad = 0;
  const place = (fixed: boolean) => {
    const position = fixed ? "fixed" : "absolute";
    if (canvas.style.position !== position) canvas.style.position = position;
    canvas.style.transform = `translate3d(0, ${(fixed ? 0 : scrollY) - pad}px, 0)`;
  };
  const resize = () => {
    vw = innerWidth; vh = innerHeight; pad = Math.round(vh * 0.16);
    renderer.setSize(vw, vh + pad * 2);
    camera.aspect = vw / vh;
    camera.setViewOffset(vw, vh, 0, -pad, vw, vh + pad * 2);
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
    hero: anchor("hero"), story: anchor("story"),
    closing: anchor("closing"),
    lens: anchor("lens"),
    sw: anchor("sw"), s0: anchor("s0"), s1: anchor("s1"), s2: anchor("s2"),
    r0: anchor("r0"), r1: anchor("r1"), r2: anchor("r2"), rp: anchor("rp"),
    vw: anchor("vw"), vg: anchor("vg"), va: anchor("va"),
  };
  const storySec = document.querySelector<HTMLElement>("[data-sec=story]");
  /** Seconds each story chapter's scene takes (band pull, coin hops, revoke). */
  const CHAPTER_SECONDS = [2.4, 2.8, 2.6];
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
  // The hero's coins: four blue, two gold, two silver and two red (a phone shows the first five).
  const HERO_FINISHES: Finish[] = ["usdc", "gold", "red", "silver", "usdc", "red", "usdc", "silver", "gold", "usdc"];
  const heroCount = mobile ? 5 : HERO_FINISHES.length;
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
  const band = new Band(scene);
  const storyShield = makeShield(scene);

  // Wallet scene (Vault.astro): built only on pages that have it.
  const vaultRows = [...document.querySelectorAll<HTMLElement>("[data-vs]")];
  const vault = document.querySelector("[data-vault]") ? {
    wallet: makeTube(scene), agent: makeTube(scene), gate: makeGate(scene, LIMIT),
    row: Array.from({ length: mobile ? 12 : 26 }, () => new Coin(scene, "usdc")),
    fly: new Coin(scene, "usdc"), a0: new Coin(scene, "usdc"), a1: new Coin(scene, "usdc"),
    small: Array.from({ length: CHANGE.n * 2 }, () => new Coin(scene, "usdc")),
  } : null;

  // Seller check (Trust.astro): the loupe that reads the sellers' names.
  const loupe = document.querySelector("[data-trust]") ? makeLoupe(scene) : null;

  // One budget cut into shares (Split.astro): a pair of bars per agent, plus one glass bar for the uncut budget.
  const split = document.querySelector("[data-shares]") ? (() => {
    const pair = () => {
      const g = new Group();
      g.visible = false;
      scene.add(g);
      const shell = tubeGlass.clone();
      shell.onBeforeCompile = tubeGlass.onBeforeCompile;
      const core = new MeshPhysicalMaterial({ color: 0xffffff, metalness: 0.3, roughness: 0.2, emissive: new Color(0xffffff), emissiveIntensity: 0.7, clearcoat: 1 });
      shell.opacity = 0.95;
      return { g, shell, core, limit: makePill(g, satin), fill: makePill(g, core), tube: makePill(g, shell) };
    };
    return { parts: SHARES.map(pair), whole: pair(), coins: SHARES.map(() => new Coin(scene, "usdc")), refused: new Coin(scene, "red") };
  })() : null;

  // The seller's side: the receipt printer (also alone on the home page) and, on /sellers, the three stops before it.
  const till = document.querySelector('[data-a="rp"]') ? (() => {
    const g = new Group();
    g.visible = false;
    scene.add(g);
    const slot = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: 0x050506 }));
    g.add(slot);
    const stops = document.querySelector("[data-route]") ? { ring: makeGate(scene, CHECKS), api: makeServer(scene), block: makeBlock(scene) } : null;
    return { g, slot, bar: makePill(g, satin), coin: new Coin(scene, "usdc"), stops };
  })() : null;

  const closeMark = makeMark(scene);
  const closeCoins = Array.from({ length: mobile ? 4 : 7 }, (_, i) => new Coin(scene, ALL_FINISHES[i % ALL_FINISHES.length]));

  // Compile every shader and upload every texture now. Three.js otherwise does it the first time an object becomes
  // visible, which froze the page for a moment exactly when a story chapter brought in the shield.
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
  // The hero runs on its own clock that only advances while frames are drawn, a little at a time: on the page's wall
  // clock a hidden tab or a long pause moved every coin to wherever its path had got to, in one frame.
  let heroT = 0;
  function heroScene(): boolean {
    heroT += Math.min(dt, 0.1);
    const t = heroT;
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
      const rad = (mobile ? 16 : 32) * (0.75 + rand(i + 9) * 0.6);
      const u = t * (0.16 + rand(i + 3) * 0.12);
      const oz = wave(u * 0.8, rand(i + 13) + 2) * 230 + (i % 2 ? 70 : -70);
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
      // The limit fades out over the first bit of scrolling instead of switching off (and back on once the page has
      // settled at the top again), which let a coin near the navbar jump.
      const under = seg(hp, 0, 0.06), hold = 1 - under * under * (3 - 2 * under);
      if (hold > 0) {
        const k = D / Math.max(1, D - hc.z), lim = yTop / k - hc.r * 1.1;
        if (hc.y > lim) hc.y = lerp(hc.y, lim, hold);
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
    const hide = () => { stack.forEach((c) => c.hide()); band.hide(); storyShield.visible = false; return false; };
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
    // Chapter 2: the band shoots back, tugs, and yanks the leftover home off the right edge.
    if (chap === 2) {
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
    stack.forEach((c, i) => {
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
      if (gone || (chap === 2 && sx > vw / 2 + 200)) return c.hide();
      c.place(x, y, 0, rad, rx + Math.sin(t + i) * 0.04, 0, t * 0.3 + i);
    });

    // Chapter 2, at the end: the shield slams down next to the card once everything is stopped.
    if (chap === 2) {
      const hit = backOut(seg(l, 0.55, 0.8));
      storyShield.visible = hit > 0;
      const S = R * 2.4;
      storyShield.position.set(cardRight + S * 0.85, lerp(edgeY(1, S * 2), f.y + f.h * 0.22, hit), 0);
      storyShield.scale.setScalar(S);
      storyShield.rotation.set(0.12, -0.2, 0);
    } else storyShield.visible = false;
    return true;
  }

  // One coin is 1 USDC. The objects sit on one line: left to right on wide screens, top to bottom on phones (whichever way
  // the wallet's slot is longer). The coins lean toward the viewer, so the one about to leave shows its whole face.
  function vaultScene(t: number): boolean {
    if (!vault) return false;
    const { wallet, agent, gate, row, fly, a0, a1, small } = vault;
    const w = A.vw(), gr = A.vg(), a = A.va();
    if (!w.on && !gr.on && !a.on) {
      [fly, a0, a1, ...row, ...small].forEach((c) => c.hide());
      wallet.g.visible = agent.g.visible = gate.g.visible = false;
      return false;
    }
    const across = w.w > w.h;
    const LEAN = across ? 0.92 : 0.8;
    const R = across ? Math.min(w.h * 0.36, 66) : Math.min(w.w * 0.36, 40);
    const gap = R * 0.5; // between coins in a tube
    // s runs along the line; put() turns it into a position on the page
    const line = across ? w.y : w.x;
    const pos = (r: Rect) => (across ? r.x : -r.y);
    const half = (r: Rect) => (across ? r.w : r.h) / 2;
    const turn = across ? 0 : -Math.PI / 2;
    const rx0 = across ? 0 : LEAN, ry0 = across ? LEAN : 0;
    const put = (c: Coin, s: number, r = R, roll = 0, off = 0, z = 0) =>
      across ? c.set(s, line + off, z, r, rx0, ry0, roll) : c.set(line + off, -s, z, r, rx0, ry0, roll);
    const tube = (o: ReturnType<typeof makeTube>, s0: number, s1: number) => {
      o.g.visible = true;
      o.size(s1 - s0, R * 1.2);
      const s = (s0 + s1) / 2;
      o.g.position.set(across ? s : line, across ? line : -s, 0);
      o.g.rotation.z = turn;
    };
    // The wallet runs off the left edge of a wide screen: it is much bigger than what the agent ever holds.
    const w1 = pos(w) + half(w), w0 = across ? -vw / 2 - 240 : pos(w) - half(w);
    const a0s = pos(a) - half(a), a1s = pos(a) + half(a);
    tube(wallet, w0, w1);
    tube(agent, a0s, a1s);
    const T = vaultTime();
    const front = w1 - R * 0.95; // the coin next to leave
    const slot1 = a0s + (a1s - a0s) * 0.3, slot0 = a0s + (a1s - a0s) * 0.7;
    const gs = pos(gr);

    // Ring
    const shut = T < BLOCK.hit ? seg(T, BLOCK.start + 0.12, BLOCK.start + 0.3) : 1 - seg(T, BLOCK.reset, BLOCK.reset + 0.25);
    const hit = T >= BLOCK.hit ? Math.exp(-(T - BLOCK.hit) * 7) * Math.sin((T - BLOCK.hit) * 38) : 0;
    gate.g.visible = true;
    gate.g.scale.setScalar(R * 1.42);
    gate.g.position.set(across ? gs + hit * 9 : line, across ? line : -(gs + hit * 7), 0);
    gate.g.rotation.set(rx0, ry0 + (across ? Math.sin(t * 0.6) * 0.05 : 0), 0);
    gate.state(passed(T), easeOut(clamp(shut)));

    // Flying coin, and how far the rest of the tube has moved up to take its place (0..1)
    let up = 1;
    fly.hide();
    let pass = -1;
    for (let i = 0; i < LIMIT; i++) if (T >= passAt(i)) pass = i;
    if (T >= BLOCK.start) {
      if (T < BLOCK.home) {
        const near = gs - R * 0.75;
        const s = T < BLOCK.hit ? lerp(front, near, easeIn(seg(T, BLOCK.start, BLOCK.hit)) * 0.6 + seg(T, BLOCK.start, BLOCK.hit) * 0.4) : lerp(near, front, easeOut(seg(T, BLOCK.hit, BLOCK.home)));
        put(fly, s, R, (s - front) / R);
      } else put(fly, front);
      up = 0;
    } else if (pass >= 0) {
      const u = (T - passAt(pass)) / FLY;
      up = easeInOut(clamp((u - 0.12) / 0.6));
      // even speed through the ring at AT_GATE, slowing into the agent's tube
      if (u < 1) put(fly, u < AT_GATE ? lerp(front, gs, (u / AT_GATE) ** 1.35) : lerp(gs, slot1, easeOut(seg(u, AT_GATE, 1))), R, u * 5);
    }
    // up = 1: every coin has moved one place toward the mouth, which looks the same as up = 0 with a coin waiting
    row.forEach((c, j) => {
      const s = front - (j + 1 - up) * gap;
      if (s < w0 + R * 0.7) c.hide(); else put(c, s);
    });

    // Agent's tube: one coin waits in front; when the next lands, the front one becomes small payments at the mouth
    small.forEach((c) => c.hide());
    let last = -1;
    for (let i = 0; i < LIMIT; i++) if (T >= popAt(i)) last = i;
    const since = last < 0 ? 99 : T - popAt(last);
    if (since < 1.2) {
      const p = easeInOut(clamp(since / POP));
      const shrink = 1 - easeIn(seg(since, POP * 0.8, POP * 0.8 + CHANGE.n * CHANGE.gap));
      if (shrink > 0.02) put(a0, lerp(slot0, a1s - R * 0.35, p), R * shrink, since * 6); else a0.hide();
      put(a1, lerp(slot1, slot0, easeInOut(seg(since, 0.3, 0.8))));
    } else { put(a0, slot0); a1.hide(); }
    const rects = vaultRows.map((el) => el.getBoundingClientRect());
    let used = 0;
    for (let i = Math.max(0, last - 1); i <= last; i++) for (let k = 0; k < CHANGE.n; k++) {
      const c = change(i, k, rects.length), u = (T - c.from) / (c.to - c.from);
      const to = rects[c.row];
      if (u <= 0 || u >= 1 || !to || used >= small.length) continue;
      const sx = across ? a1s : line, sy = across ? line : -a1s;
      const ex = to.left + 9 - vw / 2, ey = vh / 2 - (to.top + to.height / 2);
      const e = easeInOut(u);
      small[used++].place(lerp(sx, ex, across ? e : easeOut(clamp(u * 1.8))), lerp(sy, ey, e) + Math.sin(u * Math.PI) * (across ? 26 : 10), 30, (across ? 15 : 11) * Math.min(1, u * 6, (1 - u) * 5 + 0.4), u * 7, 0.4);
    }
    return true;
  }

  const OK = 0x3ddc97, ERR = 0xff4f4f;
  function loupeScene(now: number): boolean {
    if (!loupe) return false;
    moveLoupe(now);
    const r = A.lens();
    loupe.visible = r.on && r.w > 0;
    if (!loupe.visible) return false;
    loupe.position.set(r.x, r.y, 0);
    loupe.scale.setScalar(r.w / 2);
    return true;
  }

  const WHITE = new Color(0xffffff), RED = new Color(0xff3b3b), GLASS = tubeGlass.color.clone();
  function splitScene(t: number): boolean {
    if (!split) return false;
    const { parts, whole, coins, refused } = split;
    const row = A.sw(), slots = [A.s0(), A.s1(), A.s2()];
    if (!row.on) {
      [...parts, whole].forEach((p) => { p.g.visible = false; });
      [...coins, refused].forEach((c) => c.hide());
      return false;
    }
    const T = splitTime();
    const stacked = slots[2].top > slots[0].top + 10;
    const R = stacked ? Math.min(slots[0].h * 0.17, 14) : clamp(row.w * 0.024, 20, 32);
    const dy = R * (stacked ? 1.2 : 1.42); // half the distance between the two bars of a pair
    const pad = R * 0.3, rf = R - pad; // the fill inside the glass
    // apart: 0 = one bar, 1 = three. Metal gives a little before it parts, and settles with a small overshoot.
    const apart = T < JOIN ? (T < CUT ? 0 : backOut(seg(T, CUT, CUT_END)) * 0.55 + easeInOut(seg(T, CUT, CUT_END)) * 0.45) : 1 - easeInOut(seg(T, JOIN, JOIN_END));
    const gather = easeInOut(seg(T, JOIN_END + 0.05, SUM));
    const X0 = row.x - row.w / 2, W = row.w;
    const midY = stacked ? slots[1].y : slots[0].y;
    const tiltX = -0.34 + Math.sin(t * 0.7) * 0.04 + py * 0.25;
    const stop = T >= REFUSED_TURN ? 1 - seg(T, JOIN, JOIN + 0.5) : 0;
    const inner = W - 2 * R; // length a full bar can fill, without the round end every fill starts with

    let before = 0, spentSoFar = 0;
    const tips: number[] = [];
    parts.forEach((p, i) => {
      const share = SHARES[i], r = slots[i], spent = spentBy(i, T);
      // Uncut, the parts reach into each other by their round ends, so together they look like one bar.
      const j0 = X0 + (before / BUDGET) * W - (i ? R : 0), j1 = X0 + ((before + share) / BUDGET) * W + (i < 2 ? R : 0);
      const x0 = lerp(j0, r.x - r.w / 2, apart), x1 = lerp(j1, r.x + r.w / 2, apart);
      const cx = (x0 + x1) / 2, y = lerp(midY, r.y, apart);
      const shake = i === 2 && T >= REFUSED_TURN && T < REFUSED_TURN + 1 ? Math.exp(-(T - REFUSED_TURN) * 6) * Math.sin((T - REFUSED_TURN) * 48) * R * 0.28 : 0;
      p.g.visible = true;
      p.g.position.set(cx + shake, y, 0);
      p.g.rotation.set(tiltX, clamp(apart) * ((Math.sin(t * 0.6 + i * 1.7) * 0.02) / share + px * 0.08), 0);
      if (apart > 0.001) {
        p.limit.set(x0 - cx, x1 - cx, dy, R);
        p.tube.set(x0 - cx, x1 - cx, -dy, R);
      } else p.limit.g.visible = p.tube.g.visible = false;
      // The fill: from the start of its own bar; once the bars have joined it slides up to what the agents before it spent.
      const own = x1 - x0 - 2 * R;
      const f0 = lerp(x0 + pad, X0 + pad + (spentSoFar / BUDGET) * inner, gather);
      const f1 = lerp(x0 + pad + (spent / share) * own, X0 + pad + ((spentSoFar + spent) / BUDGET) * inner, gather);
      const grow = Math.min(1, spent / 0.03); // the first cent grows out of nothing
      p.fill.set(f0 - cx, f1 - cx + 2 * rf * grow, -dy, rf * Math.max(0.02, grow));
      if (spent < 0.002) p.fill.g.visible = false;
      const red = i === 2 ? stop : 0;
      p.core.color.lerpColors(WHITE, RED, red);
      p.core.emissive.copy(p.core.color);
      p.shell.color.lerpColors(GLASS, RED, red * 0.7);
      p.shell.opacity = 0.95;
      tips[i] = f1 + rf + shake;
      before += share;
      spentSoFar += spent;
    });
    whole.g.visible = apart <= 0.001;
    whole.g.position.set(row.x, midY, 0);
    whole.g.rotation.set(tiltX, 0, 0);
    whole.fill.g.visible = false;
    whole.limit.set(-W / 2, W / 2, dy, R);
    whole.tube.set(-W / 2, W / 2, -dy, R);

    // Payments: a coin leaves the end of the fill and drops away (to the side where the text sits beside the bars). The
    // one that doesn't fit gets halfway, turns red and is pulled back.
    const rc = R * (stacked ? 1 : 0.92);
    const away = (i: number, u: number): [number, number, number] => stacked
      ? [tips[i] + u * R * 5.5, slots[i].y - dy + Math.sin(u * Math.PI) * R * 1.6, R * 2.4]
      : [tips[i] + u * R * 1.5, slots[i].y - dy + Math.sin(Math.min(1, u * 2.2) * Math.PI) * R * 0.7 - easeIn(u) * R * 3.6, R * 2.4];
    coins.forEach((c, i) => {
      const pay = PAYS.find((q) => q.who === i && T >= q.at && T < q.at + PAY);
      if (!pay) return c.hide();
      const u = (T - pay.at) / PAY;
      c.set(...away(i, u), rc * Math.min(1, u * 6, (1 - u) * 3.5), 0.15, 0.75 + u * 4.5, 0);
    });
    refused.hide();
    if (T >= REFUSED && T < REFUSED_TURN + 0.6) {
      const out = T < REFUSED_TURN ? easeOut(seg(T, REFUSED, REFUSED_TURN)) : 1 - easeIn(seg(T, REFUSED_TURN + 0.12, REFUSED_TURN + 0.6));
      (T < REFUSED_TURN ? coins[2] : refused).set(...away(2, out * 0.6), rc * Math.min(1, out * 4), 0.15, 0.75 - out * 0.5, 0);
    }
    return true;
  }

  function sellerScene(t: number): boolean {
    if (!till) return false;
    const { g, slot, bar, coin, stops } = till;
    const p = A.rp(), s0 = A.r0(), s1 = A.r1(), s2 = A.r2();
    if (![p, s0, s1, s2].some((r) => r.on)) {
      g.visible = false;
      coin.hide();
      if (stops) { stops.ring.g.visible = stops.api.g.visible = stops.block.g.visible = false; }
      return false;
    }
    const T = stops ? routeTime() : tillTime();
    const print = stops ? PAID.print : TILL.print;

    // The printer: a polished bar with a slit, over the top edge of the paper.
    const Rb = p.h / 2, jolt = printing(T, print) ? Math.sin(t * 90) * 0.7 : 0;
    g.visible = true;
    g.position.set(p.x, p.y + jolt, 0);
    g.rotation.set(0.16, 0, 0);
    bar.set(-p.w / 2, p.w / 2, 0, Rb);
    slot.position.set(0, -Rb * 0.62, Rb * 0.76);
    slot.scale.set(p.w <= 285 ? p.w - 50 : p.w - Rb * 3.4, // the paper is wider in narrow columns (landing.css)
      Rb * 0.13, Rb * 0.2);

    // It lands on top of the printer, stands there while the receipt is printed, and is gone when the receipt is torn off.
    const R = stops ? clamp(Math.min(s0.h * 0.2, s0.w * 0.26), 26, 42) : Rb * 1.15;
    const over = new Vector3(p.x, p.y + Rb + R * 1.02, 0);
    const stand = (land: number, tear: number) => {
      const hop = seg(T, land, land + 0.3), up = easeIn(seg(T, tear - 0.35, tear + 0.05));
      coin.set(over.x, over.y + jolt + Math.sin(hop * Math.PI) * R * 0.22 + up * R, 0, R * (1 - up), 0.1, -Math.PI * 2 * up, 0);
    };
    if (!stops) {
      if (T < TILL.from || T >= TILL.tear + 0.05) coin.hide();
      else if (T >= TILL.till) stand(TILL.till, TILL.tear);
      else {
        // it comes over from the agents' card: from the left, or from above where the cards are stacked
        const u = seg(T, TILL.from, TILL.till), e = easeInOut(u);
        const from = mobile ? { x: p.x - 40, y: p.y + 260 } : { x: p.x - p.w * 1.35, y: p.y - 40 };
        coin.set(lerp(from.x, over.x, e), lerp(from.y, over.y, e) + (mobile ? 0 : Math.sin(u * Math.PI) * 30), 60 * (1 - e), R * easeOut(seg(u, 0, 0.3)), 0.1, -7 * (1 - e), 0);
      }
      return true;
    }

    const across = s1.top < s0.top + 10;
    const { ring, api, block } = stops;
    const rx0 = across ? 0 : 0.8, ry0 = across ? 0.92 : 0;
    const round2 = T >= PAID.tear;

    // Stop 1: the ring; one lamp per check, all green when the payment is valid.
    const c0 = round2 ? FAILED : PAID;
    ring.g.visible = true;
    ring.g.position.set(s0.x, s0.y, 0);
    ring.g.scale.setScalar(R * 1.42);
    ring.g.rotation.set(rx0, ry0, 0);
    const lit = Math.floor(clamp((T - c0.check) / (c0.valid - c0.check - 0.1)) * CHECKS + 1e-6);
    ring.state(lit, 0, T >= c0.valid && T < (round2 ? FAILED.end : PAID.tear));

    // Stop 2: the API; its lamps run while it works, then green (200) or red (500).
    const S = R * 3.1, apiY = s1.y - R * 0.85;
    const wrong = round2 && T >= FAILED.failed ? Math.exp(-(T - FAILED.failed) * 6) * Math.sin((T - FAILED.failed) * 48) * R * 0.16 : 0;
    api.g.visible = true;
    api.g.position.set(s1.x + wrong, apiY, 0);
    api.g.scale.setScalar(S);
    api.g.rotation.set(0.3, -0.42, 0);
    const busy = round2 ? T >= FAILED.api && T < FAILED.failed : T >= PAID.api && T < PAID.done;
    const verdict = round2 ? (T >= FAILED.failed && T < FAILED.end ? ERR : 0) : T >= PAID.done ? OK : 0;
    api.lamps.forEach(({ c }, i) => {
      if (busy) c.color.set(0xffffff).multiplyScalar(0.12 + 0.88 * Math.max(0, Math.sin(t * 13 - i * 1.1)));
      else c.color.set(verdict || 0x23262d);
    });

    // Stop 3: the block; it seals while the coin waits over it.
    const B1 = R * 2.55, sealed = !round2 && T >= PAID.settled ? 1 : 0;
    const flash = sealed ? Math.exp(-(T - PAID.settled) * 3.2) : 0;
    block.g.visible = true;
    block.g.position.set(s2.x, s2.y, 0);
    block.g.scale.setScalar(B1 * (1 + flash * 0.07));
    block.g.rotation.set(0.42, -0.62, 0);
    block.frame.emissive.set(OK).multiplyScalar(sealed * (0.22 + flash * 0.7));
    block.fill.color.set(sealed ? OK : 0xffffff);
    block.fill.opacity = 0.035 + sealed * 0.05 + flash * 0.45;
    // The coin's way: through the ring, then it waits over the API, over the block and on the printer. It touches none of them.
    const at0 = new Vector3(s0.x, s0.y, 0), at1 = new Vector3(s1.x, s1.y + R * 1.95, R * 0.4), at2 = new Vector3(s2.x, s2.y + B1 * 0.74 + R * 1.25, 0);
    const start = across ? new Vector3(-vw / 2 - R * 3, s0.y, 0) : new Vector3(s0.x, s0.y + s0.h * 0.9, 0);
    const face: [number, number] = [rx0, ry0]; // as it stands in the ring
    const front: [number, number] = [0.1, 0];
    // Through the ring: both ways lead straight along its axis near it, and the coin only turns once it is clear of it.
    const axis = new Vector3(0, 0, 1).applyEuler(ring.g.rotation);
    const bend = (a: Vector3, c: Vector3, b: Vector3, e: number) => a.clone().multiplyScalar((1 - e) ** 2).addScaledVector(c, 2 * e * (1 - e)).addScaledVector(b, e * e);
    const intoRing = (e: number) => {
      const c = bend(start, at0.clone().addScaledVector(axis, -R * 4), at0, e), spin = 6 * (1 - easeOut(seg(e, 0, 0.78)));
      coin.set(c.x, c.y, c.z, across ? R : R * easeOut(seg(e, 0, 0.5)), rx0, ry0 - spin, 0);
    };
    const outOfRing = (e: number) => {
      const c = bend(at0, at0.clone().addScaledVector(axis, R * 4), at1, e), k = easeInOut(seg(e, 0.24, 1));
      coin.set(c.x, c.y, c.z, R, lerp(rx0, front[0], k), lerp(ry0, front[1], k), 0);
    };
    // From stop to stop: over the models side by side, in front of them where they are stacked.
    const move = (a: Vector3, b: Vector3, u: number, arc: number) => {
      const e = easeInOut(u), hump = Math.sin(u * Math.PI);
      coin.set(lerp(a.x, b.x, e), lerp(a.y, b.y, e) + (across ? hump * arc : 0), lerp(a.z, b.z, e) + hump * R * (across ? 0.6 : 3), R, ...front, 0);
    };
    const wait = (p1: Vector3, from: number, to: number) => {
      const k = easeInOut(seg(T, from, from + 0.4)) * (1 - easeInOut(seg(T, to - 0.4, to)));
      coin.set(p1.x, p1.y + Math.sin((T - from) * 2.4) * R * 0.06 * k, p1.z, R, front[0], Math.sin((T - from) * 3) * 0.4 * k, 0);
    };
    const k = round2 ? FAILED : PAID;
    if (T < k.from) coin.hide();
    else if (T < k.ring) intoRing(easeOut(seg(T, k.from, k.ring)));
    else if (T < k.go) intoRing(1);
    else if (T < k.api) outOfRing(easeInOut(seg(T, k.go, k.api)));
    else if (!round2) {
      if (T < PAID.leave) wait(at1, PAID.api, PAID.leave);
      else if (T < PAID.block) move(at1, at2, seg(T, PAID.leave, PAID.block), R * 0.5);
      else if (T < PAID.out) wait(at2, PAID.block, PAID.out);
      else if (T < PAID.till) move(at2, over, seg(T, PAID.out, PAID.till), R * 0.7);
      else if (T < PAID.tear + 0.05) stand(PAID.till, PAID.tear);
      else coin.hide();
    } else if (T < FAILED.back) wait(at1, FAILED.api, FAILED.back);
    else if (T < FAILED.gone) {
      const u = seg(T, FAILED.back, FAILED.gone);
      if (u < 0.5) outOfRing(1 - easeInOut(u / 0.5));
      else intoRing(1 - easeIn((u - 0.5) / 0.5));
    } else coin.hide();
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
    const hero = heroScene(), story = storyScene(t);
    const on = [hero, story, vaultScene(t), loupeScene(now), splitScene(t), sellerScene(t), closingScene(t)].some(Boolean);
    if (!on && !drewLast) return;
    drewLast = on;
    place(hero || (story && !mobile)); // on phones the story isn't pinned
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
