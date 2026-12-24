# -*- coding: utf-8 -*-
"""游戏版本探测与模组字段兼容层。

做法参考 WTModTool 的版本适配思路（不是照搬代码）：
1. data/client-build.json 的 clientVersion / resourceBuild.baseAcesArchive；
2. 读取 client/aces.vromfs.bin 文件头字节反推资源包版本；
3. 读取 backend/mod_loader.py 里的 `allowed = {...}` 白名单，判断是
   0.9.5 旧 schema / 0.9.5+ 新 schema / 仅公共字段 schema。

工坊只读游戏资源、只导出模组到 Mod/<id>/。导出 vehicles.json 时按白名单过滤字段，
保证不会因为多写字段导致游戏 mod_loader 整包加载失败；旧版/新版都只写白名单里认的字段。
所有探测失败都保守回退到公共字段，不影响老版本使用。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

MOD_FIELDS_COMMON = (
    "id", "base", "displayName", "silver", "research", "battleRating", "rank", "nativeFile",
)
MOD_FIELDS_095 = MOD_FIELDS_COMMON + ("country", "gold", "shopAnchor")
MOD_FIELDS_095PLUS = MOD_FIELDS_COMMON + (
    "extraModules", "removeModules", "moduleEconomy", "techTreeBeside", "techTreeFolderWith",
    "exclusiveText", "previousUnit", "newReleaseBadge", "addModifications",
    "bulletsIconParams", "economySource",
)

SCHEMA_LABELS = {
    "new": "0.9.5+ 新 schema",
    "legacy": "0.9.5 旧 schema",
    "common": "公共字段 schema",
    "unknown": "未识别（保守兼容）",
}

EXPORT_KEYS = ("id", "base", "displayName", "nativeFile", "rank", "battleRating", "silver", "research")


def read_client_build(game_dir) -> dict:
    """读取 data/client-build.json（不存在或损坏返回空 dict）。"""
    p = Path(game_dir) / "data" / "client-build.json"
    try:
        data = json.loads(p.read_text("utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def archive_version(path) -> str | None:
    """从 vromfs 文件头反推资源版本（参考 WTModTool: 头 24 字节，[20:24] 小端反序）。"""
    try:
        p = Path(path)
        with p.open("rb") as f:
            head = f.read(24)
        if len(head) < 24:
            return None
        v = head[20:24]
        return "%d.%d.%d.%d" % (v[3], v[2], v[1], v[0])
    except Exception:
        return None


def _resolve_base_aces(game_dir: Path, manifest: dict) -> Path | None:
    """按 manifest → clientVersion → client-base 扫描的顺序定位基础 aces。"""
    try:
        rel = ((manifest.get("resourceBuild") or {}).get("baseAcesArchive") or "").strip()
        if rel:
            p = game_dir / rel
            if p.is_file():
                return p
    except Exception:
        pass
    v = str(manifest.get("clientVersion") or "").strip()
    if v:
        for cand in (
            game_dir / "data" / "client-base" / v / "aces.vromfs.bin",
            game_dir / "data" / "client-base" / v.rsplit(".", 1)[0] / "aces.vromfs.bin",
        ):
            if cand.is_file():
                return cand
    try:
        hits = sorted((game_dir / "data" / "client-base").glob("*/aces.vromfs.bin"),
                      key=lambda p: tuple(int(x) for x in re.findall(r"\d+", p.parent.name)) or (0,))
        if hits:
            return hits[-1]
    except Exception:
        pass
    return None


def probe_mod_loader(game_dir) -> dict:
    """探测 backend/mod_loader.py 的载具字段白名单，识别 mod schema。"""
    path = Path(game_dir) / "backend" / "mod_loader.py"
    info = {
        "path": str(path), "found": False, "fields": list(MOD_FIELDS_COMMON),
        "schema": "unknown", "schemaLabel": SCHEMA_LABELS["unknown"],
        "note": "未读到 backend/mod_loader.py，导出按公共字段保守兼容",
    }
    try:
        text = path.read_text("utf-8", errors="replace")
    except Exception:
        return info
    fields: tuple[str, ...] = ()
    for block in re.findall(r"allowed\s*=\s*\{([^}]*)\}", text):
        got = tuple(re.findall(r"[\"']([A-Za-z][A-Za-z0-9_]*)[\"']", block))
        if "base" in got and "nativeFile" in got:
            fields = got
            break
    if not fields:
        info["note"] = "mod_loader.py 里没找到载具字段白名单，导出按公共字段保守兼容"
        return info
    info.update(found=True, fields=list(fields))
    if "techTreeBeside" in fields:
        info.update(schema="new", schemaLabel=SCHEMA_LABELS["new"],
                    note="mod_loader 白名单含 techTreeBeside（0.9.5+ 新 schema），按新 schema 适配")
    elif "country" in fields or "gold" in fields:
        info.update(schema="legacy", schemaLabel=SCHEMA_LABELS["legacy"],
                    note="mod_loader 白名单含 country/gold（0.9.5 旧 schema），按旧 schema 适配")
    else:
        info.update(schema="common", schemaLabel=SCHEMA_LABELS["common"],
                    note="mod_loader 白名单只有公共字段（0.9.5 无 country/gold），按公共字段导出")
    return info


def detect_game_compat(game_dir) -> dict:
    """返回当前游戏目录的版本兼容信息（均是可 JSON 序列化的基础类型）。"""
    gd = Path(game_dir)
    manifest = read_client_build(gd)
    client_version = str(manifest.get("clientVersion") or "").strip() or None
    aces = gd / "client" / "aces.vromfs.bin"
    aces_version = archive_version(aces) if aces.is_file() else None
    base_aces = _resolve_base_aces(gd, manifest)
    base_version = archive_version(base_aces) if base_aces and base_aces.is_file() else None
    ml = probe_mod_loader(gd)
    allowed = list(ml.get("fields") or MOD_FIELDS_COMMON)
    schema = ml.get("schema") or "unknown"

    display_version = client_version or aces_version or base_version or "未知版本"
    notes: list[str] = []
    if not client_version:
        notes.append("未读到 data/client-build.json（clientVersion），已按 aces 文件头版本判断")
    if client_version and aces_version and client_version != aces_version:
        notes.append(f"client-build.json 版本 {client_version} 与 aces 文件头版本 {aces_version} 不一致，已按 clientVersion")
    if base_aces is None:
        notes.append("未找到 data/client-base 基础资源包（工坊只读，不影响预览与导出）")
    elif base_version and client_version and base_version != client_version:
        notes.append(f"基础资源包版本 {base_version} 与当前客户端 {client_version} 不一致")
    notes.append(ml.get("note") or "")

    # 工坊只会写这些公共字段；如果目标版本白名单更窄，创建模组时会自动删除多余字段。
    export_fields = [k for k in EXPORT_KEYS if (not ml.get("found") or k in allowed)]
    supported = aces.is_file() and (gd / "data" / "unit-catalog.json").is_file()

    return {
        "clientVersion": client_version,
        "archiveVersion": aces_version,
        "baseAcesVersion": base_version,
        "displayVersion": display_version,
        "modSchema": schema,
        "modSchemaLabel": SCHEMA_LABELS.get(schema, SCHEMA_LABELS["unknown"]),
        "allowedFields": allowed,
        "exportFields": export_fields,
        "modLoaderFound": bool(ml.get("found")),
        "modLoaderPath": ml.get("path") or "",
        "notes": [n for n in notes if n],
        "supported": bool(supported),
        "summary": f"离线版 {display_version} · {SCHEMA_LABELS.get(schema, SCHEMA_LABELS['unknown'])}",
    }


def filter_vehicle_fields(entry: dict, compat: dict | None = None) -> tuple[dict, list[str]]:
    """按 mod_loader 白名单过滤载具条目；返回 (过滤后的条目, 被省略的字段名)。"""
    allowed = set((compat or {}).get("allowedFields") or MOD_FIELDS_COMMON)
    if not (compat or {}).get("modLoaderFound"):
        allowed = set(MOD_FIELDS_COMMON)
    out = {}
    dropped = []
    for k, v in entry.items():
        if k in allowed:
            out[k] = v
        else:
            dropped.append(k)
    # id/base 是两版 mod_loader 都要求的字段；如白名单异常缺字段，仍必须保留
    for k in ("id", "base"):
        if k in entry and k not in out:
            out[k] = entry[k]
    return out, dropped