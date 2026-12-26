# -*- coding: utf-8 -*-
"""把工坊 ERA 贴片烘焙进游戏原生载具模型（视觉几何 + 碰撞盒）。

游戏 Mod 包只能覆盖 gamedata 下的 BLK，不能携带新的 DAG 模型资源；
因此新增 ERA 砖必须在“模型包”层面落地：
  * 把砖块网格追加进模型原生 ERA 节点的网格缓冲（随车体/炮塔骨骼一起运动）；
  * 扩大对应原生 ERA 碰撞盒，让新增砖块区域也走 ERA 伤害部件；
  * 同步更新对应资源包 grp_hdr.vromfs.bin 里的 grpcache 前缀。

所有写入都从首次备份的原始包开始，重复导出不会叠加。
"""
from __future__ import annotations

import hashlib
import json
import math
import shutil
import struct
import sys
import tempfile
from pathlib import Path

import numpy as np
import zstandard

APP_ROOT = Path(__file__).resolve().parent.parent

# dynModel 常量（与游戏格式一致）
FLOAT2, FLOAT3, FLOAT4 = 1, 2, 3
E3DCOLOR, SHORT2, SHORT4N = 4, 6, 10
CHANNEL_BYTES = {FLOAT2: 8, FLOAT3: 12, FLOAT4: 16, E3DCOLOR: 4,
                 SHORT2: 4, SHORT4N: 8}
FLAG_INDEX_16 = 0x20
FLAG_INDEX_32 = 0x40
FLAG_INDEX_PACKED = 0x200
USE_POSITION, USE_NORMAL, USE_TEXCOORD = 0, 1, 3
TEXCOORD_UNIT = 1.0 / 4096.0
ZLIB_TAG = 0xC0000000


def _align(x: int, a: int) -> int:
    return (x + a - 1) // a * a


# ---------------------------------------------------------------------------
# GRP2 读写
# ---------------------------------------------------------------------------
def _read_grp(path: Path):
    buf = Path(path).read_bytes()
    if buf[:4] != b"GRP2":
        raise ValueError("不是 GRP2 模型包")
    data_start = struct.unpack_from("<I", buf, 0x04)[0] + 8
    name_map_off, n = struct.unpack_from("<2I", buf, 0x10)
    entries_off, entry_num = struct.unpack_from("<2I", buf, 0x20)
    res_data_off, res_data_num = struct.unpack_from("<2I", buf, 0x30)
    if entry_num != n:
        raise ValueError("GRP2 entry 数量异常")
    header_end = struct.unpack_from("<I", buf, 0x08)[0] + 16
    hdr_fields = (struct.unpack_from("<I", buf, 0x04)[0], struct.unpack_from("<I", buf, 0x08)[0])
    names_blob = buf
    name_ofs = struct.unpack_from("<%dI" % n, buf, name_map_off)
    entries = []
    for i in range(n):
        no = name_ofs[i]
        end = buf.find(b"\0", no, name_map_off)
        if end < 0:
            end = len(names_blob)
        name = buf[no:end].decode("latin-1")
        off_i = entries_off + i * 12
        class_id, data_off, real_res_id, _resv = struct.unpack_from("<IIHH", buf, off_i)
        entries.append({"name": name, "classId": class_id, "dataOffset": data_off,
                        "realResId": real_res_id})
    order = sorted(range(n), key=lambda i: entries[i]["dataOffset"])
    for pos, idx in enumerate(order):
        start = entries[idx]["dataOffset"]
        end = entries[order[pos + 1]]["dataOffset"] if pos + 1 < n else len(buf)
        entries[idx]["data"] = buf[start:end]
    res_end = res_data_off + res_data_num * 24
    data_start = min(e["dataOffset"] for e in entries)
    tail = buf[res_end:data_start]
    res_data = buf[res_data_off:res_end]
    return entries, res_data, res_data_num, tail, hdr_fields


def _write_grp3_custom(path: Path, entries, res_data: bytes, res_data_num: int,
                       old_model: str, new_model: str):
    """把 GRP2 的资源表重打包成 pkg_local 可用的 GRP3 独立模型包（不修改游戏原包）。"""
    renamed = []
    for e in entries:
        ne = dict(e)
        nm = str(ne["name"])
        if old_model and new_model and old_model != new_model:
            if nm == old_model:
                nm = new_model
            elif nm.startswith(old_model + "_"):
                nm = new_model + nm[len(old_model):]
        ne["name"] = nm
        renamed.append(ne)
    n = len(renamed)
    names_off = 0x40
    names_blob = b""
    name_ofs = []
    for e in renamed:
        name_ofs.append(names_off + len(names_blob))
        names_blob += e["name"].encode("latin-1") + b"\0"
    name_map_off = _align(names_off + len(names_blob), 16)
    name_map = b"".join(struct.pack("<I", o) for o in name_ofs)
    entries_off = _align(name_map_off + len(name_map), 16)
    res_data_off = _align(entries_off + n * 12, 16)
    rd_out = bytearray()
    if res_data and len(res_data) >= res_data_num * 24:
        # GRP3 资源表每项 16 字节：(classId, entryIndex, subCount, subOffset, 0)
        # GRP2 原表为 24 字节：(classId, entryIndex, realResId, subOffset, subCount, pad)
        # 注意 GRP3 的 subOffset 要指向新表末尾的 16 字节尾段，不能沿用旧偏移。
        rd_specs = []
        for i in range(res_data_num):
            cid, rid, _rrid, off2, pcnt, _pof = struct.unpack_from("<IHHIIQ", res_data, i * 24)
            rd_specs.append((cid, rid, pcnt, off2))
        new_tail_off = res_data_off + res_data_num * 16
        for cid, rid, pcnt, off2 in rd_specs:
            rd_out += struct.pack("<IHHII", cid, rid, pcnt,
                                  new_tail_off if pcnt else off2, 0)
    else:
        for i, e in enumerate(renamed):
            rrid = int(e.get("realResId", i)) & 0xFFFF
            rd_out += struct.pack("<IHHII", int(e["classId"]), rrid, 0, 0, 0)
    res_end = res_data_off + len(rd_out)
    tail = struct.pack("<II", 0x00010000, 0xFFFFFFFF) + b"\0" * 8
    data_start = _align(res_end + len(tail), 16)

    data_blob = bytearray()
    entry_tbl = b""
    for ei, e in enumerate(renamed):
        off = data_start + len(data_blob)
        entry_tbl += struct.pack("<IIHH", int(e["classId"]), off,
                                 int(e.get("realResId", 0)) & 0xFFFF, 0)
        raw = bytes(e["data"])
        data_blob += raw
        if ei + 1 < len(renamed):
            pad = (-len(raw)) % 16
            if pad:
                data_blob += b"\0" * pad
    total = data_start + len(data_blob)
    head = bytearray(data_start)
    head[0:4] = b"GRP3"
    struct.pack_into("<I", head, 0x04, data_start - 32)
    struct.pack_into("<I", head, 0x08, data_start - 24)
    struct.pack_into("<I", head, 0x0C, total - 0x10)
    struct.pack_into("<2I", head, 0x10, name_map_off, n)
    struct.pack_into("<2I", head, 0x20, entries_off, n)
    struct.pack_into("<2I", head, 0x30, res_data_off, len(rd_out) // 16)
    head[names_off:names_off + len(names_blob)] = names_blob
    head[name_map_off:name_map_off + len(name_map)] = name_map
    head[entries_off:entries_off + n * 12] = entry_tbl
    head[res_data_off:res_data_off + len(rd_out)] = rd_out
    head[res_end:res_end + len(tail)] = tail
    Path(path).write_bytes(bytes(head) + bytes(data_blob))
    return total


def _decompress_resource(raw: bytes):
    """返回 (class_word, payload_bytes)。"""
    if len(raw) < 8:
        raise ValueError("资源太短")
    w0, w1 = struct.unpack_from("<2I", raw, 0)
    if (w0 >> 16) == 0xACE5:
        frame = raw[8:8 + (w1 & 0x3FFFFFFF)]
        return w0, zstandard.ZstdDecompressor().decompress(frame)
    if raw[:4] == b"\x28\xb5\x2f\xfd":
        return None, zstandard.ZstdDecompressor().decompress(raw)
    return None, raw


def _compress_resource(class_word, data: bytes):
    if class_word is None:
        return data
    frame = zstandard.ZstdCompressor(level=19).compress(data)
    return struct.pack("<II", class_word, 0x40000000 | len(frame)) + frame


# ---------------------------------------------------------------------------
# dynModel 解析与“往已有节点追加几何”
# ---------------------------------------------------------------------------
def _parse_channels(header: bytes, decl_at: int, decl_count: int):
    channels = []
    off = 0
    for k in range(decl_count):
        ty, usage, ix = struct.unpack_from("<IIH", header, decl_at + k * 12)
        ty >>= 16
        cb = CHANNEL_BYTES.get(ty)
        if cb is None:
            raise ValueError(f"未知顶点通道类型 {ty}")
        channels.append({"ty": ty, "usage": usage & 0x3F, "index": ix, "offset": off})
        off += cb
    return channels, off


def _parse_vdata(data: bytes):
    if len(data) < 0x18:
        raise ValueError("dynModel 资源太短")
    lods_size, tex_cnt, mat_cnt, vdata_num, vertex_word = struct.unpack_from("<5I", data, 0)
    pos = 0x14
    raw_after = None
    if (vertex_word & 0xE0000000) == ZLIB_TAG:
        head_len = vertex_word & 0x3FFFFFFF
        blk_len = struct.unpack_from("<I", data, pos)[0] & 0x3FFFFFFF
        block = data[pos + 4:pos + 4 + blk_len]
        if block[:4] == b"\x28\xb5\x2f\xfd":
            blob = zstandard.ZstdDecompressor().decompress(block)
        else:
            raise ValueError("顶点块使用了不支持的压缩格式")
        after = data[pos + 4 + blk_len:]
    elif vertex_word & 0xC0000000:
        raise ValueError("顶点块使用 zlib/lzma 压缩，暂不支持")
    else:
        head_len = vertex_word
        table_at, count = struct.unpack_from("<2I", data, pos + 16)
        payload = 0
        for i in range(count):
            vc, w1, w2, flags = struct.unpack_from("<4I", data, pos + table_at + i * 32)
            payload += vc * (w1 & 0xFF) + _index_bytes(w1, w2, flags)
        blob = data[pos:pos + head_len + payload]
        after = data[pos + head_len + payload:]

    header = blob[:head_len]
    payload = blob[head_len:]
    table_at, bcount = struct.unpack_from("<2I", header, 16)
    buffers = []
    p = 0
    for i in range(bcount):
        base = table_at + i * 32
        vc, w1, w2, flags, decl_at, decl_cnt = struct.unpack_from("<6I", header, base)
        stride = w1 & 0xFF
        wide = bool(flags & FLAG_INDEX_32) or (vc > 65536 and not (flags & FLAG_INDEX_16))
        ib = _index_bytes(w1, w2, flags)
        channels, conv_stride = _parse_channels(header, decl_at, decl_cnt)
        if conv_stride != stride:
            raise ValueError(f"buffer {i} 通道宽度 {conv_stride} != stride {stride}")
        vbytes = payload[p:p + vc * stride]
        p += vc * stride
        ibytes = payload[p:p + ib]
        p += ib
        buffers.append({"index": i, "vertex_count": vc, "stride": stride,
                        "w1": w1, "w2": w2, "flags": flags, "wide": wide,
                        "channels": channels, "vertices": vbytes,
                        "indices_raw": ibytes,
                        "index_bytes": ib,
                        "index_count": ib // (4 if wide else 2)})
    if p != len(payload):
        raise ValueError(f"顶点缓冲还有 {len(payload) - p} 字节未解析")

    # lodsDump / names / scenes（after 内偏移 0 开始）
    lods_dump = after[:lods_size]
    ap = lods_size
    names_size = struct.unpack_from("<I", after, ap)[0]
    ap += 4
    ndump = after[ap:ap + names_size]
    ap += names_size
    names_at, count = struct.unpack_from("<2I", ndump, 0)
    ids_at, id_count = struct.unpack_from("<2I", ndump, 16)
    names = [""] * count
    for i in range(count):
        ptr = struct.unpack_from("<Q", ndump, names_at + i * 8)[0]
        nid = struct.unpack_from("<H", ndump, ids_at + i * 2)[0]
        end = ndump.find(b"\0", ptr)
        if end < 0:
            end = len(ndump)
        names[nid] = ndump[ptr:end].decode("latin-1")

    pos_offset = list(struct.unpack_from("<3f", lods_dump, 0x28))
    pos_scale = list(struct.unpack_from("<3f", lods_dump, 0x38))
    table_at2, lod_count = struct.unpack_from("<2I", lods_dump, 0)
    lods = []
    for li in range(lod_count):
        scene_size, lrange = struct.unpack_from("<If", lods_dump, table_at2 + li * 16)
        scene_start = ap
        scene = after[ap:ap + scene_size]
        ap += scene_size
        rig_at, rig_cnt, skin_cnt = struct.unpack_from("<3I", scene, 0)
        mesh_pos = ap
        rigids = []
        for ri in range(rig_cnt):
            base = rig_at + ri * 32
            mesh_size = struct.unpack_from("<Q", scene, base)[0]
            node_id = struct.unpack_from("<I", scene, base + 24)[0]
            mesh_start = mesh_pos
            mesh_pos += mesh_size
            mesh = after[mesh_start:mesh_pos]
            elems = []
            if len(mesh) >= 0x24:
                main_at, main_cnt, sec_at, sec_cnt, mflag = struct.unpack_from("<5I", mesh, 0)
                tables = [(main_at, main_cnt)]
                if not (mflag & 0x80000000):
                    tables.append((sec_at, sec_cnt))
                for t_at, t_cnt in tables:
                    if t_cnt > 65536 or t_at + t_cnt * 48 > len(mesh):
                        continue
                    for k in range(t_cnt):
                        eb = t_at + k * 48
                        material = struct.unpack_from("<Q", mesh, eb + 8)[0]
                        vdata = struct.unpack_from("<Q", mesh, eb + 16)[0]
                        first, tris, base_v = struct.unpack_from("<3I", mesh, eb + 36)
                        elems.append({"material": material, "vdata": vdata,
                                      "first_index": first, "triangles": tris,
                                      "base_vertex": base_v,
                                      "elem_abs": mesh_start + eb})
            node = names[node_id] if node_id < len(names) else f"node{node_id}"
            rigids.append({"node": node, "node_id": node_id, "elems": elems})
        ap = mesh_pos
        lods.append({"range": lrange, "rigids": rigids})
    return {"data": data, "vertex_word": vertex_word, "head_len": head_len,
            "header": header, "buffers": buffers, "after": after,
            "lods_size": lods_size, "names_size": names_size,
            "lods_dump": lods_dump, "names_dump": ndump,
            "pos_offset": pos_offset, "pos_scale": pos_scale,
            "lods": lods, "after_used": ap, "after_len": len(after)}


def _index_bytes(w1, w2, flags):
    if flags & FLAG_INDEX_PACKED:
        return (w1 >> 8) | ((w2 >> 28) << 24)
    return w2 & 0x0FFFFFFF


def _raw_indices(buf, wide=None):
    wide = buf["wide"] if wide is None else wide
    raw = buf["indices_raw"]
    if wide:
        return list(struct.unpack_from("<%dI" % (len(raw) // 4), raw, 0)) if raw else []
    return list(struct.unpack_from("<%dH" % (len(raw) // 2), raw, 0)) if raw else []


def _decode_vertex_at(buf, vidx):
    """按 buffer 的通道布局解出一个顶点（pos/normal/uv/uv1）。"""
    b = buf["vertices"]
    o = vidx * buf["stride"]
    out = {"pos": (0.0, 0.0, 0.0), "normal": (0.0, 0.0, 1.0),
           "uv": (0.0, 0.0), "uv1": (0.0, 0.0)}
    for ch in buf["channels"]:
        p = o + ch["offset"]
        ty, use, ix = ch["ty"], ch["usage"], ch["index"]
        if use == USE_POSITION:
            if ty == SHORT4N:
                x, y, z = struct.unpack_from("<3h", b, p)
                out["pos"] = (x / 32767.0, y / 32767.0, z / 32767.0)
            elif ty in (FLOAT3, FLOAT4):
                out["pos"] = struct.unpack_from("<3f", b, p)
        elif use == USE_NORMAL and ty == E3DCOLOR:
            bb, gg, rr, _ = struct.unpack_from("<4B", b, p)
            out["normal"] = (rr / 127.5 - 1.0, gg / 127.5 - 1.0, bb / 127.5 - 1.0)
        elif use == USE_TEXCOORD and ix in (0, 1):
            if ty == SHORT2:
                u, v = struct.unpack_from("<2h", b, p)
                val = (u * TEXCOORD_UNIT, v * TEXCOORD_UNIT)
            elif ty == FLOAT2:
                val = struct.unpack_from("<2f", b, p)
            else:
                continue
            out["uv1" if ix == 1 else "uv"] = val
    return out


def _encode_vertex(buf, pos_world, normal_local, uv0, uv1, pos_offset, pos_scale):
    """pos_world 需要已乘 pos_scale / 加 pos_offset 的逆变换（这里传原始模型坐标）。"""
    b = bytearray(buf["stride"])
    p = np.asarray(pos_world, dtype=np.float64)
    n = np.asarray(normal_local, dtype=np.float64)
    ln = np.linalg.norm(n)
    if ln > 1e-8:
        n = n / ln
    pos_enc = [(p[i] - pos_offset[i]) / (pos_scale[i] or 1.0) for i in range(3)]
    for ch in buf["channels"]:
        o = ch["offset"]
        ty, use, ix = ch["ty"], ch["usage"], ch["index"]
        if use == USE_POSITION:
            if ty == SHORT4N:
                vals = [max(-32768, min(32767, int(round(v * 32767.0)))) for v in pos_enc]
                struct.pack_into("<4h", b, o, vals[0], vals[1], vals[2], 0)
            elif ty in (FLOAT3, FLOAT4):
                fmt = "<3f" if ty == FLOAT3 else "<4f"
                struct.pack_into(fmt, b, o, float(p[0]), float(p[1]), float(p[2]), *([0.0] if ty == FLOAT4 else []))
        elif use == USE_NORMAL and ty == E3DCOLOR:
            rr = max(0, min(255, int(round((n[0] + 1.0) * 127.5))))
            gg = max(0, min(255, int(round((n[1] + 1.0) * 127.5))))
            bb = max(0, min(255, int(round((n[2] + 1.0) * 127.5))))
            struct.pack_into("<4B", b, o, bb, gg, rr, 255)
        elif use == USE_TEXCOORD and ix in (0, 1):
            uv = uv1 if ix == 1 else uv0
            if ty == SHORT2:
                struct.pack_into("<2h", b, o,
                                 max(-32768, min(32767, int(round(uv[0] / TEXCOORD_UNIT)))),
                                 max(-32768, min(32767, int(round(uv[1] / TEXCOORD_UNIT)))))
            elif ty == FLOAT2:
                struct.pack_into("<2f", b, o, float(uv[0]), float(uv[1]))
    return bytes(b)


# ---------------------------------------------------------------------------
# 骨骼 / 模板 GLB
# ---------------------------------------------------------------------------
def _parse_skeleton(data: bytes):
    node_count = struct.unpack_from("<I", data, 4)[0]
    block = data[8:]
    out = {}
    for i in range(node_count):
        base = i * 160
        wtm = struct.unpack_from("<16f", block, base + 64)
        nofs = struct.unpack_from("<I", block, base + 152)[0]
        name = ""
        if 0 < nofs < len(block):
            end = block.find(b"\0", nofs)
            name = block[nofs:end if end > 0 else nofs + 64].decode("latin-1", "replace")
        if name and name not in out:
            out[name] = wtm
    return out


def _read_glb_mesh(path: Path):
    b = Path(path).read_bytes()
    if b[:4] != b"glTF":
        raise ValueError("模板不是 GLB")
    off = 12
    js = None
    bin_chunk = None
    while off < len(b):
        ln, typ = struct.unpack_from("<II", b, off)
        chunk = b[off + 8:off + 8 + ln]
        off += 8 + ln
        if typ == 0x4E4F534A:
            js = json.loads(chunk.decode("utf-8"))
        elif typ == 0x004E4942:
            bin_chunk = chunk
    if js is None or bin_chunk is None:
        raise ValueError("GLB 缺少 JSON/BIN 块")

    comp_dtype = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16,
                  5125: np.uint32, 5126: np.float32}
    comp_count = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}

    def accessor(idx):
        a = js["accessors"][idx]
        bv = js["bufferViews"][a["bufferView"]]
        dt = np.dtype(comp_dtype[a["componentType"]])
        cnt = comp_count[a["type"]]
        start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = bv.get("byteStride", 0)
        if stride and stride != dt.itemsize * cnt:
            out = np.zeros((a["count"], cnt), dtype=dt)
            for i in range(a["count"]):
                out[i] = np.frombuffer(bin_chunk, dtype=dt, count=cnt, offset=start + i * stride)
        else:
            out = np.frombuffer(bin_chunk, dtype=dt, count=a["count"] * cnt, offset=start).reshape(a["count"], cnt).copy()
        return out

    verts, norms, uvs, idxs = [], [], [], []
    for mesh in js.get("meshes", []):
        for prim in mesh.get("primitives", []):
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs:
                continue
            p = accessor(attrs["POSITION"]).astype(np.float64)
            n = accessor(attrs["NORMAL"]).astype(np.float64) if "NORMAL" in attrs else np.zeros_like(p)
            uv = accessor(attrs["TEXCOORD_0"]).astype(np.float64) if "TEXCOORD_0" in attrs else np.zeros((len(p), 2))
            ix = accessor(prim["indices"]).reshape(-1).astype(np.int64) if "indices" in prim else np.arange(len(p), dtype=np.int64)
            base = sum(len(x) for x in verts)
            verts.append(p); norms.append(n); uvs.append(uv); idxs.append(ix + base)
    if not verts:
        raise ValueError("模板 GLB 没有网格")
    return np.vstack(verts), np.vstack(norms), np.vstack(uvs), np.concatenate(idxs)


def _normalize_template(verts, norms, uvs):
    """对齐 web/app.js：厚度 +Y、长边 X、底面中心原点。"""
    v, n = verts.copy(), norms.copy()
    lo, hi = v.min(0), v.max(0)
    s = hi - lo

    def rots(axis, deg):
        r = math.radians(deg)
        c, sn = math.cos(r), math.sin(r)
        if axis == 0:
            m = np.array([[1, 0, 0], [0, c, -sn], [0, sn, c]])
        elif axis == 1:
            m = np.array([[c, 0, sn], [0, 1, 0], [-sn, 0, c]])
        else:
            m = np.array([[c, -sn, 0], [sn, c, 0], [0, 0, 1]])
        return m

    if s[2] <= s[0] and s[2] <= s[1]:
        m = rots(0, -90.0); v = v @ m.T; n = n @ m.T
    elif s[0] <= s[1] and s[0] <= s[2]:
        m = rots(2, 90.0); v = v @ m.T; n = n @ m.T
    lo, hi = v.min(0), v.max(0)
    s = hi - lo
    if s[2] > s[0]:
        m = rots(1, 90.0); v = v @ m.T; n = n @ m.T
    lo, hi = v.min(0), v.max(0)
    c = (lo + hi) * 0.5
    v[:, 0] -= c[0]; v[:, 2] -= c[2]; v[:, 1] -= lo[1]
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-8)
    return v, n, uvs


def _quat_mat(q):
    x, y, z, w = [float(t) for t in q[:4]]
    ln = math.sqrt(x * x + y * y + z * z + w * w) or 1.0
    x, y, z, w = x / ln, y / ln, z / ln, w / ln
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ], dtype=np.float64)


def _tm_to_mat(tm):
    m = np.eye(4, dtype=np.float64)
    m[:3, 0] = tm[0:3]
    m[:3, 1] = tm[4:7]
    m[:3, 2] = tm[8:11]
    m[:3, 3] = tm[12:15]
    return m


# ---------------------------------------------------------------------------
# collision 补丁（不增删节点，只扩大既有 ERA 碰撞盒）
# ---------------------------------------------------------------------------
def _parse_collision(data: bytes):
    num_nodes = struct.unpack_from("<I", data, 0x40)[0]
    node_tab = 0x6C + num_nodes * 8
    tm_tab = node_tab + num_nodes * 48
    pool_size = struct.unpack_from("<I", data, 0x64)[0]
    pool_start = len(data) - pool_size
    pool = data[pool_start:]
    off_names = {}
    cur = 0
    for nm in pool.split(b"\0"):
        if nm:
            off_names[cur] = nm.decode("latin-1", "replace")
        cur += len(nm) + 1
    nodes = {}
    for i in range(num_nodes):
        o = node_tab + i * 48
        name_off = struct.unpack_from("<I", data, o)[0] - 1
        name = off_names.get(name_off, "")
        bbmin = struct.unpack_from("<3f", data, o + 0x14)
        bbmax = struct.unpack_from("<3f", data, o + 0x20)
        tm = struct.unpack_from("<12f", data, tm_tab + i * 48)
        nodes[name] = {"idx": i, "entry_abs": o, "tm_abs": tm_tab + i * 48,
                       "tm": list(tm), "bbmin": list(bbmin), "bbmax": list(bbmax)}
    return {"data": data, "nodes": nodes, "node_tab": node_tab, "tm_tab": tm_tab}


def _tm_apply(tm, p):
    return (tm[0] * p[0] + tm[3] * p[1] + tm[6] * p[2] + tm[9],
            tm[1] * p[0] + tm[4] * p[1] + tm[7] * p[2] + tm[10],
            tm[2] * p[0] + tm[5] * p[1] + tm[8] * p[2] + tm[11])


def _tm_world_bbox(tm, bmin, bmax):
    pts = [_tm_apply(tm, (x, y, z)) for x in (bmin[0], bmax[0])
           for y in (bmin[1], bmax[1]) for z in (bmin[2], bmax[2])]
    lo = [min(p[i] for p in pts) for i in range(3)]
    hi = [max(p[i] for p in pts) for i in range(3)]
    return lo, hi


def _expand_collision_node(col, node_name, brick_lo, brick_hi):
    n = col["nodes"].get(node_name)
    if n is None:
        return None
    tm = n["tm"]
    # 只处理轴对齐盒（ERA 节点都是对角矩阵）
    if max(abs(tm[1]), abs(tm[2]), abs(tm[3]), abs(tm[5]),
           abs(tm[6]), abs(tm[7])) > 1e-4:
        return None
    lo, hi = _tm_world_bbox(tm, n["bbmin"], n["bbmax"])
    want_lo = [min(lo[i], brick_lo[i]) for i in range(3)]
    want_hi = [max(hi[i], brick_hi[i]) for i in range(3)]
    new_tm = list(tm)
    scale_ratio = 1.0
    for i in range(3):
        lmin, lmax = n["bbmin"][i], n["bbmax"][i]
        span = lmax - lmin
        if span < 1e-6:
            continue
        old_d = tm[(i, 4, 8)[i]] if False else tm[[0, 4, 8][i]]
        sgn = -1.0 if old_d < 0 else 1.0
        # 世界轴 i 对应局部轴 i（ERA 节点没有旋转）
        new_d = sgn * (want_hi[i] - want_lo[i]) / span
        if sgn > 0:
            new_t = want_lo[i] - new_d * lmin
        else:
            new_t = want_lo[i] - new_d * lmax
        new_tm[[0, 4, 8][i]] = new_d
        new_tm[9 + i] = new_t
        if abs(old_d) > 1e-9:
            scale_ratio = max(scale_ratio, abs(new_d / old_d))
    n["tm"] = new_tm
    old_tms = struct.unpack_from("<f", col["data"], n["entry_abs"] + 0x2c)[0]
    n["tm_scale"] = old_tms * scale_ratio
    # 写入
    d = bytearray(col["data"])
    struct.pack_into("<12f", d, n["tm_abs"], *new_tm)
    struct.pack_into("<f", d, n["entry_abs"] + 0x2c, n["tm_scale"])
    col["data"] = bytes(d)
    return {"node": node_name, "world_lo": want_lo, "world_hi": want_hi}


# ---------------------------------------------------------------------------
# 宿主匹配 & 模型烘焙
# ---------------------------------------------------------------------------
def _visual_node_for_collision(name: str):
    return name[:-3] if name.endswith("_dm") else name


def _match_hosts(placements, col_nodes):
    """为每个贴片选一个同底盘/炮塔的既有 ERA 碰撞节点，尽量分散。"""
    hosts = []
    for name in col_nodes:
        if not name.startswith("ex_era_"):
            continue
        n = col_nodes[name]
        lo, hi = _tm_world_bbox(n["tm"], n["bbmin"], n["bbmax"])
        center = [(lo[i] + hi[i]) * 0.5 for i in range(3)]
        hosts.append({"collision": name, "visual": _visual_node_for_collision(name),
                      "center": center, "turret": "turret" in name})
    used = set()
    mapping = []
    for it in placements:
        p = it.get("p") or [0, 0, 0]
        # 工坊 GLB 场景坐标 → 原生模型坐标（Root 把 Z 镜像了）
        raw_p = [float(p[0]), float(p[1]), -float(p[2])]
        zone = str(it.get("zone") or "") + " " + str(it.get("baseNode") or "")
        want_turret = "turret" in zone.lower()
        cand = [h for h in hosts if h["collision"] not in used and h["turret"] == want_turret]
        if not cand:
            cand = [h for h in hosts if h["collision"] not in used]
        if not cand:
            cand = hosts
        cand.sort(key=lambda h: sum((h["center"][i] - raw_p[i]) ** 2 for i in range(3)))
        pick = cand[0]
        used.add(pick["collision"])
        mapping.append({"collision": pick["collision"], "visual": pick["visual"]})
    return mapping


def _find_template_glb(cache_dir: Path, tid: str):
    candidates = [
        APP_ROOT / "output" / "era_real" / f"era_{tid}.glb",
        Path(cache_dir).parent / "output" / "era_real" / f"era_{tid}.glb",
        Path(cache_dir) / "era_real" / f"era_{tid}.glb",
        Path(cache_dir) / f"era_{tid}.glb",
    ]
    for p in candidates:
        if p.is_file():
            return p
    return None


def bake_era_model(grp_path: Path, model_name: str, placements: list[dict],
                   cache_dir: Path, game_dir: Path | None = None,
                   out_grp: Path | None = None, out_model: str | None = None) -> dict:
    """从原始模型包烘焙 ERA，写出独立的 pkg_local GRP3 自定义模型（不改游戏原包）。"""
    grp_path = Path(grp_path)
    cache_dir = Path(cache_dir)
    backup_dir = cache_dir / "era_bake_backups" / model_name
    backup_dir.mkdir(parents=True, exist_ok=True)
    orig_grp = backup_dir / "original.grp"
    if not orig_grp.exists() or orig_grp.read_bytes()[:4] == b"GRP3":
        # 仅保存一次真正原始 GRP2 模型包作为烘焙源
        shutil.copy2(grp_path, orig_grp)
    out_model = out_model or f"{model_name}_era_custom"
    if out_grp is None:
        raise ValueError("out_grp 不能为空")

    # 解析原始模型包
    entries, res_data, res_num, tail, hdr_fields = _read_grp(orig_grp)
    by_name = {e["name"]: e for e in entries}
    if model_name not in by_name or model_name + "_collision" not in by_name \
            or model_name + "_skeleton" not in by_name:
        return {"ok": False, "error": f"模型包 {grp_path.name} 中缺少 {model_name} 的视觉/骨骼/碰撞资源"}
    col_word, col_data = _decompress_resource(by_name[model_name + "_collision"]["data"])
    col = _parse_collision(col_data)
    _, skel_data = _decompress_resource(by_name[model_name + "_skeleton"]["data"])
    wtms = _parse_skeleton(skel_data)
    vis_word, vis_data = _decompress_resource(by_name[model_name]["data"])
    dm = _parse_vdata(vis_data)

    mapping = _match_hosts(placements, col["nodes"])
    # 模板缓存
    templates = {}
    for it in placements:
        tid = str(it.get("templateId") or it.get("eraClass") or "")
        if tid and tid not in templates:
            p = _find_template_glb(cache_dir, tid)
            if p is None:
                return {"ok": False, "error": f"缺少 ERA 模板模型 era_{tid}.glb，请先在工坊 ERA 页加载一次该型号"}
            tv, tn, tuv, ti = _read_glb_mesh(p)
            tv, tn, tuv = _normalize_template(tv, tn, tuv)
            templates[tid] = {"v": tv, "n": tn, "uv": tuv, "idx": ti}

    # 生成每块砖的世界几何（原生模型坐标）
    bricks = []
    for idx, (it, host) in enumerate(zip(placements, mapping)):
        tid = str(it.get("templateId") or it.get("eraClass") or "")
        tpl = templates.get(tid)
        if tpl is None:
            return {"ok": False, "error": f"缺少模板 {tid}"}
        scale = float(it.get("scale") or 1.0)
        R = _quat_mat(it.get("q") or [0, 0, 0, 1])
        p = np.array(it.get("p") or [0, 0, 0], dtype=np.float64)
        v_glb = (tpl["v"] * scale) @ R.T + p
        n_glb = tpl["n"] @ R.T
        v_raw = v_glb.copy(); v_raw[:, 2] *= -1.0
        n_raw = n_glb.copy(); n_raw[:, 2] *= -1.0
        # 宿主节点局部坐标（骨骼绑定世界矩阵）
        wtm = wtms.get(host["visual"])
        if wtm is None:
            return {"ok": False, "error": f"骨架里找不到宿主节点 {host['visual']}"}
        M = _tm_to_mat(wtm)
        Minv = np.linalg.inv(M)
        vl = (np.c_[v_raw, np.ones(len(v_raw))] @ Minv.T)[:, :3]
        Rn = Minv[:3, :3].T
        nl = n_raw @ Rn.T
        bricks.append({"idx": idx, "host": host, "v_local": vl, "n_local": nl,
                       "uv": tpl["uv"], "idx_list": tpl["idx"],
                       "v_world_raw": v_raw,
                       "lo": v_raw.min(0).tolist(), "hi": v_raw.max(0).tolist()})

    # 每个宿主节点的原始网格 UV 范围（用来让新砖采样同材质贴图）
    host_uv = {}
    for host in {(m["collision"], m["visual"]) for m in mapping}:
        visual = host[1]
        for L in dm["lods"]:
            rig = next((r for r in L["rigids"] if r["node"] == visual and r["elems"]), None)
            if rig is None:
                continue
            e = rig["elems"][0]
            buf = next((b for b in dm["buffers"] if b["index"] == e["vdata"]), None)
            if buf is None or buf["flags"] & FLAG_INDEX_PACKED:
                continue
            inds = _raw_indices(buf)
            u0min = u0max = v0min = v0max = None
            uv1s = []
            for vi in range(e["first_index"], min(len(inds), e["first_index"] + e["triangles"] * 3)):
                abs_v = inds[vi] + e["base_vertex"]
                if 0 <= abs_v < buf["vertex_count"]:
                    d = _decode_vertex_at(buf, abs_v)
                    u, v = d["uv"]
                    u0min = u if u0min is None else min(u0min, u)
                    u0max = u if u0max is None else max(u0max, u)
                    v0min = v if v0min is None else min(v0min, v)
                    v0max = v if v0max is None else max(v0max, v)
                    uv1s.append(d["uv1"])
            if u0min is not None:
                mean1 = (float(np.mean([x[0] for x in uv1s])), float(np.mean([x[1] for x in uv1s])))
                host_uv[visual] = {"u": (u0min, u0max), "v": (v0min, v0max), "uv1": mean1}
                break

    # 对每个 LOD 的每个 host 生成追加索引任务
    # 任务记录： (lod, buffer_idx, host_visual, elem_abs, base_vertex, old_first, old_tris,
    #            old_index_values, new_vertices_bytes, n_new_tris)
    per_lod_bricks = {}
    for br in bricks:
        per_lod_bricks.setdefault(br["host"]["visual"], []).append(br)

    dm_after = bytearray(dm["after"])
    # 收集每个 buffer 的追加任务（每个 host 在每个 LOD 一个任务）
    tasks_by_buf = {}
    for li, L in enumerate(dm["lods"]):
        for rig in L["rigids"]:
            vis = rig["node"]
            if vis not in per_lod_bricks or not rig["elems"]:
                continue
            e = rig["elems"][0]
            buf = next((b for b in dm["buffers"] if b["index"] == e["vdata"]), None)
            if buf is None or (buf["flags"] & FLAG_INDEX_PACKED):
                continue
            if buf["flags"] & FLAG_INDEX_PACKED or not buf["stride"]:
                continue
            uvmeta = host_uv.get(vis)
            if uvmeta is None:
                continue
            # 原宿主索引（相对 base_vertex）
            raw_inds = _raw_indices(buf)
            old_indices = list(raw_inds[e["first_index"]:e["first_index"] + e["triangles"] * 3])
            new_vbytes = bytearray()
            brick_local_indices = []
            task_vcount = 0
            for br in per_lod_bricks[vis]:
                # 模板 UV -> 宿主 UV 区域（复用宿主 ERA 砖同材质贴图）
                tuv = br["uv"]
                tu0, tv0 = (tuv.min(0) if len(tuv) else (0.0, 0.0))
                tu1, tv1 = (tuv.max(0) if len(tuv) else (1.0, 1.0))
                du = max(tu1 - tu0, 1e-9); dv = max(tv1 - tv0, 1e-9)
                hu0, hu1 = uvmeta["u"]; hv0, hv1 = uvmeta["v"]
                uv_mapped = np.zeros_like(tuv)
                if abs(hu1 - hu0) < 1e-9:
                    uv_mapped[:, 0] = hu1
                else:
                    uv_mapped[:, 0] = hu0 + (tuv[:, 0] - tu0) / du * (hu1 - hu0)
                if abs(hv1 - hv0) < 1e-9:
                    uv_mapped[:, 1] = hv1
                else:
                    uv_mapped[:, 1] = hv0 + (tuv[:, 1] - tv0) / dv * (hv1 - hv0)
                for k in range(len(br["v_local"])):
                    vbytes = _encode_vertex(buf, br["v_local"][k], br["n_local"][k],
                                            uv_mapped[k], uvmeta["uv1"],
                                            dm["pos_offset"], dm["pos_scale"])
                    new_vbytes += vbytes
                brick_local_indices.append((task_vcount, br["idx_list"]))
                task_vcount += len(br["v_local"])
            tasks_by_buf.setdefault(buf["index"], []).append({
                "lod": li, "visual": vis, "elem_abs": e["elem_abs"],
                "base_vertex": e["base_vertex"], "old_first": e["first_index"],
                "old_tris": e["triangles"], "old_indices": old_indices,
                "new_vbytes": bytes(new_vbytes), "task_vcount": task_vcount,
                "brick_local_indices": brick_local_indices,
                "brick_ids": [br["idx"] for br in per_lod_bricks[vis]],
            })

    # 重建每个修改过的 buffer + 更新表 / elem
    new_buffers = {}
    for bi, tasks in tasks_by_buf.items():
        buf = next(b for b in dm["buffers"] if b["index"] == bi)
        old_vals = _raw_indices(buf)
        appended_v = bytearray()
        for t in tasks:
            t["v_start_count"] = buf["vertex_count"] + len(appended_v) // buf["stride"]
            appended_v += t["new_vbytes"]
        new_vcount = buf["vertex_count"] + len(appended_v) // buf["stride"]
        # 决定索引宽度（追加顶点相对 base_vertex 可能超过 65535）
        need_wide = buf["wide"]
        if not need_wide:
            for t in tasks:
                max_rel = (t["v_start_count"] + t["task_vcount"] - 1) - t["base_vertex"]
                if max_rel > 65535:
                    need_wide = True
                    break
        new_indices = list(old_vals)
        for t in tasks:
            new_first = len(new_indices)
            block = list(t["old_indices"])
            for off, idx_list in t["brick_local_indices"]:
                abs_base = t["v_start_count"] + off
                for ix in idx_list:
                    rel = abs_base + int(ix) - t["base_vertex"]
                    if rel < 0:
                        raise ValueError(f"ERA 追加索引出现负相对顶点号：{rel}")
                    block.append(rel)
            new_indices.extend(block)
            t["new_first"] = new_first
            t["new_tris"] = t["old_tris"] + sum(len(ix) // 3 for _, ix in t["brick_local_indices"])
        if need_wide:
            new_ibytes = struct.pack("<%dI" % len(new_indices), *new_indices)
            new_flags = (buf["flags"] & ~FLAG_INDEX_16) | FLAG_INDEX_32
        else:
            new_ibytes = struct.pack("<%dH" % len(new_indices), *[int(x) & 0xFFFF for x in new_indices])
            new_flags = buf["flags"]
        new_w2 = (buf["w2"] & 0xF0000000) | (len(new_ibytes) & 0x0FFFFFFF)
        new_buffers[bi] = {
            "buf": buf, "vertices": buf["vertices"] + bytes(appended_v),
            "indices": new_ibytes, "vertex_count": new_vcount,
            "w2": new_w2, "flags": new_flags,
        }
        for t in tasks:
            struct.pack_into("<3I", dm_after, t["elem_abs"] + 36,
                             t["new_first"], t["new_tris"], t["base_vertex"])

    # 重排 payload + 重建 dynModel 资源
    new_header = bytearray(dm["header"])
    table_at, bcount = struct.unpack_from("<2I", new_header, 16)
    payload = bytearray()
    for i in range(bcount):
        buf = dm["buffers"][i]
        mb = new_buffers.get(i)
        if mb is None:
            payload += buf["vertices"]
            payload += buf["indices_raw"]
        else:
            payload += mb["vertices"]
            payload += mb["indices"]
            base = table_at + i * 32
            struct.pack_into("<3I", new_header, base, mb["vertex_count"], buf["w1"], mb["w2"])
            struct.pack_into("<I", new_header, base + 12, mb["flags"])
    blob = bytes(new_header) + bytes(payload)
    if (dm["vertex_word"] & 0xE0000000) == ZLIB_TAG:
        block = zstandard.ZstdCompressor(level=19).compress(blob)
        vword = ZLIB_TAG | dm["head_len"]
        vis_head = bytes(vis_data[:0x10]) + struct.pack("<II", vword, len(block))
        new_vis = vis_head + block + bytes(dm_after)
    else:
        vword = dm["head_len"]
        new_vis = bytes(vis_data[:0x10]) + struct.pack("<I", vword) + blob + bytes(dm_after)

    # 碰撞盒：扩大对应宿主 ERA 节点的盒子到新砖区域
    collision_patches = []
    for br in bricks:
        r = _expand_collision_node(col, br["host"]["collision"], br["lo"], br["hi"])
        if r:
            collision_patches.append(r)

    # 写出独立的 GRP3 自定义模型到 pkg_local，不修改任何游戏原文件
    by_name[model_name]["data"] = _compress_resource(vis_word, new_vis)
    by_name[model_name + "_collision"]["data"] = _compress_resource(col_word, col["data"])
    out_grp = Path(out_grp)
    out_grp.parent.mkdir(parents=True, exist_ok=True)
    tmp_grp = out_grp.with_suffix(out_grp.suffix + ".tmp")
    total = _write_grp3_custom(tmp_grp, entries, res_data, res_num, model_name, out_model)
    tmp_grp.replace(out_grp)

    return {
        "ok": True, "mapping": mapping, "backup": str(backup_dir),
        "grp": str(out_grp), "size": total, "outModel": out_model,
        "collisionPatches": len(collision_patches), "cache": "pkg_local 独立模型（未改动原版模型/缓存归档）",
    }


# ---------------------------------------------------------------------------
# grp_hdr.vromfs.bin 里的 grpcache 更新
# ---------------------------------------------------------------------------
def _patch_construct():
    import construct as ct
    if getattr(ct, "_wt_stream_patched", False):
        return
    _s, _t, _r, _w = ct.stream_seek, ct.stream_tell, ct.stream_read, ct.stream_write
    ct.stream_seek = lambda stream, offset, whence=0, path=None: _s(stream, offset, whence, path)
    ct.stream_tell = lambda stream, path=None: _t(stream, path)
    ct.stream_read = lambda stream, length, path=None: _r(stream, length, path)
    ct.stream_write = lambda stream, data, length=None, path=None: _w(
        stream, data, len(data) if length is None else length, path)
    ct._wt_stream_patched = True


def _update_grpcache(game_dir: Path, grp_path: Path, backup_dir: Path):
    wop_src = APP_ROOT / "vendor" / "wop" / "src"
    if str(wop_src) not in sys.path:
        sys.path.insert(0, str(wop_src))
    import construct as _ct  # noqa: F401
    _patch_construct()
    from vromfs.bin import BinFile, PlatformType
    from vromfs.vromfs import VromfsFile

    try:
        rel = grp_path.resolve().relative_to((game_dir / "client").resolve())
    except Exception:
        return None
    parts = rel.parts
    if len(parts) < 5 or parts[0] != "content" or parts[2] != "res":
        return None
    cache_archive = game_dir / "client" / "content" / parts[1] / "res" / "grp_hdr.vromfs.bin"
    if not cache_archive.is_file():
        return None
    member = "/".join(parts[3:]).rsplit(".grp", 1)[0] + ".grpcache.bin"
    orig_cache = backup_dir / "grp_hdr.vromfs.bin"
    if not orig_cache.exists():
        shutil.copy2(cache_archive, orig_cache)

    grp_bytes = grp_path.read_bytes()
    with tempfile.TemporaryDirectory(prefix="wt_erabake_") as td:
        root = Path(td) / "src"
        root.mkdir()
        with BinFile(orig_cache) as bf:
            bf_any = bf
            with VromfsFile(bf) as vf:
                names = []
                contents = {}
                for n in vf.meta.names_data:
                    key = str(n).replace("\\", "/")
                    names.append(key)
                    contents[key] = vf.unpack_into(n).getvalue()
                version = bf.version
                platform = bf.platform or PlatformType.PC
                compressed = bool(bf.compressed)
                checked = bool(bf.checked)
        old_cache = contents.get(member)
        if old_cache is None:
            # 兼容反斜杠成员名
            for k in list(contents):
                if k.replace("\\", "/").lower() == member.lower():
                    old_cache = contents[k]
                    names = [member if x == k else x for x in names]
                    contents[member] = contents.pop(k)
                    break
        if old_cache is None:
            return f"归档里没有 {member}，跳过缓存更新"
        cache_len = len(old_cache)
        contents[member] = grp_bytes[:cache_len]
        for k, v in contents.items():
            p = root / k
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(v)
        tmp_v = Path(td) / "vromfs.tmp"
        with open(tmp_v, "wb") as out:
            stream = VromfsFile.pack_into(root, None, extended=False, checked=False)
            stream.seek(0, 2)
            size = stream.tell()
            stream.seek(0)
            BinFile.pack_into(stream, out, platform, version,
                              compressed=compressed, checked=checked, size=size)
        new_bytes = tmp_v.read_bytes()
        tmp_target = cache_archive.with_suffix(cache_archive.suffix + ".tmp")
        tmp_target.write_bytes(new_bytes)
        tmp_target.replace(cache_archive)
    return f"已更新 {cache_archive.name} {member}（{cache_len} 字节）"


def _find_grp_by_model(game_dir: Path, model_name: str) -> Path | None:
    """在工作坊拿不到 exporter 索引时的兜底查找。"""
    dirs = [
        game_dir / "client" / "content" / "pkg_dev" / "res" / "tanks",
        game_dir / "client" / "content" / "pkg_local" / "res" / "tanks",
        game_dir / "client" / "content" / "base" / "res" / "tanks",
    ]
    for d in dirs:
        p = d / f"{model_name}.grp"
        if p.is_file():
            return p
    # 扫描每个 grp 里是否包含 model / model_collision
    for d in dirs:
        if not d.is_dir():
            continue
        for p in d.glob("*.grp"):
            try:
                entries, *_ = _read_grp(p)
                names = {e["name"] for e in entries}
                if model_name in names and model_name + "_collision" in names:
                    return p
            except Exception:
                continue
    return None


def bake_era_into_game(game_dir: Path, cache_dir: Path, model_name: str,
                       placements: list[dict], grp_rel: str | None = None,
                       mod_id: str | None = None) -> dict:
    """供 core.editor.create_mod 调用；生成 pkg_local 独立 GRP3 模型，不动游戏原包。"""
    if not placements:
        return {"ok": True, "baked": False, "mapping": []}
    game_dir = Path(game_dir)
    grp_path = (game_dir / grp_rel) if grp_rel else None
    if not (grp_path and grp_path.is_file()):
        grp_path = _find_grp_by_model(game_dir, model_name)
    if not grp_path or not grp_path.is_file():
        return {"ok": False, "baked": False,
                "error": f"没找到 {model_name} 的模型包（仅支持散文件 grp 的载具）"}
    # 若找到的是 GRP3 自定义包，则回查原版模型
    if grp_path.read_bytes()[:4] == b"GRP3":
        orig = cache_dir / "era_bake_backups" / model_name / "original.grp"
        if orig.is_file():
            grp_path = orig
    tag = hashlib.sha1((mod_id or model_name).encode("utf-8")).hexdigest()[:6]
    out_model = f"{model_name}_e{tag}"
    out_dir = game_dir / "client" / "content" / "pkg_local" / "res" / "pkg_local_"
    out_grp = out_dir / f"{out_model}.grp"
    r = bake_era_model(grp_path, model_name, placements, Path(cache_dir), game_dir,
                       out_grp=out_grp, out_model=out_model)
    if r.get("ok"):
        r["baked"] = True
        r["outModel"] = out_model
        r["outGrp"] = str(out_grp)
    else:
        r["baked"] = False
    return r