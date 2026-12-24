# -*- coding: utf-8 -*-
"""从游戏原生载具 GLB 中提取真实 ERA 模块（单个 ex_era_* 节点）为独立小 GLB。

不生成任何自造几何：顶点、法线、UV、材质贴图全部来自离线版游戏模型；
只保留被提取节点及其引用到的顶点/索引/基础色贴图，并把贴图缩到适合预览的大小。
"""
from __future__ import annotations

import io
import json
import struct
from pathlib import Path

import numpy as np

try:
    from PIL import Image
except Exception:  # pragma: no cover
    Image = None

# 游戏内真实 ERA 模块目录：每个家族不只一种砖，按实物形状（主砖 / 软包 / 侧裙 / 炮塔楔形等）
# 从实装该型 ERA 的载具 ex_era_* 节点中抽取单件，全部保留原始网格与迷彩贴图。
ERA_REAL_SPECS = [
    # ---- 接触-1（Kontakt-1）· T-72B3（2017） ----
    {
        "id": "k1_standard", "class": "ERA_K_I", "classLabel": "接触-1（Kontakt-1）",
        "variant": "车体标准砖", "variantKey": "brick", "default": True,
        "unit": "ussr_t_72b3_2017_race", "node": "ex_era_hull_01",
        "source": "T-72B3（2017）车体标准 ERA 砖", "segment": "",
    },
    {
        "id": "k1_side", "class": "ERA_K_I", "classLabel": "接触-1（Kontakt-1）",
        "variant": "侧裙竖砖", "variantKey": "side",
        "unit": "ussr_t_72b3_2017_race", "node": "ex_era_hull_15",
        "source": "T-72B3（2017）侧裙 ERA 盒", "segment": "",
    },
    {
        "id": "k1_turret_wedge", "class": "ERA_K_I", "classLabel": "接触-1（Kontakt-1）",
        "variant": "炮塔楔形块", "variantKey": "turret_wedge",
        "unit": "ussr_t_72b3_2017_race", "node": "ex_era_turret_02",
        "source": "T-72B3（2017）炮塔楔形 ERA", "segment": "",
    },
    {
        "id": "k1_turret_small", "class": "ERA_K_I", "classLabel": "接触-1（Kontakt-1）",
        "variant": "炮塔顶小砖", "variantKey": "turret_small",
        "unit": "ussr_t_72b3_2017_race", "node": "ex_era_turret_09",
        "source": "T-72B3（2017）炮塔顶部小 ERA 砖", "segment": "",
    },
    # ---- 接触-5（Kontakt-5）· T-90A ----
    {
        "id": "k5_standard", "class": "ERA_K_V", "classLabel": "接触-5（Kontakt-5）",
        "variant": "车体标准砖", "variantKey": "brick", "default": True,
        "unit": "ussr_t_90a", "node": "ex_era_hull_01",
        "source": "T-90A 车体标准 ERA 砖", "segment": "",
    },
    {
        "id": "k5_lower", "class": "ERA_K_V", "classLabel": "接触-5（Kontakt-5）",
        "variant": "首下侧块", "variantKey": "lower",
        "unit": "ussr_t_90a", "node": "ex_era_hull_08",
        "source": "T-90A 首下侧 ERA 块", "segment": "",
    },
    {
        "id": "k5_turret_wedge", "class": "ERA_K_V", "classLabel": "接触-5（Kontakt-5）",
        "variant": "炮塔楔形块", "variantKey": "turret_wedge",
        "unit": "ussr_t_90a", "node": "ex_era_turret_03",
        "source": "T-90A 炮塔楔形 ERA", "segment": "",
    },
    {
        "id": "k5_turret_small", "class": "ERA_K_V", "classLabel": "接触-5（Kontakt-5）",
        "variant": "炮塔顶小砖", "variantKey": "turret_small",
        "unit": "ussr_t_90a", "node": "ex_era_turret_02",
        "source": "T-90A 炮塔顶部 ERA 砖", "segment": "",
    },
    # ---- 化石（Relikt）· T-80BVM ----
    {
        "id": "rel_standard", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "车体主装甲砖", "variantKey": "brick", "default": True,
        "unit": "ussr_t_80bvm", "node": "ex_era_hull_01",
        "source": "T-80BVM 车体主 ERA 砖", "segment": "",
    },
    {
        "id": "rel_side_bag", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "侧裙软包", "variantKey": "soft_bag",
        "unit": "ussr_t_80bvm", "node": "ex_era_hull_30",
        "source": "T-80BVM 侧裙 ERA 软包", "segment": "relict_era_hull_side_bag",
    },
    {
        "id": "rel_turret_bag", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "炮塔侧软包", "variantKey": "turret_bag",
        "unit": "ussr_t_80bvm", "node": "ex_era_turret_26",
        "source": "T-80BVM 炮塔侧 ERA 软包", "segment": "relict_era_turret_side_box",
    },
    {
        "id": "rel_hull_bag", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "车体前部软包", "variantKey": "hull_bag",
        "unit": "ussr_t_80bvm", "node": "ex_era_hull_20",
        "source": "T-80BVM 车体前部 ERA 软包", "segment": "",
    },
    {
        "id": "rel_turret_wedge", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "炮塔楔形块", "variantKey": "turret_wedge",
        "unit": "ussr_t_80bvm", "node": "ex_era_turret_15",
        "source": "T-80BVM 炮塔楔形 ERA", "segment": "",
    },
    {
        "id": "rel_turret_top", "class": "ERA_Relict", "classLabel": "化石（Relikt）",
        "variant": "炮塔顶部双砖", "variantKey": "turret_top",
        "unit": "ussr_t_80bvm", "node": "ex_era_turret_01",
        "source": "T-80BVM 炮塔顶部 ERA 砖", "segment": "",
    },
]

FALLBACK_COLOR = [0.42, 0.47, 0.32, 1.0]


def read_glb(path: str | Path):
    raw = Path(path).read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"不是有效的 GLB：{path}")
    _magic, _ver, total = struct.unpack_from("<4sII", raw, 0)
    off, js, binc = 12, None, b""
    while off < min(total, len(raw)):
        clen, ctype = struct.unpack_from("<II", raw, off)
        chunk = raw[off + 8: off + 8 + clen]
        off += 8 + clen
        if ctype == 0x4E4F534A:
            js = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            binc = chunk
    if js is None:
        raise ValueError(f"GLB 缺少 JSON 块：{path}")
    return js, binc


def write_glb(path: str | Path, jdoc: dict, binc: bytes):
    jbytes = json.dumps(jdoc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    jbytes += b" " * ((4 - len(jbytes) % 4) % 4)
    binc = bytes(binc) + b"\x00" * ((4 - len(binc) % 4) % 4)
    total = 12 + 8 + len(jbytes) + 8 + len(binc)
    out = bytearray()
    out += struct.pack("<4sII", b"glTF", 2, total)
    out += struct.pack("<II", len(jbytes), 0x4E4F534A)
    out += jbytes
    out += struct.pack("<II", len(binc), 0x004E4942)
    out += binc
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(bytes(out))


def _quat_matrix(q):
    x, y, z, w = q
    n = x * x + y * y + z * z + w * w
    if n < 1e-12:
        return np.eye(3)
    s = 2.0 / n
    return np.array([
        [1 - s * (y * y + z * z), s * (x * y - z * w), s * (x * z + y * w)],
        [s * (x * y + z * w), 1 - s * (x * x + z * z), s * (y * z - x * w)],
        [s * (x * z - y * w), s * (y * z + x * w), 1 - s * (x * x + y * y)],
    ], dtype=float)


def _local_matrix(nd: dict):
    if nd.get("matrix"):
        return np.array(nd["matrix"], dtype=float).reshape((4, 4), order="F")
    m = np.eye(4)
    r = nd.get("rotation") or [0.0, 0.0, 0.0, 1.0]
    s = nd.get("scale") or [1.0, 1.0, 1.0]
    t = nd.get("translation") or [0.0, 0.0, 0.0]
    m[:3, :3] = _quat_matrix(r) @ np.diag([float(v) for v in s])
    m[:3, 3] = [float(v) for v in t]
    return m


def _node_world_matrix(js: dict, node_idx: int):
    nodes = js.get("nodes") or []
    parent = {}
    for i, nd in enumerate(nodes):
        for c in nd.get("children") or []:
            parent[c] = i
    chain, cur, guard = [], node_idx, 0
    while cur is not None and guard < 64:
        chain.append(cur)
        cur = parent.get(cur)
        guard += 1
    m = np.eye(4)
    for idx in reversed(chain):
        m = m @ _local_matrix(nodes[idx])
    return m, chain


def _image_bytes(js: dict, binc: bytes, img: dict, src_dir: Path):
    if "bufferView" in img:
        bv = (js.get("bufferViews") or [])[img["bufferView"]]
        start = bv.get("byteOffset", 0)
        return binc[start:start + bv["byteLength"]]
    uri = img.get("uri") or ""
    if not uri:
        return None
    cands = [src_dir / uri, src_dir / "textures" / Path(uri).name]
    for p in cands:
        if p.is_file():
            return p.read_bytes()
    return None


def _small_jpeg(raw: bytes, max_side: int = 1024) -> bytes | None:
    if Image is None or not raw:
        return None
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im = im.convert("RGB")
            im.thumbnail((max_side, max_side))
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=82, optimize=True)
            return buf.getvalue()
    except Exception:
        return None


def extract_node_glb(src_glb: str | Path, node_name: str, dst_glb: str | Path) -> dict:
    """把 src_glb 中名为 node_name 的节点（含其真实网格/材质贴图）抽成独立 GLB。"""
    src_glb = Path(src_glb)
    js, binc = read_glb(src_glb)
    nodes = js.get("nodes") or []
    meshes = js.get("meshes") or []
    src_acc = js.get("accessors") or []
    src_bvs = js.get("bufferViews") or []
    src_mats = js.get("materials") or []
    src_texs = js.get("textures") or []
    src_imgs = js.get("images") or []

    nidx = None
    for i, nd in enumerate(nodes):
        if nd.get("name") == node_name:
            nidx = i
            break
    if nidx is None:
        raise KeyError(f"源模型中找不到节点 {node_name}")
    node = nodes[nidx]
    mi = node.get("mesh")
    if mi is None or mi < 0 or mi >= len(meshes):
        raise KeyError(f"节点 {node_name} 没有网格")
    world, _chain = _node_world_matrix(js, nidx)

    out_bin = bytearray()
    bv_map, acc_map, mat_map = {}, {}, {}
    new_bvs, new_accs, new_mats = [], [], []
    new_textures, new_images = [], []

    def add_bytes(raw: bytes):
        pad = (4 - len(out_bin) % 4) % 4
        out_bin.extend(b"\x00" * pad)
        off = len(out_bin)
        out_bin.extend(raw)
        new_bvs.append({"buffer": 0, "byteOffset": off, "byteLength": len(raw)})
        return len(new_bvs) - 1

    def map_bv(vi: int):
        if vi in bv_map:
            return bv_map[vi]
        bv = src_bvs[vi]
        start = bv.get("byteOffset", 0)
        raw = binc[start:start + bv["byteLength"]]
        pad = (4 - len(out_bin) % 4) % 4
        out_bin.extend(b"\x00" * pad)
        off = len(out_bin)
        out_bin.extend(raw)
        nb = dict(bv)
        nb["buffer"] = 0
        nb["byteOffset"] = off
        new_bvs.append(nb)
        bv_map[vi] = len(new_bvs) - 1
        return bv_map[vi]

    def map_acc(ai: int):
        if ai in acc_map:
            return acc_map[ai]
        a = dict(src_acc[ai])
        if "bufferView" in a:
            a["bufferView"] = map_bv(a["bufferView"])
        a.pop("sparse", None)
        new_accs.append(a)
        acc_map[ai] = len(new_accs) - 1
        return acc_map[ai]

    def map_material(midx):
        if midx is None:
            return None
        if midx in mat_map:
            return mat_map[midx]
        srcm = src_mats[midx] if midx < len(src_mats) else {}
        pbr = srcm.get("pbrMetallicRoughness") or {}
        mat = {
            "name": srcm.get("name") or "era_brick",
            "doubleSided": True,
            "pbrMetallicRoughness": {
                "baseColorFactor": list(pbr.get("baseColorFactor") or FALLBACK_COLOR),
                "metallicFactor": 0.0,
                "roughnessFactor": 0.85,
            },
        }
        bct = pbr.get("baseColorTexture")
        if bct is not None:
            ti = bct.get("index")
            try:
                tex = src_texs[ti]
                im_idx = tex.get("source")
                img = src_imgs[im_idx]
                raw = _image_bytes(js, binc, img, src_glb.parent)
                small = _small_jpeg(raw)
                if small:
                    bvi = add_bytes(small)
                    new_images.append({"bufferView": bvi, "mimeType": "image/jpeg"})
                    new_textures.append({
                        "source": len(new_images) - 1,
                        "sampler": 0,
                    })
                    mat["pbrMetallicRoughness"]["baseColorTexture"] = {
                        "index": len(new_textures) - 1, "texCoord": 0,
                    }
                    mat["pbrMetallicRoughness"]["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]
            except Exception:
                pass
        if "baseColorTexture" not in mat["pbrMetallicRoughness"]:
            mat["pbrMetallicRoughness"]["baseColorFactor"] = list(FALLBACK_COLOR)
        new_mats.append(mat)
        mat_map[midx] = len(new_mats) - 1
        return mat_map[midx]

    mesh = meshes[mi]
    prims = []
    for pr in mesh.get("primitives") or []:
        attrs = {k: map_acc(v) for k, v in (pr.get("attributes") or {}).items()}
        np_ = {"attributes": attrs, "mode": pr.get("mode", 4)}
        if pr.get("indices") is not None:
            np_["indices"] = map_acc(pr["indices"])
        mid = map_material(pr.get("material"))
        if mid is not None:
            np_["material"] = mid
        prims.append(np_)
    if not prims:
        raise ValueError(f"节点 {node_name} 没有可导出的图元")

    # 不保留原节点的平移/旋转/镜像，只保留网格本身：砖块是刚体，由前端按局部包围盒
    # 把最薄轴对齐 +Y（贴合表面法线），避免原节点朝向把砖块旋歪。
    out_node = {"name": node_name, "mesh": 0}

    out = {
        "asset": {"version": "2.0", "generator": "WT Vehicle Studio ERA extractor"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [out_node],
        "meshes": [{"name": node_name, "primitives": prims}],
        "accessors": new_accs,
        "bufferViews": new_bvs,
        "buffers": [{"byteLength": len(out_bin)}],
    }
    if new_mats:
        out["materials"] = new_mats
    if new_textures:
        out["textures"] = new_textures
        out["images"] = new_images
        out["samplers"] = [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}]
    write_glb(dst_glb, out, bytes(out_bin))
    return {"node": node_name, "primitives": len(prims), "textured": bool(new_textures),
            "bytes": Path(dst_glb).stat().st_size}


def node_size_cm(glb_path: str | Path, node_index: int = 0):
    """返回节点网格经节点矩阵变换后的尺寸（厘米，按 长×宽×厚 从大到小）。"""
    js, _binc = read_glb(glb_path)
    nodes = js.get("nodes") or []
    node = nodes[node_index]
    mesh = (js.get("meshes") or [])[node.get("mesh", 0)]
    acc = js.get("accessors") or []
    m = _local_matrix(node)
    mn = [1e18, 1e18, 1e18]
    mx = [-1e18, -1e18, -1e18]
    for pr in mesh.get("primitives") or []:
        ai = (pr.get("attributes") or {}).get("POSITION")
        if ai is None:
            continue
        a = acc[ai]
        lo, hi = a.get("min"), a.get("max")
        if not lo or not hi:
            continue
        for i in (0, 1):
            for j in (0, 1):
                for k in (0, 1):
                    p = [lo[0] if i == 0 else hi[0], lo[1] if j == 0 else hi[1], lo[2] if k == 0 else hi[2]]
                    w = (m @ np.array([p[0], p[1], p[2], 1.0]))[:3]
                    for q in range(3):
                        mn[q] = min(mn[q], float(w[q]))
                        mx[q] = max(mx[q], float(w[q]))
    dims = sorted([(mx[q] - mn[q]) * 100.0 for q in range(3)], reverse=True)
    return [round(d, 1) for d in dims]
