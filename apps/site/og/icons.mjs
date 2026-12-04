// Renders the raster icons from public/favicon.svg with headless Chrome (needs Google Chrome installed):
//   public/favicon.ico (48 px PNG inside an ICO), favicon-96.png, apple-touch-icon.png (180), icon-192.png, icon-512.png
// Search engines and some browsers ask for /favicon.ico or a PNG; Google wants a square icon whose size is a multiple of
// 48 px. icon-512.png is also the Organization logo in the structured data.
// Run: npm run icons --workspace=apps/site
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const svg = readFileSync("public/favicon.svg", "utf8");
const dir = mkdtempSync(join(tmpdir(), "icons-"));

function render(size, out) {
  const page = join(dir, `i${size}.html`);
  writeFileSync(page, `<!doctype html><html><head><style>html,body{margin:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent}svg{display:block;width:100%;height:100%}</style></head><body>${svg}</body></html>`);
  execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1",
    "--default-background-color=00000000", `--window-size=${size},${size}`, `--screenshot=${out}`, page], { stdio: "ignore" });
}

render(96, "public/favicon-96.png");
render(180, "public/apple-touch-icon.png");
render(192, "public/icon-192.png");
render(512, "public/icon-512.png");

// favicon.ico: an ICO directory with one 48×48 PNG entry (PNG payloads are valid in ICO since Windows Vista).
const png48 = join(dir, "48.png");
render(48, png48);
const png = readFileSync(png48);
const header = Buffer.alloc(6 + 16);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(1, 4); // one image
header.writeUInt8(48, 6); // width
header.writeUInt8(48, 7); // height
header.writeUInt8(0, 8); // no palette
header.writeUInt8(0, 9); // reserved
header.writeUInt16LE(1, 10); // colour planes
header.writeUInt16LE(32, 12); // bits per pixel
header.writeUInt32LE(png.length, 14); // image size
header.writeUInt32LE(22, 18); // offset of the image data
writeFileSync("public/favicon.ico", Buffer.concat([header, png]));
console.log("icons written to public/");
