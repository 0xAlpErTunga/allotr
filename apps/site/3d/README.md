# Homepage 3D models

The homepage's WebGL stage (`src/scripts/stage3d.ts`) loads `public/3d/allotr.glb` if it exists. Every object below
is one **top-level node** in that file, found by its name. An object missing from the file falls back to the
shapes built in code, so the page always works.

The models are made in Blender (latest release) from a script in this folder, so they can be rebuilt and
reviewed like code. The script (`build.py`) exports Draco-compressed glTF 2.0 binary to `public/3d/allotr.glb`;
the page decodes it with three.js's decoder, copied from `node_modules/three/examples/jsm/libs/draco/gltf/` to
`public/3d/draco/` (copy again when three is upgraded).

```bash
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup --python apps/site/3d/build.py -- export
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup --python apps/site/3d/build.py -- preview all
```

`preview` renders each object to `apps/site/3d/.tmp/preview/` for review.

## Conventions

- Units: the stage scales each object, so only proportions matter. Sizes below are in Blender units.
- Axes are glTF's: **+Y up, +Z toward the viewer** (Blender's exporter converts from Blender's Z-up when "+Y Up"
  is on). "Front" below means the side facing +Z.
- Each node's origin is the object's centre, unless noted.
- Materials: Principled BSDF only, so they export as glTF PBR (base colour, metallic, roughness, clearcoat,
  transmission, emission). No procedural textures in the export; bake them to images if needed.
- Children are named `<object>_<part>`; the page finds the parts it paints at runtime by that suffix. Those need 0..1 UVs across their face.
- Keep the whole file small (target well under 1 MB): modest polygon counts, textures at most 1024 px.

## Objects

| Node | Size | Notes |
|---|---|---|
| `coin` | radius 1, faces on ±Z | One shared body (raised rim, recessed faces, reeded edge). The page colours it per finish (USDC blue, gold, silver). |
| `coin_relief_<finish>` | same frame as `coin` | Front relief for `usdc` (dollar sign between two arcs), `gold` and `silver` (the Allotr bars), with a ring of lettering and a beaded border. The page mirrors it for the back. No AI brand marks on coins. |
| `mark` | width 1, bars along X | Top bar: polished metal (the limit). Bottom bar: frosted shell with a polished outline. Child mesh **`fill`** inside the shell with its **origin at its left end**: the page scales it along X to show what's spent. |
| `shield` | height ~2.1, width ~1.7 | Chrome frame and inner lip, emerald field, white check (emissive). The page adds the green glow light. |
| `ring` | radius 1 | Story approval ring: a band with studs; the page gives it a fading amber material. |

The elastic band and the limit barrier (two posts and a shader energy field that ripples where the coin hits) in the story are drawn by the page (their shape or surface changes every frame), not modelled. The wallet section and the agents/sellers doors use HTML product cards, not models.
