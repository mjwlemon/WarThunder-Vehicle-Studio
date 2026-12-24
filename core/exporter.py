# -*- coding: utf-8 -*-
"""WT 载具工坊后端：读取离线版目录、导出带材质贴图的 GLB。"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from pathlib import Path

if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    APP_BASE = Path(sys._MEIPASS)
else:
    APP_BASE = Path(__file__).resolve().parents[1]
ROOT = Path(__file__).resolve().parents[1]
VENDOR = APP_BASE / "vendor" / "wtae" / "wt-asset-explorer-testing"
if str(VENDOR) not in sys.path:
    sys.path.insert(0, str(VENDOR))
if hasattr(os, "add_dll_directory") and (VENDOR / "lib").is_dir():
    os.add_dll_directory(str(VENDOR / "lib"))
os.environ["PATH"] = str(VENDOR / "lib") + os.pathsep + os.environ.get("PATH", "")

NATION_PREFIXES = (
    "germ_", "ger_", "ussr_", "us_", "usa_", "jp_", "jap_", "cn_", "fr_", "it_", "uk_",
    "brit_", "sw_", "isr_", "usa_", "ussr_", "hungary_", "romania_", "finland_",
)
COUNTRY_LABEL = {
    "country_usa": "美国", "country_germany": "德国", "country_ussr": "苏联",
    "country_britain": "英国", "country_japan": "日本", "country_china": "中国",
    "country_italy": "意大利", "country_france": "法国", "country_sweden": "瑞典",
    "country_israel": "以色列",
}
GROUP_LABEL = {"army": "陆军", "aviation": "空军", "helicopters": "直升机", "ships": "海军", "boats": "近岸"}


def find_game_dir() -> Path | None:
    """自动探测离线版根目录（含 client/aces.vromfs.bin）。"""
    env = os.environ.get("WT_GAME")
    cands: list[Path] = []
    if env:
        cands.append(Path(env))
    cfg = ROOT / "config.json"
    if APP_BASE != ROOT:
        cfg = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "WTVehicleStudio" / "config.json"
    if cfg.is_file():
        try:
            p = json.loads(cfg.read_text("utf-8")).get("game_dir")
            if p:
                cands.append(Path(p))
        except Exception:
            pass
    for drive in "DEFGHI":
        root = Path(f"{drive}:/")
        if not root.is_dir():
            continue
        try:
            for p in root.iterdir():
                if p.is_dir() and re.search(r"(warthunder|war_thunder|wop)", p.name, re.I):
                    cands.append(p)
        except Exception:
            continue
    # 展开一层嵌套
    expanded: list[Path] = []
    for c in cands:
        expanded.append(c)
        if c.is_dir():
            try:
                expanded += [d for d in c.iterdir() if d.is_dir()]
            except Exception:
                pass
    for c in expanded:
        try:
            if (c / "client" / "aces.vromfs.bin").is_file():
                return c.resolve()
            # 用户选到 client 层
            if (c / "aces.vromfs.bin").is_file() and (c.parent / "data").is_dir():
                return c.parent.resolve()
        except Exception:
            continue
    return None


def _write_glb_json(glb_path: Path, raw: bytes, jdoc: dict):
    """只重写 GLB 的 JSON 块，保留原有 BIN 块和图片数据不变。"""
    import struct
    magic, ver, total = struct.unpack_from("<III", raw, 0)
    jlen, jtype = struct.unpack_from("<II", raw, 12)
    jbytes = json.dumps(jdoc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    jbytes += b" " * ((4 - len(jbytes) % 4) % 4)
    rest = raw[20 + jlen:]
    out = bytearray()
    out += struct.pack("<III", magic, ver, 12 + 8 + len(jbytes) + len(rest))
    out += struct.pack("<II", len(jbytes), jtype)
    out += jbytes
    out += rest
    glb_path.write_bytes(bytes(out))


def _rewrite_glb(glb_path: Path, images: list):
    import struct
    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    jdoc = json.loads(raw[20:20 + jlen].decode("utf-8"))
    jdoc["images"] = images
    _write_glb_json(glb_path, raw, jdoc)


def _quat_rotate(q, v):
    """按 glTF 四元数 [x,y,z,w] 旋转向量（不依赖 numpy）。"""
    x, y, z, w = q
    vx, vy, vz = v
    tx = 2.0 * (y * vz - z * vy)
    ty = 2.0 * (z * vx - x * vz)
    tz = 2.0 * (x * vy - y * vx)
    return (vx + w * tx + (y * tz - z * ty),
            vy + w * ty + (z * tx - x * tz),
            vz + w * tz + (x * ty - y * tx))


def _node_transform_bounds(bounds, node):
    t = node.get("translation") or [0.0, 0.0, 0.0]
    r = node.get("rotation") or [0.0, 0.0, 0.0, 1.0]
    s = node.get("scale") or [1.0, 1.0, 1.0]
    mn, mx = bounds[0:3], bounds[3:6]
    pts = []
    for i in (0, 1):
        for j in (0, 1):
            for k in (0, 1):
                p = (mn[0] if i == 0 else mx[0],
                     mn[1] if j == 0 else mx[1],
                     mn[2] if k == 0 else mx[2])
                p = (p[0] * s[0], p[1] * s[1], p[2] * s[2])
                q = _quat_rotate(r, p)
                pts.append((q[0] + t[0], q[1] + t[1], q[2] + t[2]))
    return ([min(p[i] for p in pts) for i in range(3)] +
            [max(p[i] for p in pts) for i in range(3)])


def fix_track_mesh_orientation(glb_path: Path, status=print) -> int:
    """修正部分载具（如 T-80U-E1）履带网格未套用 track_l / track_r 节点姿态的问题。

    多数载具的 track_l/track_r 顶点已经在车体根空间里；但有些载具的顶点仍是履带节点局部空间
    （长轴 X、宽/高轴与车体坐标互换）。表现为履带整条旋转 90° 后掉在车底下方。
    这里通过包围盒判断：若顶点 Z 向跨度大于 Y 向跨度，而套用同名 track_l/track_r 节点的
    TRS 后恢复「高度 Y > 宽度 Z」，就把 *_mesh 节点挂到对应 track 节点下，让节点姿态生效。
    """
    import struct
    raw = glb_path.read_bytes()
    if len(raw) < 20:
        return 0
    jlen = struct.unpack_from("<I", raw, 12)[0]
    jdoc = json.loads(raw[20:20 + jlen].decode("utf-8"))
    nodes = jdoc.get("nodes") or []
    meshes = jdoc.get("meshes") or []
    accessors = jdoc.get("accessors") or []
    by_name = {}
    for i, n in enumerate(nodes):
        nm = n.get("name")
        if nm and nm not in by_name:
            by_name[nm] = i
    parent = {}
    for i, n in enumerate(nodes):
        for c in n.get("children") or []:
            parent[c] = i
    scenes = jdoc.get("scenes") or []

    def mesh_bounds(mesh_idx):
        if mesh_idx is None or mesh_idx < 0 or mesh_idx >= len(meshes):
            return None
        mn = [float("inf")] * 3
        mx = [float("-inf")] * 3
        found = False
        for pr in meshes[mesh_idx].get("primitives") or []:
            ai = (pr.get("attributes") or {}).get("POSITION")
            if ai is None or ai >= len(accessors):
                continue
            acc = accessors[ai]
            if "min" not in acc or "max" not in acc:
                continue
            for k in range(3):
                mn[k] = min(mn[k], float(acc["min"][k]))
                mx[k] = max(mx[k], float(acc["max"][k]))
            found = True
        return mn + mx if found else None

    fixed = []
    for side in ("l", "r"):
        bi = by_name.get(f"track_{side}")
        mi = by_name.get(f"track_{side}_mesh")
        if bi is None or mi is None:
            continue
        mesh_node = nodes[mi]
        if mesh_node.get("mesh") is None:
            continue
        # 已经挂在 track 节点下（或其它祖先）则无需重复处理
        p = parent.get(mi)
        already = False
        guard = 0
        while p is not None and guard < 64:
            if p == bi:
                already = True
                break
            p = parent.get(p)
            guard += 1
        if already:
            continue
        if any(k in mesh_node for k in ("matrix", "translation", "rotation", "scale")):
            continue
        bounds = mesh_bounds(mesh_node["mesh"])
        if not bounds:
            continue
        yspan = bounds[4] - bounds[1]
        zspan = bounds[5] - bounds[2]
        if yspan <= 0 or zspan <= yspan * 1.05:
            continue  # 已是车体根空间（高度 > 宽度）
        bone_node = nodes[bi]
        after = _node_transform_bounds(bounds, bone_node)
        yspan2 = after[4] - after[1]
        zspan2 = after[5] - after[2]
        if yspan2 <= 0 or zspan2 > yspan2 * 1.05:
            continue
        # 从原父节点 / 场景根移除，挂到 track_l / track_r 节点下
        old_parent = parent.get(mi)
        if old_parent is not None and old_parent < len(nodes):
            ch = nodes[old_parent].get("children") or []
            nodes[old_parent]["children"] = [c for c in ch if c != mi]
        for sc in scenes:
            if mi in (sc.get("nodes") or []):
                sc["nodes"] = [c for c in sc["nodes"] if c != mi]
        ch = bone_node.get("children") or []
        if mi not in ch:
            ch.append(mi)
        bone_node["children"] = ch
        fixed.append(mesh_node.get("name") or f"track_{side}_mesh")

    if fixed:
        _write_glb_json(glb_path, raw, jdoc)
        try:
            status("履带姿态修正：" + "、".join(fixed) + " 已套用 track 节点旋转")
        except Exception:
            pass
    return len(fixed)


def postprocess_glb(glb_path: Path, status=print) -> int:
    """把 GLB 里浏览器不认识的 .dds 贴图转成 .png，并改写引用。返回转换张数。"""
    import struct
    from PIL import Image

    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    jdoc = json.loads(raw[20:20 + jlen].decode("utf-8"))
    images = jdoc.get("images") or []
    converted = 0
    for img in images:
        uri = img.get("uri") or ""
        if not uri.lower().endswith(".dds"):
            continue
        src = glb_path.parent / uri
        if not src.is_file():
            continue
        dst = src.with_suffix(".png")
        if not dst.is_file() or dst.stat().st_mtime < src.stat().st_mtime:
            with Image.open(src) as im:
                if max(im.size) > 2048:
                    im.thumbnail((2048, 2048))
                if im.mode in ("RGBA", "LA") and im.getextrema()[-1][0] < 255:
                    im.save(dst, "PNG", optimize=True)
                else:
                    im.convert("RGB").save(dst, "PNG", optimize=True)
        img["uri"] = uri[:-4] + ".png"
        converted += 1
    if converted:
        _rewrite_glb(glb_path, images)
        status(f"贴图已转为网页可读 PNG：{converted} 张")
    try:
        fix_track_mesh_orientation(glb_path, status)
    except Exception as e:
        try:
            status(f"履带姿态修正跳过：{type(e).__name__}: {e}")
        except Exception:
            pass
    return converted


class Studio:
    def __init__(self, game_dir: Path, cache_dir: Path, out_dir: Path):
        self.game_dir = Path(game_dir)
        self.cache_dir = Path(cache_dir)
        self.out_dir = Path(out_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self._lib = None
        self._catalog = None
        self._editor = None
        self._lock = threading.RLock()
        self._status: list[str] = []
        from .version_compat import detect_game_compat
        self.compat = detect_game_compat(self.game_dir)

    def version_info(self) -> dict:
        return dict(self.compat or {})

    @property
    def editor(self):
        if self._editor is None:
            from .editor import Editor
            self._editor = Editor(self.game_dir, self.cache_dir, self)
        return self._editor

    # ---------- 日志 ----------
    def status(self, msg: str):
        line = time.strftime("%H:%M:%S ") + str(msg)
        self._status.append(line)
        if len(self._status) > 200:
            self._status = self._status[-200:]
        try:
            print(line, flush=True)
        except Exception:
            pass

    def logs(self) -> list[str]:
        return self._status[-40:]

    # ---------- 资产库 ----------
    @property
    def lib(self):
        if self._lib is None:
            from wtx.assets import AssetLibrary
            self._lib = AssetLibrary(self.game_dir / "client", self.cache_dir)
            self.status("正在建立模型资产索引（首次约 1 分钟，之后走缓存）…")
            self._lib.build_index(self.status)
        return self._lib

    # ---------- 载具目录 ----------
    def vehicles(self) -> list[dict]:
        if self._catalog is None:
            p = self.game_dir / "data" / "unit-catalog.json"
            raw = json.loads(p.read_text("utf-8"))
            self._catalog = self.editor.vehicle_list(raw.get("units", {}))
        return self._catalog

    # ---------- 模型定位 ----------
    def _candidate_names(self, unit: str) -> list[str]:
        u = unit.lower().strip()
        c = [u]
        for p in NATION_PREFIXES:
            if u.startswith(p):
                c.append(u[len(p):])
                break
        return c

    def resolve_model(self, unit: str):
        lib = self.lib
        for cand in self._candidate_names(unit):
            refs = [r for r in lib._models_named(cand, "候选") if r.name.lower() == cand]
            if refs:
                refs.sort(key=lambda r: (0 if "content.hq" in r.grp.lower() else 1, len(r.name)))
                return refs[0]
        # 退一步：名字包含候选名、且不带 _dmg/_xray/_collision 等后缀
        bad = ("_dmg", "_xray", "_collision", "_char", "_skeleton", "_anim", "_fastphys", "_dm_", "_cockpit")
        for cand in self._candidate_names(unit):
            if len(cand) < 4:
                continue
            hits = []
            for lname, lst in lib.name_index.items():
                if cand in lname and not any(b in lname for b in bad):
                    for n, g, cid in lst:
                        if cid in (0xB4B7D9C4, 0x4A6B0F1C):  # DynModel / RendInst
                            hits.append((len(lname), n, g, cid))
            if hits:
                hits.sort()
                _, n, g, cid = hits[0]
                from wtx.assets import AssetRef
                return AssetRef(n, g, cid, "模糊匹配")
        return None

    # ---------- 模块化组件模型（游戏 _dmg / _xray） ----------
    def base_model_name(self, unit: str) -> str | None:
        """载具 BLK 的 model 字段（如 t_80ue1_sm_maria）或回退到主模型名。"""
        try:
            txt = self.editor.unit_text(unit)
            m = re.search(r'"model"\s*(?::\w+)?\s*=\s*"([^"]+)"', txt)
            if m:
                name = m.group(1).split("/")[-1].rsplit(".", 1)[0]
                if name:
                    return name
        except Exception:
            pass
        ref = self.resolve_model(unit)
        return ref.name if ref else None

    def export_module_model(self, unit: str, kind: str = "xray", force: bool = False) -> dict:
        """导出载具的游戏损坏 / X 光模块模型（<model>_dmg / <model>_xray）为无贴图 GLB，供组件视图分色显示。"""
        kind = "dmg" if str(kind).lower().startswith("d") else "xray"
        with self._lock:
            t0 = time.time()
            base = self.base_model_name(unit)
            if not base:
                return {"ok": False, "error": f"无法定位 {unit} 的模型名"}
            model_name = f"{base}_{kind}"
            safe = re.sub(r"[^a-zA-Z0-9_\-]", "_", unit)
            out_dir = self.out_dir / safe / "modules" / kind
            glb = out_dir / f"{model_name}.glb"
            url = f"/exports/{safe}/modules/{kind}/{model_name}.glb"
            if not force and glb.is_file() and glb.stat().st_size > 1000:
                return {"ok": True, "unit": unit, "kind": kind, "url": url, "model": model_name,
                        "bytes": glb.stat().st_size, "cached": True}
            lib = self.lib
            refs = lib._models_named(model_name, "模块模型")
            if not refs:
                return {"ok": False, "error": f"游戏资产里没有 {model_name}（该载具没有 {kind} 模块模型）"}
            refs.sort(key=lambda r: (0 if "content.hq" in r.grp.lower() else 1, len(r.grp)))
            ref = refs[0]
            self.status(f"正在导出模块模型 {model_name} …")
            out_dir.mkdir(parents=True, exist_ok=True)
            try:
                import contextlib, io
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                    produced = Path(lib.export_gltf(ref, out_dir, lambda s: None, textures=False, animations=False))
            except Exception as e:
                import traceback
                traceback.print_exc()
                return {"ok": False, "error": f"模块模型导出失败：{type(e).__name__}: {e}"}
            if produced.resolve() != glb.resolve():
                if glb.exists():
                    glb.unlink()
                os.replace(produced, glb)
            return {"ok": True, "unit": unit, "kind": kind, "url": url, "model": model_name,
                    "bytes": glb.stat().st_size, "cached": False, "seconds": round(time.time() - t0, 1)}

    # ---------- 真实 ERA 模块模板（游戏载具 ex_era_* 节点） ----------
    def _era_source_glb(self, unit: str, force: bool = False) -> Path:
        """带贴图的 ERA 供体载具 GLB：优先复用该载具已导出的主模型，否则现场导出到 era_real/_src。"""
        safe = re.sub(r"[^a-zA-Z0-9_\-]", "_", unit)
        existing = self.out_dir / safe / f"{safe}.glb"
        if not force and existing.is_file() and existing.stat().st_size > 1000:
            return existing
        model = self.base_model_name(unit) or unit
        src_dir = self.out_dir / "era_real" / "_src" / model
        src_dir.mkdir(parents=True, exist_ok=True)
        glb = src_dir / f"{model}.glb"
        if not force and glb.is_file() and glb.stat().st_size > 1000:
            return glb
        ref = self.resolve_model(unit)
        if ref is None:
            ref = self.resolve_model(model)
        if ref is None:
            raise RuntimeError(f"离线版资产库中找不到 ERA 供体模型 {unit}")
        self.status(f"正在导出 ERA 供体模型 {model}（带贴图）…")
        produced = Path(self.lib.export_gltf(ref, src_dir, self.status, textures=True, animations=False))
        if produced.resolve() != glb.resolve():
            if glb.exists():
                glb.unlink()
            os.replace(produced, glb)
        postprocess_glb(glb, self.status)
        return glb

    def export_era_templates(self, unit: str | None = None, force: bool = False) -> dict:
        """从游戏实装 ERA 的载具模型里抽取多种真实 ERA 模块（主砖/软包/楔形等），并附带本车真实防护数据。"""
        from .era_real import ERA_REAL_SPECS, extract_node_glb, node_size_cm
        with self._lock:
            t0 = time.time()
            out_dir = self.out_dir / "era_real"
            out_dir.mkdir(parents=True, exist_ok=True)
            templates = []
            for spec in ERA_REAL_SPECS:
                tid = spec["id"]
                cls = spec["class"]
                filename = f"era_{tid}.glb"
                glb = out_dir / filename
                url = f"/exports/era_real/{filename}"
                try:
                    if force or not glb.is_file() or glb.stat().st_size < 1500:
                        self.status(f"正在从游戏载具提取真实 ERA 模块：{spec['source']} …")
                        src = self._era_source_glb(spec["unit"], force)
                        extract_node_glb(src, spec["node"], glb)
                    size_cm = node_size_cm(glb)
                    templates.append({
                        "id": tid, "class": cls, "classLabel": spec["classLabel"],
                        "variant": spec["variant"], "variantKey": spec.get("variantKey", ""),
                        "default": bool(spec.get("default")),
                        "label": f"{spec['classLabel']} · {spec['variant']}",
                        "source": spec["source"], "sourceUnit": spec["unit"], "node": spec["node"],
                        "segment": spec.get("segment", ""),
                        "url": url, "bytes": glb.stat().st_size, "sizeCm": size_cm,
                        "cached": glb.stat().st_mtime < t0 - 0.1,
                    })
                except Exception as e:
                    import traceback
                    traceback.print_exc()
                    templates.append({
                        "id": tid, "class": cls, "classLabel": spec["classLabel"],
                        "variant": spec["variant"], "label": f"{spec['classLabel']} · {spec['variant']}",
                        "source": spec["source"], "sourceUnit": spec["unit"], "node": spec["node"],
                        "segment": spec.get("segment", ""),
                        "error": f"{type(e).__name__}: {e}",
                    })
            profiles, prof_err = {}, None
            if unit:
                try:
                    profiles = self.editor.era_protection(unit)
                except Exception as e:
                    prof_err = f"{type(e).__name__}: {e}"
            return {"ok": True, "unit": unit, "templates": templates, "unitProfiles": profiles,
                    "unitProfilesError": prof_err, "seconds": round(time.time() - t0, 1)}

    # ---------- 导出 ----------
    def export(self, unit: str, force: bool = False) -> dict:
        with self._lock:
            t0 = time.time()
            safe = re.sub(r"[^a-zA-Z0-9_\-]", "_", unit)
            out_dir = self.out_dir / safe
            glb = out_dir / f"{safe}.glb"
            if not force and glb.is_file() and glb.stat().st_size > 1000:
                postprocess_glb(glb, self.status)
                return {"ok": True, "unit": unit, "url": f"/exports/{safe}/{safe}.glb",
                        "bytes": glb.stat().st_size, "cached": True, "seconds": 0}

            ref = self.resolve_model(unit)
            if ref is None:
                # 共用基型：从单位 BLK 的 model 字段取真实模型名再解析
                try:
                    txt = self.editor.unit_text(unit)
                    m = re.search(r'"model"\s*(?::\w+)?\s*=\s*"([^"]+)"', txt)
                    if m:
                        mname = m.group(1).split("/")[-1].rsplit(".", 1)[0]
                        ref = self.resolve_model(mname) or self.resolve_model("_" + mname)
                except Exception:
                    ref = None
            if ref is None:
                return {"ok": False, "error": f"在离线版资产中没找到 {unit} 的模型（可能该载具共用基型模型）"}
            self.status(f"开始导出 {unit} ← {ref.name} ({ref.grp_file})")
            try:
                produced = self.lib.export_gltf(ref, out_dir, self.status, textures=True, animations=False)
            except Exception as e:
                import traceback
                traceback.print_exc()
                return {"ok": False, "error": f"导出失败：{type(e).__name__}: {e}"}
            produced = Path(produced)
            if produced.resolve() != glb.resolve():
                os.replace(produced, glb)
            postprocess_glb(glb, self.status)
            return {"ok": True, "unit": unit, "url": f"/exports/{safe}/{safe}.glb",
                    "bytes": glb.stat().st_size, "cached": False,
                    "seconds": round(time.time() - t0, 1), "model": ref.name, "grp": ref.grp}