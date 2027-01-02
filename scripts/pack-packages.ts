// Builds the publishable npm packages into dist-npm/<name>/.
//
// In the repo the libraries run as TypeScript, with no build step. Node refuses to do that for files under node_modules, so
// what goes to npm is compiled: JavaScript + type declarations in dist/, a package.json whose exports point there, the
// license and the README. Nothing here publishes: `npm publish dist-npm/<name> --access public` is run by hand, `selflatch`
// first, then `shared` (the others depend on them).
//
//   npm run packages:build            # all of them
//   npm run packages:build -- 0.1.1   # with another version

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist-npm");
const tmp = join(out, ".build");
const REPO = "https://github.com/0xAlpErTunga/allotr";
const version = process.argv[2] ?? "0.1.0";
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${version}`);

const names = readdirSync(join(root, "packages")).filter((n) => existsSync(join(root, "packages", n, "package.json")));

rmSync(out, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

// One compile for all packages: they import each other by package name, and those imports must stay as they are.
writeFileSync(join(tmp, "tsconfig.json"), JSON.stringify({
  compilerOptions: {
    target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, skipLibCheck: true, types: ["node"],
    erasableSyntaxOnly: true, verbatimModuleSyntax: true,
    rewriteRelativeImportExtensions: true, declaration: true, sourceMap: false,
    rootDir: join(root, "packages"), outDir: join(tmp, "js"),
  },
  include: names.map((n) => join(root, "packages", n, "src")),
}, null, 2));
execFileSync("npx", ["tsc", "-p", join(tmp, "tsconfig.json")], { cwd: root, stdio: "inherit" });

type Manifest = Record<string, unknown> & { name: string; exports: Record<string, string>; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
const built = (p: string, ext: string) => p.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, ext);

for (const n of names) {
  const dir = join(root, "packages", n);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
  const dest = join(out, n);
  cpSync(join(tmp, "js", n, "src"), join(dest, "dist"), { recursive: true });
  for (const f of ["LICENSE", "README.md"]) {
    if (!existsSync(join(dir, f))) throw new Error(`${pkg.name}: ${f} is missing`);
    cpSync(join(dir, f), join(dest, f));
  }
  for (const f of ["NOTICE", "CHANGELOG.md"]) if (existsSync(join(dir, f))) cpSync(join(dir, f), join(dest, f));
  const { private: _private, devDependencies: _dev, ...rest } = pkg;
  const dependencies = Object.fromEntries(Object.entries(pkg.dependencies ?? {}).map(([k, v]) => [k, v === "*" ? `^${version}` : v])); // "*": one of these packages
  const manifest = {
    ...rest,
    version,
    exports: Object.fromEntries(Object.entries(pkg.exports).map(([k, v]) => [k, { types: built(v, ".d.ts"), default: built(v, ".js") }])),
    ...(Object.keys(dependencies).length ? { dependencies } : { dependencies: undefined }),
    files: ["dist", "LICENSE", "NOTICE", "README.md", "CHANGELOG.md"],
    engines: { node: n === "selflatch" ? ">=22.13" : ">=22" }, // node:sqlite without a flag
    homepage: n === "selflatch" ? `${REPO}/tree/main/packages/selflatch#readme` : "https://allotr.xyz",
    repository: { type: "git", url: `git+${REPO}.git`, directory: `packages/${n}` },
    bugs: { url: `${REPO}/issues` },
    publishConfig: { access: "public" },
  };
  for (const target of Object.values(manifest.exports)) {
    for (const f of Object.values(target)) if (!existsSync(join(dest, f))) throw new Error(`${pkg.name}: ${f} was not built`);
  }
  writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`${pkg.name}@${version} → dist-npm/${n}`);
}
rmSync(tmp, { recursive: true, force: true });
