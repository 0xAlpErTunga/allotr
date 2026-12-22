// A curtain of light behind a page's headline (canvas[data-lightfall]): soft slanted beams fall from the top edge and
// drift slowly; they are dimmer behind the text and a little brighter around the pointer. A small WebGL shader: 30
// frames a second, only while on screen, one still picture with reduced motion, and simply nothing without WebGL.
import { liveLoop } from "./live.ts";

const FRAME = 1 / 30;
const VERTEX = "attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }";
const FRAGMENT = `
precision highp float;
uniform vec2 size;     // of the canvas, in its own pixels
uniform float scale;   // canvas pixels per CSS pixel
uniform float time;
uniform vec3 mouse;    // CSS pixels from the top left, and its strength

float rand(vec3 v) { v = fract(v * 0.1031); v += dot(v, v.zyx + 31.32); return fract((v.x + v.y) * v.z); }
float noise(vec3 v) {
  vec3 i = floor(v), f = fract(v);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 o = vec2(0.0, 1.0);
  return mix(
    mix(mix(rand(i), rand(i + o.yxx), f.x), mix(rand(i + o.xyx), rand(i + o.yyx), f.x), f.y),
    mix(mix(rand(i + o.xxy), rand(i + o.yxy), f.x), mix(rand(i + o.xyy), rand(i + o.yyy), f.x), f.y), f.z);
}
void main() {
  vec2 page = size / scale;
  vec2 at = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y) / scale;
  float t = time / 9.0;
  float y = at.y / page.y;
  // a beam keeps its place along the slant; a phone shows fewer of them, not squeezed ones
  float x = (at.x + at.y * 0.28) / 420.0;
  float beams = noise(vec3(x * 1.9, t, 1.0)) * 0.58 + noise(vec3(x * 4.7, t * 1.5, 5.0)) * 0.3 + noise(vec3(x * 13.0, t * 2.0, 11.0)) * 0.12;
  float reach = 0.3 + 0.6 * noise(vec3(x * 1.2, 9.0, t * 0.8));
  float v = 1.25 * pow(beams, 2.9) * exp(-y * 1.55 / reach);
  // quieter behind the text, gone before the bottom edge
  vec2 middle = (at - page * vec2(0.5, 0.36)) / vec2(min(page.x * 0.5, 620.0), page.y * 0.42);
  v *= mix(page.x < 760.0 ? 0.2 : 0.3, 1.0, smoothstep(0.62, 1.3, length(middle)));
  if (page.x < 760.0) v *= 0.75;
  vec2 d = (at - mouse.xy) / vec2(170.0, 260.0);
  v *= 1.0 + mouse.z * 0.7 * exp(-dot(d, d));
  v *= 1.0 - smoothstep(0.7, 1.0, y);
  // a grain finer than one step of grey, so the soft falloff shows no bands
  v = max(0.0, v + (rand(vec3(gl_FragCoord.xy, floor(time * 12.0))) - 0.5) * 0.012);
  gl_FragColor = vec4(vec3(0.957, 0.965, 0.98) * v, v);
}`;

for (const canvas of document.querySelectorAll<HTMLCanvasElement>("[data-lightfall]")) {
  const gl = canvas.getContext("webgl", { antialias: false, depth: false, powerPreference: "low-power" });
  const program = gl?.createProgram();
  if (!gl || !program) continue;
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) continue;
  gl.useProgram(program);
  // one triangle that covers the canvas
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  const at = (name: string) => gl.getUniformLocation(program, name);
  const size = at("size"), scale = at("scale"), time = at("time"), pointer = at("mouse");

  const mouse = { x: 0, y: 0, on: false, power: 0 };
  let last = 0;
  const draw = (now: number) => {
    gl.uniform1f(time, now % 3600);
    gl.uniform3f(pointer, mouse.x, mouse.y, mouse.power);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  new ResizeObserver(() => {
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(canvas.clientWidth * dpr);
    canvas.height = Math.round(canvas.clientHeight * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(size, canvas.width, canvas.height);
    gl.uniform1f(scale, dpr);
    draw(last || 20);
  }).observe(canvas);

  addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const b = canvas.getBoundingClientRect();
    mouse.x = e.clientX - b.left; mouse.y = e.clientY - b.top;
    mouse.on = mouse.y < b.height;
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { mouse.on = false; });

  liveLoop(canvas, (now) => {
    if (now - last < FRAME * 0.9) return;
    last = now;
    mouse.power += ((mouse.on ? 1 : 0) - mouse.power) * 0.08;
    draw(now);
  });
}
