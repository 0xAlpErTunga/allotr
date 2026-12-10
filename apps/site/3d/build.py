"""Builds the homepage 3D models in Blender and exports them to public/3d/allotr.glb.

Run with the latest Blender (5.3+), from the repo root:
  Blender -b --factory-startup --python apps/site/3d/build.py -- export
  Blender -b --factory-startup --python apps/site/3d/build.py -- preview <object|all> <out-dir>

Conventions (see README.md): glTF +Y up, +Z toward the viewer. In Blender terms: +Z up, front faces -Y.
Each object is an Empty named after it with mesh children named <object>_<part>.
"""
import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
SITE = os.path.dirname(HERE)
OUT = os.path.join(SITE, "public", "3d", "allotr.glb")
TMP = os.path.join(HERE, ".tmp")

# ---------------------------------------------------------------- scene helpers

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def hex_rgb(h):
    h = h.lstrip("#")
    srgb = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    # Blender colours are linear
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb)


_mats = {}


def mat(name, color="#ffffff", metal=0.0, rough=0.5, coat=0.0, coat_rough=0.05, alpha=1.0, emit=None, emit_strength=0.0, sheen=0.0):
    if name in _mats:
        return _mats[name]
    m = bpy.data.materials.new(name)
    try:
        m.use_nodes = True
    except AttributeError:
        pass
    p = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    p.inputs["Base Color"].default_value = (*hex_rgb(color), 1)
    p.inputs["Metallic"].default_value = metal
    p.inputs["Roughness"].default_value = rough
    p.inputs["Coat Weight"].default_value = coat
    p.inputs["Coat Roughness"].default_value = coat_rough
    if sheen:
        p.inputs["Sheen Weight"].default_value = sheen
    if alpha < 1:
        p.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    if emit:
        p.inputs["Emission Color"].default_value = (*hex_rgb(emit), 1)
        p.inputs["Emission Strength"].default_value = emit_strength
    _mats[name] = m
    return m


def link(obj):
    bpy.context.scene.collection.objects.link(obj)
    return obj


def root(name):
    e = link(bpy.data.objects.new(name, None))
    e.empty_display_size = 0.5
    return e


def mesh_obj(name, bm, material, parent, smooth=True, loc=(0, 0, 0)):
    if smooth:
        for f in bm.faces:
            f.smooth = True
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    me.materials.append(material)
    o = link(bpy.data.objects.new(name, me))
    o.parent = parent
    o.location = loc
    return o


def from_object(obj):
    """Evaluated mesh of a curve/text object, as a new mesh datablock (the source object is removed)."""
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(obj.evaluated_get(dg))
    me.transform(obj.matrix_world)
    bpy.data.objects.remove(obj)
    return me


def bm_of(me):
    bm = bmesh.new()
    bm.from_mesh(me)
    return bm


def merge(meshes):
    bm = bmesh.new()
    for me in meshes:
        bm.from_mesh(me)
    return bm


def rounded_box(sx, sy, sz, r, seg=8):
    """Box sx × sy × sz (X, Y=depth, Z) with every edge rounded by r."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    for v in bm.verts:
        v.co.x *= sx
        v.co.y *= sy
        v.co.z *= sz
    r = min(r, sx / 2 - 1e-4, sy / 2 - 1e-4, sz / 2 - 1e-4)
    bmesh.ops.bevel(bm, geom=list(bm.edges) + list(bm.verts), offset=r, segments=seg, profile=0.5, affect="EDGES", clamp_overlap=True)
    return bm


def lathe(profile, steps, axis_twist=None):
    """Spin an (r, z) profile around Z. axis_twist(v, angle) can displace rim vertices."""
    bm = bmesh.new()
    verts = [bm.verts.new((r, 0, z)) for r, z in profile]
    edges = [bm.edges.new((verts[i], verts[i + 1])) for i in range(len(verts) - 1)]
    bmesh.ops.spin(bm, geom=verts + edges, cent=(0, 0, 0), axis=(0, 0, 1), angle=2 * math.pi, steps=steps, use_duplicate=False)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    if axis_twist:
        for v in bm.verts:
            axis_twist(v, math.atan2(v.co.y, v.co.x))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def arc(cx, cz, rad, a0, a1, n):
    return [(cx + rad * math.cos(a0 + (a1 - a0) * i / n), cz + rad * math.sin(a0 + (a1 - a0) * i / n)) for i in range(n + 1)]


def svg_shape(d, width, depth, bevel):  # kept for marks drawn from SVG paths
    """An SVG path (24×24 viewBox) as a flat extruded mesh lying in XY, facing +Z, centred, `width` wide."""
    os.makedirs(TMP, exist_ok=True)
    path = os.path.join(TMP, "shape.svg")
    with open(path, "w") as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="{d}"/></svg>')
    before = set(bpy.data.objects)
    bpy.ops.import_curve.svg(filepath=path)
    new = [o for o in bpy.data.objects if o not in before]
    meshes = []
    for o in new:
        cu = o.data
        cu.dimensions = "2D"
        cu.fill_mode = "BOTH"
        cu.resolution_u = 5
        meshes.append(from_object(o))
    for c in list(bpy.data.collections):
        if not c.objects:
            bpy.data.collections.remove(c)
    bm = merge(meshes)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-7)
    xs = [v.co.x for v in bm.verts]
    ys = [v.co.y for v in bm.verts]
    w = max(xs) - min(xs)
    h = max(ys) - min(ys)
    cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    k = width / max(w, h)
    for v in bm.verts:
        v.co.x = (v.co.x - cx) * k
        v.co.y = (v.co.y - cy) * k
        v.co.z = 0
    bmesh.ops.dissolve_limit(bm, angle_limit=0.001, verts=bm.verts, edges=bm.edges)
    return extrude_flat(bm, depth, bevel)


def extrude_flat(bm, depth, bevel):
    """Extrude a flat XY face set along +Z by depth and round its top edge by bevel."""
    faces = [f for f in bm.faces]
    for f in faces:
        if f.normal.z < 0:
            f.normal_flip()
    ret = bmesh.ops.extrude_face_region(bm, geom=faces)
    top = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
    for v in top:
        v.co.z += depth
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if bevel > 0:
        top_set = set(top)
        # edges where the top face meets a side wall
        rim = [e for e in bm.edges if all(v in top_set for v in e.verts) and len(e.link_faces) == 2
               and abs(e.link_faces[0].normal.z - e.link_faces[1].normal.z) > 0.5]
        if rim:
            bmesh.ops.bevel(bm, geom=rim, offset=bevel, segments=2, profile=0.5, affect="EDGES", clamp_overlap=True)
    return bm


def outline_shape(points, depth, bevel):
    """A closed XY polygon (list of (x, y)) as an extruded mesh facing +Z."""
    bm = bmesh.new()
    vs = [bm.verts.new((x, y, 0)) for x, y in points]
    bm.faces.new(vs)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.dissolve_limit(bm, angle_limit=0.001, verts=bm.verts, edges=bm.edges)
    return extrude_flat(bm, depth, bevel)


def rounded_rect(w, h, r, n=8):
    pts = []
    for cx, cy, a0 in ((w / 2 - r, h / 2 - r, 0), (-w / 2 + r, h / 2 - r, math.pi / 2), (-w / 2 + r, -h / 2 + r, math.pi), (w / 2 - r, -h / 2 + r, 1.5 * math.pi)):
        for i in range(n + 1):
            a = a0 + (math.pi / 2) * i / n
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def face_front(bm):
    """Turn geometry built facing +Z (XY plane) to face the viewer (-Y in Blender = +Z in glTF), +Y becoming up."""
    bmesh.ops.rotate(bm, verts=bm.verts, cent=(0, 0, 0), matrix=Matrix.Rotation(math.radians(90), 3, "X"))
    return bm


def move(bm, x=0, y=0, z=0):
    bmesh.ops.translate(bm, verts=bm.verts, vec=(x, y, z))
    return bm


def text_mesh(s, size, depth, bevel=0.0):
    cu = bpy.data.curves.new("txt", "FONT")
    cu.body = s
    cu.size = size
    cu.extrude = depth / 2
    if bevel:
        cu.bevel_depth = bevel
        cu.bevel_resolution = 2
    cu.align_x = "CENTER"
    cu.align_y = "CENTER"
    cu.resolution_u = 3
    o = link(bpy.data.objects.new("txt", cu))
    return from_object(o)


def uv_disc(radius, segments=96):
    """A flat disc in XY facing +Z with UVs 0..1 across its bounding square (for images drawn at runtime)."""
    bm = bmesh.new()
    bmesh.ops.create_circle(bm, cap_ends=True, segments=segments, radius=radius)
    uv = bm.loops.layers.uv.new()
    for f in bm.faces:
        for lp in f.loops:
            lp[uv].uv = (lp.vert.co.x / (2 * radius) + 0.5, lp.vert.co.y / (2 * radius) + 0.5)
    return bm


def curve_mesh(points, bevel, closed=False, res=4):
    """A round tube along a poly line of (x, y, z) points."""
    cu = bpy.data.curves.new("c", "CURVE")
    cu.dimensions = "3D"
    cu.bevel_depth = bevel
    cu.bevel_resolution = res
    cu.use_fill_caps = not closed
    sp = cu.splines.new("POLY")
    sp.points.add(len(points) - 1)
    for p, (x, y, z) in zip(sp.points, points):
        p.co = (x, y, z, 1)
    sp.use_cyclic_u = closed
    return bm_of(from_object(link(bpy.data.objects.new("c", cu))))


def add(bm, other):
    """Append bmesh `other` into `bm` (other is freed)."""
    me = bpy.data.meshes.new("tmp")
    other.to_mesh(me)
    other.free()
    bm.from_mesh(me)
    bpy.data.meshes.remove(me)
    return bm


def uv_plane(w, h):
    bm = bmesh.new()
    uv = bm.loops.layers.uv.new()
    bmesh.ops.create_grid(bm, x_segments=1, y_segments=1, size=0.5, calc_uvs=True)
    for v in bm.verts:
        v.co.x *= w
        v.co.y *= h
    return bm


# ---------------------------------------------------------------- materials

def coin_mats(finish):
    """Relief material per finish (the page colours the shared body)."""
    if finish == "silver":
        return mat("emboss_dark", "#3b3f47", metal=1, rough=0.3)
    if finish == "gold":
        return mat("emboss_gold", "#fff3cf", metal=1, rough=0.14)
    return mat("emboss_silver", "#f1f2f4", metal=1, rough=0.16)


# ---------------------------------------------------------------- objects

COIN_T = 0.075  # half thickness of the face plane


def coin_body():
    """The coin body shared by every finish (the page colours it): radius 1, raised rim, recessed faces, reeded edge."""
    r = root("coin")
    t = COIN_T
    prof = [(0, t)]
    prof += [(0.72, t), (0.74, t + 0.006)]
    prof += arc(0.78, t + 0.006, 0.04, math.pi, math.pi / 2, 3)[1:]          # inner rim wall, rounded
    prof += [(0.86, t + 0.046)]
    prof += arc(0.86, t + 0.006, 0.04, math.pi / 2, 0, 3)[1:]
    prof += arc(0.955, t - 0.015, 0.03, math.pi / 2, 0, 3)                     # outer rounded edge
    prof += [(0.985, 0.0)]
    mirrored = [(x, -z) for x, z in reversed(prof[:-1])]
    prof = prof + mirrored

    def reed(v, a):
        rr = math.hypot(v.co.x, v.co.y)
        if rr > 0.97 and abs(v.co.z) < t - 0.02:
            k = 1 - 0.01 * (0.5 + 0.5 * math.cos(a * 120))
            v.co.x *= k
            v.co.y *= k

    bm = lathe(prof, 360, reed)
    face_front(bm)
    mesh_obj("coin_body", bm, mat("coin_usdc", "#2775ca", metal=0.6, rough=0.32, coat=1, coat_rough=0.06), r)
    return r


def coin_relief(finish):
    """Front relief of a coin, sitting on the face (the page mirrors it for the back): the mark, a ring of lettering
    and a beaded border. USDC shows a dollar sign between two arcs; gold and silver show the Allotr bars."""
    r = root(f"coin_relief_{finish}")
    emb_m = coin_mats(finish)
    bm = bmesh.new()
    if finish == "usdc":
        dollar = bm_of(text_mesh("$", 0.78, 0.04, 0.006))
        add(bm, move(dollar, z=0.02))
        for side in (-1, 1):
            a0 = math.pi - math.radians(48) if side < 0 else -math.radians(48)
            pts = [(0.47 * math.cos(a0 + math.radians(96) * i / 24), 0.47 * math.sin(a0 + math.radians(96) * i / 24), 0.015) for i in range(25)]
            add(bm, curve_mesh(pts, 0.026, res=3))
    else:
        for w, x, y in ((0.86, 0, 0.15), (0.48, -0.19, -0.15)):
            add(bm, move(outline_shape(rounded_rect(w * 0.82, 0.15, 0.075, 6), 0.035, 0.012), x, y, 0))
    bm.from_mesh(coin_lettering(finish))
    for i in range(96):
        a = 2 * math.pi * i / 96
        b = bmesh.new()
        bmesh.ops.create_uvsphere(b, u_segments=8, v_segments=4, radius=0.011)
        add(bm, move(b, 0.705 * math.cos(a), 0.705 * math.sin(a), 0.004))
    move(bm, z=COIN_T - 0.002)
    face_front(bm)
    mesh_obj(f"coin_relief_{finish}_mesh", bm, emb_m, r, smooth=False)
    return r


def coin_lettering(finish):
    text = "USDC · AGENT BUDGET · ALLOTR · " if finish == "usdc" else "ALLOTR · AGENT BUDGET · ALLOTR · AGENT BUDGET · "
    n = len(text)
    bm = bmesh.new()
    rad = 0.6
    for i, ch in enumerate(text):
        if ch == " ":
            continue
        me = text_mesh(ch, 0.095, 0.02)
        a = math.pi / 2 - (i / n) * 2 * math.pi
        m = Matrix.Translation((rad * math.cos(a), rad * math.sin(a), 0.01)) @ Matrix.Rotation(a - math.pi / 2, 4, "Z")
        me.transform(m)
        bm.from_mesh(me)
        bpy.data.meshes.remove(me)
    out = bpy.data.meshes.new("ring")
    bm.to_mesh(out)
    bm.free()
    return out


def mark():
    """Width 1. Top: polished limit bar. Bottom: clear shell with a glowing fill (origin at its left end)."""
    r = root("mark")
    W, H, R = 1.0, 0.17, 0.084
    top = rounded_box(W, H, H, R, 10)
    mesh_obj("mark_top", top, mat("satin_silver", "#f4f5f7", metal=1, rough=0.2, coat=1, coat_rough=0.04), r, loc=(0, 0, 0.13))
    shell = rounded_box(W, H, H, R, 10)
    mesh_obj("mark_shell", shell, mat("frost", "#dfe6f2", metal=0, rough=0.14, coat=1, coat_rough=0.03, alpha=0.42,
                                      emit="#aab6cc", emit_strength=0.35), r, loc=(0, 0, -0.13))
    # A polished outline around the shell's front and back, like the outlined bar in the logo.
    for y in (-H / 2 - 0.004, H / 2 + 0.004):
        pts = [(x, y, z) for x, z in rounded_rect(W - 0.01, H - 0.01, R - 0.006, 10)]
        mesh_obj("mark_outline", curve_mesh(pts, 0.007, closed=True, res=3), mat("satin_silver", "#f4f5f7"), r, loc=(0, 0, -0.13))
    fw = W - 0.06
    fill = rounded_box(fw, H - 0.07, H - 0.07, (H - 0.07) / 2 - 0.002, 8)
    move(fill, x=fw / 2)
    mesh_obj("mark_fill", fill, mat("glow_white", "#ffffff", metal=0, rough=0.3, emit="#ffffff", emit_strength=2.5), r, loc=(-fw / 2, 0, -0.13))
    return r


def shield_outline(scale=1.0, n=24):
    """Shield silhouette (y up), the same shape as the code-built one."""
    def bez(p0, p1, p2, p3):
        return [tuple((1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d for a, b, c, d in zip(p0, p1, p2, p3))
                for t in (i / n for i in range(1, n + 1))]
    pts = [(0, 1)]
    pts += bez((0, 1), (0.3, 0.86), (0.6, 0.78), (0.86, 0.74))
    pts += [(0.86, 0.02)]
    pts += bez((0.86, 0.02), (0.86, -0.52), (0.46, -0.92), (0, -1.12))
    pts += bez((0, -1.12), (-0.46, -0.92), (-0.86, -0.52), (-0.86, 0.02))
    pts += [(-0.86, 0.74)]
    pts += bez((-0.86, 0.74), (-0.6, 0.78), (-0.3, 0.86), (0, 1))[:-1]
    cy = -0.06
    return [(x * scale, (y - cy) * scale + cy) for x, y in pts]


def dome_shape(outline, base, height, rings=14):
    """A domed plate on a closed XY outline, facing +Z: straight side wall up to `base`, then concentric scaled copies
    of the outline rising to `height` above it at the centre (a smooth, slightly flattened bulge)."""
    bm = bmesh.new()
    n = len(outline)
    cx = sum(x for x, _ in outline) / n
    cy = sum(y for _, y in outline) / n
    bottom = [bm.verts.new((x, y, 0)) for x, y in outline]
    prev = [bm.verts.new((x, y, base)) for x, y in outline]
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((bottom[i], bottom[j], prev[j], prev[i]))
    for k in range(1, rings):
        u = k / rings
        s = 1 - u
        z = base + height * (1 - s ** 2) ** 0.8
        cur = [bm.verts.new((cx + (x - cx) * s, cy + (y - cy) * s, z)) for x, y in outline]
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((prev[i], prev[j], cur[j], cur[i]))
        prev = cur
    top = bm.verts.new((cx, cy, base + height))
    for i in range(n):
        bm.faces.new((prev[i], prev[(i + 1) % n], top))
    bm.faces.new(list(reversed(bottom)))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def shield():
    r = root("shield")
    chrome = mat("chrome", "#eef0f3", metal=1, rough=0.06, coat=0.5)
    # back plate: polished, with a rounded front edge
    frame = outline_shape(shield_outline(1.0), 0.16, 0.07)
    move(frame, z=-0.08)
    face_front(frame)
    mesh_obj("shield_frame", frame, chrome, r)
    # a dark gunmetal bezel step between the plate and the field, so the field reads as set into the frame
    bezel = outline_shape(shield_outline(0.9), 0.05, 0.02)
    move(bezel, z=0.08)
    face_front(bezel)
    mesh_obj("shield_bezel", bezel, mat("gunmetal", "#23262c", metal=0.9, rough=0.32, coat=0.3), r)
    # the field: green enamel, domed, under a clear coat
    field = dome_shape(shield_outline(0.8, 40), 0.03, 0.11)
    move(field, z=0.13)
    face_front(field)
    mesh_obj("shield_field", field, mat("enamel", "#0f8a5a", metal=0.15, rough=0.16, coat=1, coat_rough=0.02), r)
    # a thin polished rim round the field
    pts = [(x, -0.16, y) for x, y in shield_outline(0.81, 32)]
    mesh_obj("shield_lip", curve_mesh(pts, 0.016, closed=True, res=4), chrome, r)
    # check mark: a round tube standing proud of the dome, glowing
    cu = bpy.data.curves.new("check", "CURVE")
    cu.dimensions = "3D"
    cu.bevel_depth = 0.08
    cu.bevel_resolution = 8
    cu.use_fill_caps = True
    sp = cu.splines.new("BEZIER")
    pts = [(-0.34, 0.0), (-0.1, -0.24), (0.38, 0.28)]
    sp.bezier_points.add(len(pts) - 1)
    for bp, (x, y) in zip(sp.bezier_points, pts):
        bp.co = (x, y, 0)
        bp.handle_left_type = bp.handle_right_type = "VECTOR"
    o = link(bpy.data.objects.new("check", cu))
    me = from_object(o)
    bm = bm_of(me)
    move(bm, z=0.33)
    face_front(bm)
    mesh_obj("shield_check", bm, mat("glow_white", "#ffffff", emit="#ffffff", emit_strength=2.5), r)
    return r


def ring():
    """Radius 1: the approval ring that holds a payment, a flat band with studs. Front faces the viewer."""
    r = root("ring")
    m = mat("amber", "#ffb547", metal=1, rough=0.22, emit="#6a3c00", emit_strength=0.5)
    band = lathe([(0.84, -0.07), (0.98, -0.07)] + arc(0.98, 0.0, 0.07, -math.pi / 2, math.pi / 2, 8)[1:]
                 + [(0.84, 0.07), (0.82, 0.03), (0.82, -0.03), (0.84, -0.07)], 160)
    face_front(band)
    mesh_obj("ring_band", band, m, r)
    studs = bmesh.new()
    for i in range(12):
        a = 2 * math.pi * i / 12
        b = bmesh.new()
        bmesh.ops.create_uvsphere(b, u_segments=16, v_segments=8, radius=0.04)
        add(studs, move(b, 0.91 * math.cos(a), 0.91 * math.sin(a), 0.07))
    face_front(studs)
    mesh_obj("ring_studs", studs, m, r)
    return r


BUILDERS = {
    "coin": coin_body,
    "coin_relief_usdc": lambda: coin_relief("usdc"),
    "coin_relief_gold": lambda: coin_relief("gold"),
    "coin_relief_silver": lambda: coin_relief("silver"),
    "mark": mark,
    "shield": shield,
    "ring": ring,
}


# ---------------------------------------------------------------- export / preview

def export():
    reset()
    _mats.clear()
    for name, build in BUILDERS.items():
        build()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=OUT, export_format="GLB", export_yup=True, export_apply=True,
                              export_normals=True, export_materials="EXPORT",
                              export_cameras=False, export_lights=False,
                              # Draco: the page decodes it with three's decoder (copied to public/3d/draco)
                              export_draco_mesh_compression_enable=True, export_draco_mesh_compression_level=7,
                              export_draco_position_quantization=14, export_draco_normal_quantization=10)
    print("EXPORTED", OUT, os.path.getsize(OUT))


def preview(names, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for name in names:
        reset()
        _mats.clear()
        obj = BUILDERS[name]()
        scene = bpy.context.scene
        scene.render.engine = "BLENDER_EEVEE"
        scene.render.resolution_x, scene.render.resolution_y = 900, 640
        scene.render.film_transparent = False
        world = bpy.data.worlds.new("w")
        scene.world = world
        try:
            world.use_nodes = True
        except AttributeError:
            pass
        bg = world.node_tree.nodes.get("Background")
        bg.inputs[0].default_value = (0.02, 0.022, 0.026, 1)
        bg.inputs[1].default_value = 1.0
        # bounding size
        pts = []
        for ch in obj.children_recursive:
            if ch.type == "MESH":
                pts += [ch.matrix_world @ Vector(c) for c in ch.bound_box]
        size = max((max(p[i] for p in pts) - min(p[i] for p in pts)) for i in range(3))
        cam = bpy.data.cameras.new("cam")
        cam.type = "ORTHO"
        cam.ortho_scale = size * 1.9
        co = link(bpy.data.objects.new("cam", cam))
        co.location = Vector((0.55, -1.0, 0.42)).normalized() * 12
        co.rotation_euler = (co.location * -1).to_track_quat("-Z", "Y").to_euler()
        scene.camera = co
        for loc, energy, s, col in (((-4, -5, 7), 1800, 6, (1, 1, 1)), ((6, -2, 2), 900, 3, (1, 0.93, 0.85)), ((-6, 3, 1), 900, 3, (0.85, 0.9, 1)), ((0, -8, -2), 300, 8, (1, 1, 1))):
            l = bpy.data.lights.new("l", "AREA")
            l.energy = energy
            l.size = s
            l.color = col
            lo = link(bpy.data.objects.new("l", l))
            lo.location = loc
            lo.rotation_euler = (Vector((0, 0, 0)) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = os.path.join(out_dir, f"{name}.png")
        bpy.ops.render.render(write_still=True)
        print("RENDERED", scene.render.filepath)


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    cmd = argv[0] if argv else "export"
    if cmd == "export":
        export()
    elif cmd == "preview":
        which = argv[1] if len(argv) > 1 else "all"
        out = argv[2] if len(argv) > 2 else os.path.join(TMP, "preview")
        preview(list(BUILDERS) if which == "all" else which.split(","), out)
