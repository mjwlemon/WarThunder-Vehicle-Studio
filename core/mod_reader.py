# -*- coding: utf-8 -*-
"""读取其他人分享的 WarThunder Offline API 1 模组（文件夹或 ZIP）。

校验规则参考游戏自带 backend/mod_loader.py：
- 顶层必须有 mod.json，apiVersion 必须为 1，id 为 2–48 位小写字母/数字/下划线；
- vehicles.json 为数组，每个载具 id 必须以 mod_<模组id>_ 开头，base 必须是游戏本体已有的非分体载具；
- nativeFile 是包内相对路径的文本/当前版本 BLK；nativeFiles 可带本模组专用武器 BLK。

本模块只读取与校验，不修改、不解压到磁盘、不执行包内任何代码。
"""
from __future__ import annotations

import copy
import json
import math
import os
import re
import zipfile
from pathlib import Path, PurePosixPath

from .version_compat import MOD_FIELDS_COMMON, MOD_FIELDS_095, MOD_FIELDS_095PLUS

API = 1
ID_RE = re.compile(r"[a-z][a-z0-9_]{1,47}\Z")
MAX_JSON = 4 * 1024 * 1024
MAX_PACKAGE = 128 * 1024 * 1024
# 公共字段 + 0.9.5 旧 schema / 0.9.5+ 新 schema 的载具字段。
# 用户分享的 MOD 可能是给 0.9.5+ 客户端做的（如带 previousUnit / newReleaseBadge / economySource 的
# ZTZ100）：读取时校验并保存在 info["modFields"]，再次导出时由 version_compat 白名单决定写回哪些字段。
ALLOWED_VARIANT_KEYS = set(MOD_FIELDS_COMMON) | (set(MOD_FIELDS_095) - set(MOD_FIELDS_COMMON)) \
    | (set(MOD_FIELDS_095PLUS) - set(MOD_FIELDS_COMMON)) | {"previousRankRequired"}
EXTRA_VARIANT_KEYS = ALLOWED_VARIANT_KEYS - set(MOD_FIELDS_COMMON)
_PLAIN_STR_EXTRA = ("shopAnchor", "techTreeBeside", "techTreeFolderWith", "exclusiveText")
_UNIT_REF_EXTRA = ("previousUnit", "economySource")
FAMILY_BY_GROUP = {"army": "tankmodels", "aviation": "flightmodels", "helicopters": "flightmodels",
                   "ships": "ships", "boats": "ships"}
COUNTRY_ZH = {"country_usa": "美国", "country_germany": "德国", "country_ussr": "苏联",
              "country_britain": "英国", "country_japan": "日本", "country_china": "中国",
              "country_italy": "意大利", "country_france": "法国", "country_sweden": "瑞典",
              "country_israel": "以色列"}


def safe_relative(value, what="模组文件路径") -> str:
    if not isinstance(value, str) or not value or "\\" in value or ":" in value:
        raise ValueError(f"{what}必须为使用 / 的相对路径")
    parts = value.split("/")
    if any(p in ("", ".", "..") for p in parts) or PurePosixPath(value).is_absolute():
        raise ValueError(f"{what}越界：{value}")
    return value


class _Package:
    """只读访问一个 MOD 文件夹或 ZIP；ZIP 不解压到磁盘。"""

    def __init__(self, source: Path):
        self.source = source
        self.archive: zipfile.ZipFile | None = None
        self.names: set[str] = set()
        if source.is_dir():
            try:
                if source.is_symlink() or source.is_junction():
                    raise ValueError("MOD 目录不能是目录链接")
            except AttributeError:
                if source.is_symlink():
                    raise ValueError("MOD 目录不能是目录链接")
            self.kind = "folder"
        else:
            if source.suffix.lower() != ".zip":
                raise ValueError("这不是 MOD 文件：需要选择 MOD 文件夹（顶层含 mod.json）或 .zip 压缩包")
            try:
                self.archive = zipfile.ZipFile(source)
            except zipfile.BadZipFile:
                raise ValueError("ZIP 压缩包损坏或不是有效的 ZIP 文件")
            self.kind = "zip"
            total = 0
            for info in self.archive.infolist():
                if info.is_dir():
                    continue
                name = safe_relative(info.filename, "ZIP 内文件路径")
                if name.casefold() in self.names:
                    raise ValueError(f"ZIP 内有重复路径：{name}")
                if (info.external_attr >> 16) & 0xF000 == 0xA000:
                    raise ValueError("ZIP 内包含符号链接，已拒绝读取")
                self.names.add(name.casefold())
                total += info.file_size
            if total > MAX_PACKAGE:
                raise ValueError("ZIP 解压后超过 128 MiB，已拒绝读取")

    def close(self):
        if self.archive is not None:
            self.archive.close()

    def exists(self, name: str) -> bool:
        name = safe_relative(name)
        if self.archive is not None:
            return name.casefold() in self.names
        p = (self.source / name)
        try:
            return p.is_file() and p.resolve().is_relative_to(self.source.resolve())
        except Exception:
            return False

    def read(self, name: str, limit: int = MAX_PACKAGE) -> bytes:
        name = safe_relative(name)
        if self.archive is not None:
            target = None
            for info in self.archive.infolist():
                if not info.is_dir() and info.filename == name:
                    target = info
                    break
            if target is None:
                cf = name.casefold()
                for info in self.archive.infolist():
                    if not info.is_dir() and info.filename.casefold() == cf:
                        target = info
                        break
            if target is None:
                raise FileNotFoundError(f"MOD 包内缺少文件：{name}")
            if target.file_size > limit:
                raise ValueError(f"文件过大（>{limit // (1024 * 1024)} MiB）：{name}")
            return self.archive.read(target)
        p = self.source / name
        try:
            if not p.resolve().is_relative_to(self.source.resolve()):
                raise ValueError(f"模组文件链接越界：{name}")
        except Exception:
            raise
        if not p.is_file():
            raise FileNotFoundError(f"MOD 文件夹内缺少文件：{name}")
        if p.stat().st_size > limit:
            raise ValueError(f"文件过大（>{limit // (1024 * 1024)} MiB）：{name}")
        return p.read_bytes()

    def json(self, name: str):
        raw = self.read(name, MAX_JSON)
        try:
            return json.loads(raw.decode("utf-8-sig"))
        except UnicodeDecodeError:
            raise ValueError(f"{name} 不是 UTF-8 编码的 JSON 文件")
        except json.JSONDecodeError as exc:
            raise ValueError(f"{name} 不是有效的 JSON：{exc.msg}（第 {exc.lineno} 行）")


def _resolve_source(raw: str) -> tuple[Path | None, str | None, str | None]:
    """把用户输入解析成 MOD 文件夹或 ZIP 路径。返回 (路径, 错误, 自动定位提示)。"""
    s = str(raw or "").strip().strip('"').strip("'").strip()
    if not s:
        return None, "还没有填写 MOD 文件路径：请输入 MOD 文件夹或 .zip 压缩包的完整路径。", None
    try:
        s = os.path.expandvars(os.path.expanduser(s))
    except Exception:
        pass
    try:
        p = Path(s)
    except Exception:
        return None, f"路径格式不正确：{s}", None
    if not p.exists():
        return None, f"找不到这个路径：\n{s}\n请检查路径是否正确，或点「浏览 ZIP…」/「浏览文件夹…」重新选择。", None
    if p.is_file():
        if p.name.lower() == "mod.json":
            return p.parent, None, f"已自动定位到 MOD 文件夹：{p.parent}"
        if p.suffix.lower() != ".zip":
            return None, f"这不是 MOD 文件：{p.name}\n请选择 MOD 文件夹（顶层含 mod.json）或 .zip 压缩包。", None
        return p, None, None
    # 文件夹：顶层有 mod.json 直接用；否则尝试往里找一层唯一的 MOD 子文件夹
    if (p / "mod.json").is_file():
        return p, None, None
    try:
        subs = [x for x in p.iterdir()
                if x.is_dir() and not x.name.startswith(".") and (x / "mod.json").is_file()]
    except Exception:
        subs = []
    if len(subs) == 1:
        return subs[0], None, f"已自动定位到 MOD 文件夹：{subs[0]}"
    if len(subs) > 1:
        names = "、".join(x.name for x in subs[:6])
        return None, f"这个文件夹里有多个 MOD（{names}），请直接选择其中一个 MOD 文件夹或 zip 文件。", None
    return None, ("不是有效的 MOD：文件夹顶层没有 mod.json。\n"
                  "请选择游戏「模组管理器」能识别的 MOD 文件夹（顶层有 mod.json），或它的 .zip 压缩包。"), None


def _zip_wrapped_hint(source: Path) -> str | None:
    """ZIP 顶层缺 mod.json 时，尝试识别是否多套了一层文件夹，给出明确提示。"""
    try:
        with zipfile.ZipFile(source) as z:
            names = [n.replace("\\", "/") for n in z.namelist() if n and not n.endswith("/")]
        if "mod.json" in [n.lower() for n in names]:
            return None
        tops = {n.split("/")[0] for n in names if "/" in n}
        if len(tops) == 1:
            top = next(iter(tops))
            if f"{top}/mod.json" in names or f"{top}/mod.json".lower() in [n.lower() for n in names]:
                return f"ZIP 顶层没有 mod.json（里面多套了一层文件夹「{top}」）。游戏要求 mod.json 位于压缩包第一层，请重新打包或解压后选择文件夹。"
    except Exception:
        pass
    return None


def _decode_blk(raw: bytes, label: str, decoder=None) -> str:
    if not raw or not raw.strip():
        raise ValueError(f"{label} 是空文件")
    try:
        txt = raw.decode("utf-8-sig")
        if "\x00" not in txt and txt.strip():
            return txt
    except UnicodeDecodeError:
        pass
    # 兼容当前版本的原生二进制 BLK
    if raw[:1] and raw[0] <= 0x05 and decoder is not None:
        try:
            return decoder.decode(raw)
        except Exception as exc:
            raise ValueError(f"{label} 是无法解析的二进制 BLK（可能不属于当前游戏版本）：{type(exc).__name__}: {exc}")
    raise ValueError(f"{label} 不是 UTF-8 文本 BLK，也不是当前版本可解析的原生 BLK")


def read_mod_package(raw_path: str, base_infos: dict[str, dict], raw_catalog_units: dict,
                     editor=None, decoder=None, in_country: bool = False) -> dict:
    """读取并校验 MOD。

    参数：
      raw_path: 用户填写的 MOD 文件夹、zip（或 mod.json）路径；
      base_infos: 游戏本体载具信息表（studio.vehicles() 的 id -> item）；
      raw_catalog_units: data/unit-catalog.json 的 units 原始字典（校验分体/存在性）；
      editor: Editor（用于读取未写 nativeFile 的基型单位 BLK）；
      decoder: WopDecoder（可选，用于解码二进制 native BLK）；
      in_country: True 时按基型所属国家并入普通载具列表（自动读取 Mod 文件夹用），
                  否则放入「其他载具」。

    返回 {"ok": bool, ...}；成功时包含 mod 元信息、vehicles、unit_texts、weapons。
    """
    notes: list[str] = []
    source, err, note = _resolve_source(raw_path)
    if err:
        return {"ok": False, "error": err}
    if note:
        notes.append(note)
    assert source is not None
    pkg = None
    try:
        pkg = _Package(source)
        if pkg.archive is not None:
            if not pkg.exists("mod.json"):
                hint = _zip_wrapped_hint(source)
                return {"ok": False, "error": hint or "不是有效的 MOD：ZIP 压缩包顶层没有 mod.json。"}
        elif not (source / "mod.json").is_file():
            return {"ok": False, "error": "不是有效的 MOD：文件夹顶层没有 mod.json。"}

        doc = pkg.json("mod.json")
        if not isinstance(doc, dict):
            raise ValueError("mod.json 顶层必须是 JSON 对象")
        if doc.get("apiVersion") != API:
            raise ValueError(f"不支持的模组 API 版本（当前为 API {API}）")
        mod_id = doc.get("id")
        if not isinstance(mod_id, str) or not ID_RE.fullmatch(mod_id):
            raise ValueError("mod.json 的 id 必须是 2–48 位小写字母、数字或下划线，且字母开头")
        version = doc.get("version")
        if not isinstance(version, str) or not version or len(version) > 40:
            raise ValueError("mod.json 缺少版本号（version 必须是非空字符串）")
        deps = doc.get("dependencies", [])
        if not isinstance(deps, list) or any(not isinstance(d, str) or not ID_RE.fullmatch(d) for d in deps) \
                or len(set(deps)) != len(deps):
            raise ValueError("dependencies 必须是不重复的模组 id 列表")
        mod_name = str(doc.get("name") or mod_id)[:100]
        description = str(doc.get("description") or "")[:1000]

        # ---- 模组自带的武器等原生文件（gamedata/weapons/mod_<id>/...） ----
        weapons: list[dict] = []
        assets = doc.get("nativeFiles", [])
        if not isinstance(assets, list) or len(assets) > 256:
            raise ValueError("nativeFiles 必须是数组（最多 256 项）")
        for asset in assets:
            try:
                if not isinstance(asset, dict):
                    raise ValueError("条目必须是对象")
                src_rel = safe_relative(asset.get("source"), "nativeFiles.source")
                target = safe_relative(asset.get("target"), "nativeFiles.target")
                prefix = f"gamedata/weapons/mod_{mod_id}/"
                if not target.startswith(prefix) or target != target.lower() or not target.endswith(".blk"):
                    raise ValueError(f"原生文件必须位于 gamedata/weapons/mod_{mod_id}/ 下并使用小写 .blk 路径")
                raw = pkg.read(src_rel)
                text = _decode_blk(raw, src_rel, decoder)
                weapons.append({"file": Path(target).name, "target": target, "source": src_rel, "text": text})
            except Exception as exc:
                notes.append(f"警告：跳过 nativeFiles 项：{exc}")

        # ---- vehicles.json ----
        variants = []
        if "vehicles" in doc:
            vfile = safe_relative(doc.get("vehicles"), "vehicles")
            variants = pkg.json(vfile)
            if not isinstance(variants, list) or len(variants) > 256:
                raise ValueError("vehicles.json 必须是载具条目数组（最多 256 台）")
            if not variants:
                raise ValueError("这是有效的 MOD 包，但 vehicles.json 里没有载具，无法加入「其他载具」。")

        vehicles: list[dict] = []
        unit_texts: dict[str, str] = {}
        warnings: list[str] = []
        for idx, variant in enumerate(variants):
            label = f"载具条目 #{idx + 1}"
            try:
                if not isinstance(variant, dict):
                    raise ValueError("载具条目必须是 JSON 对象")
                uid = variant.get("id")
                if not isinstance(uid, str) or not ID_RE.fullmatch(uid):
                    raise ValueError("载具 id 必须是 2–48 位小写字母、数字或下划线")
                if not uid.startswith(f"mod_{mod_id}_"):
                    raise ValueError(f"载具 id 必须以 mod_{mod_id}_ 开头")
                label = uid
                base = variant.get("base")
                if not isinstance(base, str) or base not in raw_catalog_units:
                    raise ValueError(f"基型 base 不在本机游戏载具目录中：{base!r}")
                raw_base = raw_catalog_units.get(base) or {}
                if raw_base.get("masterUnit") or raw_base.get("slaveUnits"):
                    raise ValueError(f"base 必须是独立的非分体载具：{base}")
                extra = set(variant) - ALLOWED_VARIANT_KEYS
                if extra:
                    raise ValueError("未知载具字段：" + ", ".join(sorted(extra)))
                # 0.9.5 / 0.9.5+ 扩展字段：轻量类型校验后保留，供再次导出时按目标版本白名单写回
                extra_fields: dict = {}
                for key in EXTRA_VARIANT_KEYS:
                    if key not in variant:
                        continue
                    val = variant[key]
                    if key == "country":
                        if not isinstance(val, str) or not re.fullmatch(r"[a-z0-9_]{1,64}", val):
                            raise ValueError("country 必须是国家 id 字符串（如 country_china）")
                    elif key in ("gold", "previousRankRequired"):
                        hi = 9 if key == "previousRankRequired" else 100000000
                        if type(val) is not int or val < 0 or val > hi:
                            raise ValueError(f"{key} 必须是 0～{hi} 的整数")
                    elif key == "newReleaseBadge":
                        if not isinstance(val, bool):
                            raise ValueError("newReleaseBadge 必须是 true/false")
                    elif key in _UNIT_REF_EXTRA:
                        if not isinstance(val, str) or len(val) > 80:
                            raise ValueError(f"{key} 必须是载具 id 字符串")
                        if val and val not in raw_catalog_units and not val.startswith("mod_"):
                            raise ValueError(f"{key} 引用的载具不在本机载具目录中：{val!r}")
                    elif key in _PLAIN_STR_EXTRA:
                        if not isinstance(val, str) or len(val) > 120:
                            raise ValueError(f"{key} 必须是长度不超过 120 的字符串")
                    else:
                        # 其余 0.9.5+ 字段（模块/改装/图标参数等）只要求是合法 JSON 值
                        try:
                            json.dumps(val, ensure_ascii=False)
                        except (TypeError, ValueError):
                            raise ValueError(f"{key} 不是合法的 JSON 值")
                    extra_fields[key] = val
                base_info = base_infos.get(base)
                if not base_info:
                    raise ValueError(f"游戏本体载具信息里找不到基型：{base}")
                group = base_info.get("group") or ""
                if group not in FAMILY_BY_GROUP:
                    raise ValueError(f"当前工坊不支持这种载具类型：{group or '未知'}")
                # 数值校验同游戏 mod_loader
                rank = variant.get("rank", base_info.get("rank", 1))
                if type(rank) is not int or rank < 1 or rank > 9:
                    raise ValueError("rank 必须是 1～9 的整数")
                br = variant.get("battleRating", base_info.get("br", 1.0))
                if type(br) not in (int, float) or not math.isfinite(br) or br < 1 or br > 15:
                    raise ValueError("battleRating 必须是 1.0～15.0 的数字")
                for key in ("silver", "research"):
                    if key in variant:
                        val = variant[key]
                        if type(val) is not int or val < 0 or val > 100000000:
                            raise ValueError(f"{key} 必须是 0～100000000 的整数")
                display = str(variant.get("displayName") or uid)[:100]

                native_file = ""
                if "nativeFile" in variant:
                    native_file = safe_relative(variant.get("nativeFile"), "nativeFile")
                    text = _decode_blk(pkg.read(native_file), native_file, decoder)
                else:
                    if editor is None:
                        raise ValueError("缺少编辑器，无法读取基型 BLK")
                    text = editor.unit_text(base)

                info = copy.deepcopy(base_info)
                if in_country:
                    country = str(extra_fields.get("country") or base_info.get("country") or "country_other")
                    country_label = (base_info.get("countryLabel") if country == base_info.get("country")
                                     else COUNTRY_ZH.get(country, country))
                else:
                    country, country_label = "country_other", "其他载具"
                info.update({
                    "id": uid,
                    "name": display,
                    "displayName": display,
                    "rank": rank,
                    "br": br,
                    "country": country,
                    "countryLabel": country_label,
                    "isMod": not in_country,
                    "isAutoMod": in_country,
                    "modId": mod_id,
                    "modName": mod_name,
                    "modVersion": version,
                    "modPath": str(source),
                    "base": base,
                    "baseName": base_info.get("name") or base,
                    "nativeFile": native_file,
                    "hasNativeBlk": bool("nativeFile" in variant),
                    "sourceGroup": group,
                    "sourceGroupLabel": base_info.get("groupLabel") or "",
                })
                if extra_fields:
                    info["modFields"] = extra_fields
                # 保留 group/groupLabel/classLabel 供原有编辑页判断类型与显示
                vehicles.append(info)
                unit_texts[uid] = text
            except Exception as exc:
                warnings.append(f"{label}：{exc}")

        if not vehicles:
            detail = ("；".join(warnings[:5])) if warnings else ""
            if not variants:
                return {"ok": False, "error": "这个 MOD 不包含新增载具（可能是只修改机制/收益规则的模组），无法加入「其他载具」。"}
            return {"ok": False, "error": "MOD 包里没有可读取的载具：" + (detail or "vehicles.json 为空")}

        meta = {
            "id": mod_id, "name": mod_name, "version": version, "description": description,
            "path": str(source), "sourceType": pkg.kind, "dependencies": deps,
            "vehicleCount": len(vehicles), "warnings": warnings + [n for n in notes if n.startswith("警告")],
            "notes": notes,
            "nativeFiles": [{"file": w["file"], "target": w["target"], "source": w["source"]} for w in weapons],
        }
        return {"ok": True, "mod": meta, "vehicles": vehicles, "unitTexts": unit_texts,
                "weapons": weapons, "warnings": meta["warnings"], "notes": notes}
    except (ValueError, OSError, KeyError, TypeError, zipfile.BadZipFile, UnicodeError) as exc:
        return {"ok": False, "error": f"不是有效的 MOD 文件：{exc}"}
    finally:
        if pkg is not None:
            pkg.close()