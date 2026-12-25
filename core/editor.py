# -*- coding: utf-8 -*-
"""编辑层：读取离线版单位 BLK、提取可编辑项与游戏组件预设、生成 WOP API 1 模组。"""
from __future__ import annotations

import copy
import csv
import io
import json
import os
import re
import shutil
import sys
import threading
import time
from pathlib import Path

from . import blktext

APP_ROOT = Path(__file__).resolve().parents[1]

COUNTRY_ORDER = ["country_usa", "country_germany", "country_ussr", "country_britain", "country_japan",
                 "country_china", "country_italy", "country_france", "country_sweden", "country_israel"]
COUNTRY_ZH = {
    "country_usa": "美国", "country_germany": "德国", "country_ussr": "苏联", "country_britain": "英国",
    "country_japan": "日本", "country_china": "中国", "country_italy": "意大利", "country_france": "法国",
    "country_sweden": "瑞典", "country_israel": "以色列", "country_other": "其他",
}
GROUP_ORDER = ["army", "aviation", "helicopters", "ships", "boats"]
GROUP_ZH = {"army": "陆军", "aviation": "空军", "helicopters": "直升机", "ships": "海军", "boats": "近岸舰艇"}

ERA_LABEL = {
    "ERA_K_I": "接触-1（Kontakt-1）",
    "ERA_K_V": "接触-5（Kontakt-5）",
    "ERA_Relict": "化石（Relict）",
    "ERA_K_I_modern": "接触-1 改进型",
    "ERA_FY_4": "FY-4 反应装甲",
}

ERA_DONORS = ["ussr_t_72b", "ussr_t_90a", "ussr_t_80bvm", "ussr_t_80u", "ussr_t_80uk",
              "ussr_t_72b3", "ussr_t_64b", "ussr_t_55amd", "ussr_bmp_2m", "ussr_t_72av_turms-t"]
SOUND_DONORS = ["us_m2a4", "germ_leopard_2a4", "ussr_t_80u", "ussr_t_72b", "ussr_t_90a",
                "germ_leopard_2a5", "uk_challenger_2", "us_m1a1_abrams", "cn_ztz_99a", "jp_type_10"]
SOUND_FIELDS = ["EngineName", "TrackSoundName", "TrackSoundPath", "TrackSoundNameCockpit",
                "turret_turn", "gun_turn", "EngineNameAi"]

ZW = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u200e\u200f\u2060\ufeff"), None)
CLASS_ZH = {
    "tank": "坦克", "light_tank": "轻型坦克", "medium_tank": "中型坦克", "heavy_tank": "重型坦克",
    "spaa": "自行防空炮", "SPAA": "自行防空炮", "tank_destroyer": "坦克歼击车",
    "light_tank_destroyer": "轻型坦克歼击车", "heavy_tank_destroyer": "重型坦克歼击车",
    "assault_tank": "突击炮", "ifv": "步兵战车", "apc": "装甲运兵车", "armored_car": "装甲车",
    "truck": "卡车", "car": "车辆", "fighter": "战斗机", "attacker": "攻击机", "bomber": "轰炸机",
    "strike_fighter": "战斗轰炸机", "interceptor": "截击机", "helicopter": "直升机",
    "attack_helicopter": "武装直升机", "utility_helicopter": "通用直升机", "destroyer": "驱逐舰",
    "cruiser": "巡洋舰", "battleship": "战列舰", "frigate": "护卫舰", "boat": "鱼雷艇",
    "torpedo_boat": "鱼雷艇", "submarine": "潜艇", "gun_boat": "炮艇", "barge": "驳船",
}


def clean(s: str) -> str:
    return re.sub(r"[ \t]+", " ", (s or "").translate(ZW)).strip()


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


class WopDecoder:
    """使用随客户端附带的开源 blk-tool / vromfs-tool 解码原生二进制 BLK 为文本。"""

    def __init__(self, game_dir: Path):
        self.game_dir = Path(game_dir)
        self._archive = None
        self._lock = threading.RLock()
        self._mods = None
        self._archive_ok = None
        self._sync = threading.RLock()

    def _ensure(self):
        if self._mods is not None:
            return
        wop_src = APP_ROOT / "vendor" / "wop" / "src"
        if str(wop_src) not in sys.path:
            sys.path.insert(0, str(wop_src))
        import construct as _ct  # noqa: F401
        _patch_construct()
        from vromfs.bin import BinFile
        from vromfs.vromfs import VromfsFile
        from blk.binary import (BlkType, compose_partial_fat, compose_partial_fat_zst,
                                compose_partial_slim, compose_partial_slim_zst)
        from blk.text import serialize
        self._VromfsFile, self._BinFile, self._serialize = VromfsFile, BinFile, serialize
        self._BlkType = BlkType
        self._composers = (compose_partial_fat, compose_partial_fat_zst,
                           compose_partial_slim, compose_partial_slim_zst)
        self._mods = True
        self._sync = threading.Lock()

    def _new_archive(self):
        self._ensure()
        p = self.game_dir / "work" / "backups" / "aces-original.vromfs.bin"
        if not p.is_file():
            p = self.game_dir / "client" / "aces.vromfs.bin"
        return self._VromfsFile(self._BinFile(p))

    def decode(self, raw: bytes) -> str:
        self._ensure()
        with self._sync:
            kind = self._BlkType.from_byte(raw[:1])
            stream = io.BytesIO(raw[1:])
            if kind == self._BlkType.FAT:
                node = self._composers[0](stream)
            elif kind == self._BlkType.FAT_ZST:
                node = self._composers[1](stream, self._new_archive().dctx)
            elif kind == self._BlkType.SLIM:
                node = self._composers[2](self._new_archive().nm, stream)
            else:
                archive = self._new_archive()
                node = self._composers[3](archive.nm, stream, archive.dctx)
            out = io.StringIO()
            self._serialize(node, out, check_cycle=True)
            return out.getvalue()

    def decode_rel(self, rel: str) -> str:
        rel = rel.replace("\\", "/").lower()
        cands = [
            self.game_dir / "work" / "patches" / "aces.vromfs.bin" / "gamedata" / rel,
            self.game_dir / "work" / "extracted" / "aces.vromfs.bin" / "gamedata" / rel,
        ]
        for p in cands:
            if p.is_file():
                raw = p.read_bytes()
                head = raw[:1]
                if head and head[0] <= 0x05:  # 二进制 typed BLK（首字节为类型标记）
                    with self._sync:
                        return self.decode(raw)
                try:
                    txt = raw.decode("utf-8")
                    if '"' in txt[:200] or txt.lstrip().startswith(("{", '"')):
                        return txt
                except Exception:
                    pass
                with self._sync:
                    return self.decode(raw)
        raise FileNotFoundError(f"找不到原生文件：{rel}")


class Editor:
    def __init__(self, game_dir: Path, cache_dir: Path, studio=None):
        self.game_dir = Path(game_dir)
        self.cache_dir = Path(cache_dir)
        self.studio = studio
        self.decoder = WopDecoder(self.game_dir)
        self._names = None
        self._catalog = None
        self._weapon_cat = None
        self._weapon_meta: dict[str, dict] = {}
        self._era_presets = None
        self._sound_presets = None
        self._unit_text_cache: dict[str, str] = {}
        # 外部 MOD 载具：unit id -> {info, mod, text, base}；MOD 自带武器 BLK：小写文件名/路径 -> 文本
        self._mod_units: dict[str, dict] = {}
        self._mod_weapons: dict[str, str] = {}
        self._mod_weapon_files: dict[str, str] = {}
        self._mod_assets_by_mod: dict[str, list[dict]] = {}
        self._lock = threading.RLock()
        self.decoded_dir = self.cache_dir / "blk"
        self.decoded_dir.mkdir(parents=True, exist_ok=True)

    # ---------------- 名称与目录 ----------------
    def _load_names(self):
        if self._names is not None:
            return self._names
        shop, cls = {}, {}
        path = self.game_dir / "work" / "steam-26109-sync-8fbf77fe" / "localization" / "lang.vromfs.bin" / "lang" / "units.csv"
        if not path.is_file():
            path = APP_ROOT / "vendor" / "loc" / "units.csv"
        if path.is_file():
            with path.open("r", encoding="utf-8", errors="replace", newline="") as f:
                for row in csv.reader(f, delimiter=";"):
                    if len(row) < 11 or not row[0]:
                        continue
                    uid, zh = row[0].strip(), clean(row[10])
                    if not zh:
                        continue
                    if uid.endswith("_shop"):
                        shop[uid[:-5]] = zh
                    elif uid.endswith("_2"):
                        cls[uid[:-2]] = zh
        self._names = (shop, cls)
        return self._names

    def vehicle_list(self, raw_units: dict) -> list[dict]:
        shop, cls = self._load_names()
        out = []
        for uid, u in raw_units.items():
            className = u.get("class", "")
            group = u.get("shopGroup", "")
            if className in ("exp_human", "human") or not group:
                continue
            name = shop.get(uid) or shop.get(uid.replace("_shop", "")) or uid
            cl = cls.get(uid) if group == "army" else None
            if not cl:
                raw_cls = className.replace("exp_", "")
                cl = CLASS_ZH.get(raw_cls, raw_cls.replace("_", " "))
            out.append({
                "id": uid,
                "name": name,
                "classLabel": cl,
                "country": u.get("country", ""),
                "countryLabel": COUNTRY_ZH.get(u.get("country", ""), u.get("country", "")),
                "group": group,
                "groupLabel": GROUP_ZH.get(u.get("shopGroup", ""), u.get("shopGroup", "")),
                "className": u.get("class", ""),
                "rank": u.get("rank", 0),
                "br": u.get("battleRating", 0),
            })
        out.sort(key=lambda v: (COUNTRY_ORDER.index(v["country"]) if v["country"] in COUNTRY_ORDER else 99,
                                GROUP_ORDER.index(v["group"]) if v["group"] in GROUP_ORDER else 99,
                                float(v["br"] or 0), int(v["rank"] or 0), v["name"]))
        return out

    # ---------------- 外部 MOD 载具注册 ----------------
    def register_mod(self, mod_meta: dict, vehicles: list[dict], unit_texts: dict[str, str],
                     weapons: list[dict]) -> None:
        """登记从他人 MOD 读取的载具与武器 BLK（只读覆盖，不改动游戏原文件）。"""
        with self._lock:
            for v in vehicles or []:
                uid = v["id"]
                self._mod_units[uid] = {"info": v, "mod": mod_meta, "text": unit_texts[uid],
                                        "base": v.get("base") or ""}
            old_ids = [k for k, e in self._mod_units.items() if e["mod"].get("id") == mod_meta.get("id")
                       and k not in set(unit_texts.keys())]
            for k in old_ids:
                self._mod_units.pop(k, None)
            for w in weapons or []:
                fn = Path(w["file"]).name
                text = w["text"]
                self._mod_weapons[fn.lower()] = text
                self._mod_weapon_files[fn.lower()] = fn
                target = (w.get("target") or "").replace("\\", "/").lower()
                if target:
                    self._mod_weapons[target] = text
                self._weapon_meta.pop(fn, None)
            if weapons:
                self._mod_assets_by_mod[mod_meta.get("id", "")] = list(weapons)
                self._weapon_cat = None

    def mod_unit_info(self, unit: str) -> dict | None:
        e = self._mod_units.get(unit)
        return e["info"] if e else None

    def mod_vehicles(self) -> list[dict]:
        return [e["info"] for e in self._mod_units.values()]

    def mod_base(self, unit: str) -> str | None:
        e = self._mod_units.get(unit)
        return e.get("base") if e else None

    # ---------------- 单位 BLK 读取 ----------------
    def unit_family(self, unit: str) -> str:
        e = self._mod_units.get(unit)
        if e is not None:
            fam = {"army": "tankmodels", "aviation": "flightmodels", "helicopters": "flightmodels",
                   "boats": "ships", "ships": "ships"}.get(e["info"].get("group", ""))
            if fam:
                return fam
            unit = e.get("base") or unit
        if self.studio is not None:
            for v in self.studio.vehicles():
                if v["id"] == unit:
                    return {"army": "tankmodels", "aviation": "flightmodels", "helicopters": "flightmodels",
                            "boats": "ships", "ships": "ships"}.get(v.get("group", ""), "tankmodels")
        raise KeyError(f"未知载具：{unit}")

    def decode_text(self, rel: str, cache_file: Path) -> str:
        """通过独立子进程解码（底层解析库同进程第二次调用会卡死），并落盘缓存。"""
        mod_txt = self._mod_weapon_text(rel)
        if mod_txt is not None:
            return mod_txt
        if cache_file.is_file():
            return cache_file.read_text("utf-8")
        import subprocess
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        if getattr(sys, "frozen", False):
            cmd = [sys.executable, "--decode-blk", rel, str(cache_file), str(self.game_dir)]
        else:
            cmd = [sys.executable, str(APP_ROOT / "app.py"), "--decode-blk", rel, str(cache_file), str(self.game_dir)]
        r = subprocess.run(cmd, capture_output=True, timeout=120)
        if r.returncode != 0 or not cache_file.is_file():
            msg = (r.stderr or r.stdout or b"").decode("utf-8", "replace")[-500:]
            raise RuntimeError(f"解码失败：{rel} {msg}")
        return cache_file.read_text("utf-8")

    def _mod_weapon_text(self, rel: str) -> str | None:
        if not self._mod_weapons:
            return None
        norm = str(rel or "").replace("\\", "/").lower()
        if norm in self._mod_weapons:
            return self._mod_weapons[norm]
        fn = Path(norm).name
        return self._mod_weapons.get(fn)

    def unit_text(self, unit: str) -> str:
        with self._lock:
            e = self._mod_units.get(unit)
            if e is not None:
                return e["text"]
            if unit in self._unit_text_cache:
                return self._unit_text_cache[unit]
            cf = self.decoded_dir / f"{unit}.blk.txt"
            if not cf.is_file():
                fam = self.unit_family(unit)
                s = self.decode_text(f"units/{fam}/{unit}.blk", cf)
            else:
                s = cf.read_text("utf-8")
            self._unit_text_cache[unit] = s
            return s

    # ---------------- 武器库 ----------------
    def weapon_dir(self) -> Path:
        return self.game_dir / "work" / "patches" / "aces.vromfs.bin" / "gamedata" / "weapons" / "groundModels_weapons"

    def weapon_catalog(self) -> dict:
        if self._weapon_cat is not None:
            return self._weapon_cat
        main, mg = [], []
        d = self.weapon_dir()
        if d.is_dir():
            for p in sorted(d.glob("*.blk")):
                fn = p.name
                if fn.lower().startswith("dummy_"):
                    continue
                stem = p.stem
                m = re.match(r"^(\d+(?:_\d+)?)mm", stem)
                cal = (m.group(1).replace("_", ".") + "mm") if m else ""
                title = re.sub(r"_(user_)?(cannon|machinegun)(_for_.*)?$", "", stem)
                title = title.replace("_", " ").strip()
                item = {"id": fn, "title": title, "caliber": cal,
                        "label": (cal + " · " if cal else "") + title}
                if "machinegun" in fn:
                    mg.append(item)
                elif "cannon" in fn:
                    main.append(item)
        main.sort(key=lambda x: (float(re.sub(r"[^0-9.]", "", x["caliber"]) or 0), x["label"]))
        mg.sort(key=lambda x: (x["caliber"], x["label"]))
        calibers = sorted({x["caliber"] for x in main if x["caliber"]},
                          key=lambda c: float(re.sub(r"[^0-9.]", "", c) or 0))
        self._weapon_cat = {"main": main, "mg": mg, "calibers": calibers}
        return self._weapon_cat

    def weapon_meta(self, filename: str) -> dict:
        filename = Path(filename).name
        if filename in self._weapon_meta:
            return self._weapon_meta[filename]
        meta = {"file": filename}
        is_mod_weapon = filename.lower() in self._mod_weapon_files
        try:
            cf = self.cache_dir / "weapons" / (filename + ".json")
            if not is_mod_weapon and cf.is_file():
                try:
                    meta = json.loads(cf.read_text("utf-8"))
                    if meta.get("metaVersion") == 3:
                        self._weapon_meta[filename] = meta
                        return meta
                except Exception:
                    pass
            txt_file = self.cache_dir / "weapon_txt" / (filename + ".txt")
            text = self.decode_text(f"weapons/groundModels_weapons/{filename}", txt_file)
            root = blktext.parse(text)
            cals = []

            def walk(n):
                for c in n.children:
                    if c.is_block:
                        walk(c)
                    elif c.key == "caliber":
                        try:
                            v = float(c.raw)
                            if 0 < v <= 0.5:
                                cals.append(v * 1000)
                        except Exception:
                            pass
            walk(root)
            try:
                top_cal = float(root.get("caliber"))
                if 0 < top_cal <= 0.5:
                    cals.append(top_cal * 1000)
            except Exception:
                pass
            m = re.match(r"^(\d+(?:_\d+)?)mm", filename)
            mm = 0
            if m:
                mm = float(m.group(1).replace("_", "."))
            if not mm and cals:
                mm = max(cals)
            if not mm:
                mm = max(cals) if cals else 0
            meta = {
                "file": filename,
                "metaVersion": 3,
                "caliberMm": round(mm, 2) if mm else None,
                "sound": (root.get("sound") or "").strip('"') or None,
                "soundPath": (root.get("sound_path") or "").strip('"') or None,
                "soundInside": (root.get("sound_inside") or "").strip('"') or None,
                "fxType": (root.get("fxType") or "").strip('"') or None,
                "shotFreq": (root.get("shotFreq") or "").strip('"') or None,
            }
            if not is_mod_weapon:
                cf.parent.mkdir(parents=True, exist_ok=True)
                cf.write_text(json.dumps(meta, ensure_ascii=False), "utf-8")
        except Exception as e:
            meta["error"] = f"{type(e).__name__}: {e}"
        self._weapon_meta[filename] = meta
        return meta

    def unit_weapons(self, unit: str) -> dict:
        """返回载具 commonWeapons 的武器摘要；导弹发射架附带已解析的导弹弹药。"""
        from . import ammo
        root = blktext.parse(self.unit_text(unit))
        cw = root.first_block("commonWeapons")
        out = []
        if cw is not None:
            for w in cw.blocks("Weapon"):
                blk = (w.get("blk") or "").strip('"')
                fn = Path(blk).name
                if not fn or fn.lower().startswith("dummy_"):
                    continue
                low = fn.lower()
                is_missile = any(k in low for k in ("missile", "atgm", "_agm_")) or (
                    "launcher" in low and not any(k in low for k in ("smoke", "grenade", "flare", "countermeasure", "_aps"))
                )
                entry = {
                    "file": fn, "blk": blk, "trigger": (w.get("trigger") or "").strip('"'),
                    "triggerGroup": (w.get("triggerGroup") or "").strip('"'),
                    "bullets": w.get("bullets"),
                    "isMissile": bool(is_missile),
                    "meta": self.weapon_meta(fn),
                }
                if is_missile:
                    try:
                        res = ammo.get_shells_file(self, unit, fn)
                        shells = res.get("shells") or []
                        entry["shells"] = shells
                        first = shells[0] if shells else None
                        entry["label"] = (first.get("name") if first else "") or re.sub(r"^\d+(?:_\d+)?mm_?", "", Path(fn).stem).replace("_", " ")
                        entry["bullets"] = w.get("bullets") or (len(shells) or 0)
                    except Exception as e:
                        entry["shells"] = []
                        entry["label"] = Path(fn).stem
                        entry["error"] = f"{type(e).__name__}: {e}"
                out.append(entry)
        return {"ok": True, "unit": unit, "weapons": out}

    # ---------------- ERA / 音效预设库 ----------------
    def era_presets(self) -> dict:
        if self._era_presets is not None:
            return self._era_presets
        cf = self.cache_dir / "era_presets.json"
        if cf.is_file():
            try:
                self._era_presets = json.loads(cf.read_text("utf-8"))
                return self._era_presets
            except Exception:
                pass
        presets = {}
        for u in ERA_DONORS:
            try:
                root = blktext.parse(self.unit_text(u))
            except Exception:
                continue
            dp = root.first_block("DamageParts")
            if dp is None:
                continue
            for node in self._armor_nodes(dp):
                if not node["isEra"]:
                    continue
                fields = node["scalars"]
                cls = fields.get("armorClass", (None, ""))[1].strip('"')
                if not cls or not cls.startswith("ERA") or cls in presets:
                    continue
                presets[cls] = {"class": cls, "label": ERA_LABEL.get(cls, cls), "from": u,
                                "fields": {k: {"typ": v[0], "raw": v[1]} for k, v in fields.items()}}
        if presets:
            cf.write_text(json.dumps(presets, ensure_ascii=False), "utf-8")
        self._era_presets = presets
        return presets

    @staticmethod
    def _num_raw(raw):
        try:
            return float(str(raw).strip().strip('"'))
        except Exception:
            return None

    def era_protection(self, unit: str) -> dict:
        """从该载具原生 DamageParts 读取各 ERA 段的真实防护（动能/化学等效与耐久）。"""
        try:
            root = blktext.parse(self.unit_text(unit))
        except Exception:
            return {}
        dp = root.first_block("DamageParts")
        if dp is None:
            return {}
        out = {}
        for node in self._armor_nodes(dp):
            if not node.get("isEra"):
                continue
            sc = node.get("scalars") or {}
            cls = str((sc.get("armorClass") or (None, ""))[1]).strip().strip('"')
            if not cls.startswith("ERA"):
                continue
            kin = self._num_raw((sc.get("kineticProtectionEquivalent") or (None, None))[1])
            cum = self._num_raw((sc.get("cumulativeProtectionEquivalent") or (None, None))[1])
            hp = self._num_raw((sc.get("hp") or (None, None))[1])
            if kin is None and cum is None:
                continue
            out.setdefault(cls, []).append({
                "class": cls, "label": ERA_LABEL.get(cls, cls),
                "path": node["path"], "name": node["name"],
                "kinetic": kin, "cumulative": cum, "hp": hp,
            })
        # 每个类挑一条“全车主段”方便前端概览，完整列表保留在 segments
        for cls, segs in out.items():
            def score(s):
                p = s["path"].lower()
                sc = 0
                if "hull_front" in p or p.endswith("/era_hull"):
                    sc += 6
                elif "turret_front" in p or p.endswith("/era_turret"):
                    sc += 5
                if "side_bag" in p or "side_box" in p:
                    sc -= 2
                return (sc, (s.get("cumulative") or 0), (s.get("kinetic") or 0))
            segs.sort(key=score, reverse=True)
        return out

    def era_profile_for(self, unit: str, era_class: str, zone: str = "", segment: str = ""):
        """按实物型号（可选）与贴点方位挑选本车该型 ERA 的真实段（找不到返回 None）。"""
        segs = (self.era_protection(unit) or {}).get(era_class) or []
        if not segs:
            return None
        seg_key = str(segment or "").strip().lower()
        if seg_key:
            # 已知实物模块对应的 DamageParts 段（如 Relikt 侧裙软包 → relict_era_hull_side_bag）
            exact = [s for s in segs
                     if s["path"].lower().endswith("/" + seg_key)
                     or str(s.get("name") or "").lower() == seg_key]
            if exact:
                return exact[0]
        zone = str(zone or "")
        want_turret = zone.startswith("turret_")
        part = zone.split("_", 1)[1] if "_" in zone else ""

        def score(s):
            p = s["path"].lower()
            sc = 0
            if want_turret and "turret" in p:
                sc += 6
            if (not want_turret) and ("hull" in p or "body" in p):
                sc += 6
            if part and part in p:
                sc += 3
            if p.endswith(("/era_hull_front", "/era_hull", "/era_turret_front", "/era_turret")):
                sc += 2
            if "side_bag" in p or "side_box" in p:
                sc -= 1
            return (sc, s.get("cumulative") or 0.0, s.get("kinetic") or 0.0)

        return sorted(segs, key=score, reverse=True)[0]

    def sound_presets(self) -> dict:
        if self._sound_presets is not None:
            return self._sound_presets
        cf = self.cache_dir / "sound_presets.json"
        if cf.is_file():
            try:
                self._sound_presets = json.loads(cf.read_text("utf-8"))
                return self._sound_presets
            except Exception:
                pass
        out = {k: [] for k in SOUND_FIELDS}
        for u in SOUND_DONORS:
            try:
                root = blktext.parse(self.unit_text(u))
            except Exception:
                continue
            snd = root.first_block("sound")
            if snd is None:
                continue
            for k in SOUND_FIELDS:
                v = snd.get(k)
                if v and v not in out[k]:
                    out[k].append(v)
        for k in out:
            out[k] = sorted(out[k])
        cf.write_text(json.dumps(out, ensure_ascii=False), "utf-8")
        self._sound_presets = out
        return out

    # ---------------- 装甲段解析 ----------------
    @staticmethod
    def _armor_nodes(dp):
        res = []

        def visit(block, prefix, chain):
            for ch in block.children:
                if not ch.is_block or ch.key == "__raw__":
                    continue
                scalars = {}
                has = False
                cls_raw = ""
                for c in ch.children:
                    if not c.is_block and c.key == "armorClass":
                        cls_raw = str(c.raw or "").strip().strip('"')
                        break
                name_or_class_era = ("era" in ch.key.lower()) or ("era" in cls_raw.lower())
                for c in ch.children:
                    if not c.is_block and c.key in ("armorClass", "armorThickness", "hp", "genericDamageMult",
                                                    "cumulativeDamageMult", "kineticProtectionEquivalent",
                                                    "cumulativeProtectionEquivalent", "genericEffectiveThicknessMax",
                                                    "cumulativeEffectiveThicknessMax", "armorQuality",
                                                    "genericArmorQuality", "cumulativeArmorQuality",
                                                    "stopChanceOnDeadPart", "armorThrough", "fireProtectionHp"):
                        # 名字里没有 era、但 armorClass 是 ERA_* 的段（如玩家 MOD 的 body_01_side_dm）也要保留防护字段
                        if c.key in ("armorClass", "armorThickness", "hp") or name_or_class_era:
                            scalars[c.key] = (c.typ, c.raw)
                            has = True
                has_armor = "armorThickness" in scalars or "armorClass" in scalars
                is_era = ("era" in ch.key.lower()) or cls_raw.startswith("ERA")
                internal = len(chain) == 1 and ch.key in ("ammo", "fuel", "engines", "engine", "tank_crew", "chassis", "optics", "radio", "transmission")
                if ((has and has_armor) or is_era) and not internal:
                    path = "/".join(chain + [ch.key])
                    res.append({
                        "path": path,
                        "name": ch.key,
                        "isEra": is_era,
                        "scalars": scalars,
                        "hasChildren": any(c.is_block for c in ch.children),
                    })
                if len(chain) < 3 and ch.key not in ("optics", "chassis", "ammo", "tank_crew", "fuel", "engines", "engine"):
                    visit(ch, prefix, chain + [ch.key])

        visit(dp, "DamageParts", ["DamageParts"])
        # 去重
        seen, uniq = set(), []
        for r in res:
            if r["path"] not in seen:
                seen.add(r["path"])
                uniq.append(r)
        return uniq

    # ---------------- 模块化组件：DamageParts 全量部件表 ----------------
    def damage_parts(self, unit: str) -> dict:
        """展开 DamageParts 所有部件（含内部模块），继承父级装甲/HP 字段，用于组件视图信息卡。"""
        if self.studio is None:
            return {"ok": False, "error": "未找到离线版游戏目录"}
        txt = self.unit_text(unit)
        root = blktext.parse(txt)
        dp = root.first_block("DamageParts")
        if dp is None:
            return {"ok": False, "error": "该载具没有 DamageParts"}
        keys = ("armorThickness", "armorClass", "armorQuality", "genericArmorQuality",
                "cumulativeArmorQuality", "genericEffectiveThicknessMax",
                "armorEffectiveThicknessMax", "kineticProtectionEquivalent",
                "cumulativeProtectionEquivalent", "hp", "fireProtectionHp", "variableThickness")

        def own_fields(block):
            f = {}
            for c in block.children:
                if not c.is_block and c.key in keys:
                    f[c.key] = c.raw.strip('"') if c.typ == "t" else c.raw
            return f

        parts = []
        seen = set()

        def visit(block, chain, inherited, depth):
            for ch in block.children:
                if not ch.is_block or ch.key == "__raw__":
                    continue
                own = own_fields(ch)
                fields = dict(inherited)
                fields.update(own)
                path = "/".join(chain + [ch.key])
                if path not in seen:
                    seen.add(path)
                    parts.append({
                        "path": path, "name": ch.key, "leaf": ch.key,
                        "group": chain[-1] if len(chain) > 1 else "DamageParts",
                        "fields": fields, "own": own,
                    })
                if depth < 5:
                    visit(ch, chain + [ch.key], fields, depth + 1)

        root_inherited = own_fields(dp)
        visit(dp, ["DamageParts"], root_inherited, 1)
        return {"ok": True, "unit": unit, "parts": parts, "count": len(parts)}

    def weapon_catalog_full(self) -> dict:
        """游戏武器库 + 已读取 MOD 自带武器 BLK（用于武器页下拉选择）。"""
        cat = self.weapon_catalog()
        if not self._mod_weapon_files:
            return cat
        out = {"main": list(cat.get("main") or []), "mg": list(cat.get("mg") or []),
               "calibers": list(cat.get("calibers") or [])}
        seen_main = {x["id"].lower() for x in out["main"]}
        seen_mg = {x["id"].lower() for x in out["mg"]}
        for low, fn in sorted(self._mod_weapon_files.items()):
            lowfn = fn.lower()
            text = self._mod_weapons.get(low) or ""
            is_mg = ("machinegun" in lowfn or "machine_gun" in lowfn
                     or re.search(r'(?m)^\s*"?machinegun"?\s*:\s*b\s*=\s*(?:yes|true)\b', text, re.I) is not None)
            is_cannon = ("cannon" in lowfn
                         or re.search(r'(?m)^\s*"?cannon"?\s*:\s*b\s*=\s*(?:yes|true)\b', text, re.I) is not None)
            # 烟幕弹/热诱弹/抛射器等辅助武器不放进主炮/机枪替换列表
            if not is_mg and not is_cannon:
                continue
            if is_mg and low in seen_mg:
                continue
            if not is_mg and low in seen_main:
                continue
            meta = self.weapon_meta(fn)
            mm = meta.get("caliberMm")
            cal = (f"{mm:g}mm" if isinstance(mm, (int, float)) and mm else "")
            title = re.sub(r"_(user_)?(cannon|machinegun)(_for_.*)?$", "", Path(fn).stem).replace("_", " ").strip()
            item = {"id": fn, "title": title, "caliber": cal,
                    "label": (cal + " · " if cal else "") + title, "mod": True}
            if is_mg:
                out["mg"].append(item); seen_mg.add(low)
            else:
                out["main"].append(item); seen_main.add(low)
                if cal and cal not in out["calibers"]:
                    out["calibers"].append(cal)
        out["calibers"].sort(key=lambda c: float(re.sub(r"[^0-9.]", "", c) or 0))
        return out

    # ---------------- schema ----------------
    # ---------------- 模拟驾驶：从游戏 BLK 读取通用坦克行为参数 ----------------
    @staticmethod
    def _num_or(s, default):
        try:
            v = float(str(s).split("=")[-1].strip().strip('"'))
            return v if v == v else default
        except Exception:
            return default

    @staticmethod
    def _pair_or(s, default):
        try:
            raw = str(s).split("=")[-1]
            parts = [x.strip() for x in raw.split(",")]
            return [float(parts[0]), float(parts[1])]
        except Exception:
            return list(default)

    def sim_profile(self, unit: str) -> dict:
        """提取“模拟驾驶”用的通用行为参数（全部来自载具 BLK 与武器 BLK）。

        对应游戏内数据：
          - VehiclePhys: maxFwdSpeed(km/h) / maxAccel / maxDecel / maxAngSpeed(°/s)
          - commonWeapons/Weapon: emitter、flash、turret{head,gun,barrel}、speedYaw、
            speedPitch、limits、fireConeAngle、ChainfireTime、DelayAfterShoot
          - 武器 BLK: shotFreq、caliber、sound、sound_path、fxType
        """
        root = blktext.parse(self.unit_text(unit))
        drive = {
            "maxFwdSpeedKph": self._num_or(root.get("maxFwdSpeed"), 60.0),
            "maxRevSpeedKph": self._num_or(root.get("maxRevSpeed"), 10.0),
            "maxAccel": self._num_or(root.get("maxAccel"), 5.0),
            "maxDecel": self._num_or(root.get("maxDecel"), 8.0),
            "maxAngSpeed": self._num_or(root.get("maxAngSpeed"), 30.0),
        }
        weapons = []
        cw = root.first_block("commonWeapons")
        turret = {"head": "bone_turret", "gun": "bone_gun", "barrel": "bone_gun_barrel",
                  "speedYaw": max(18.0, min(80.0, drive["maxAngSpeed"] or 30.0)), "speedPitch": 20.0,
                  "yawLimits": [-180.0, 180.0], "pitchLimits": [-8.0, 20.0]}
        if cw is not None:
            idx = 0
            found_primary = False
            for w in cw.blocks("Weapon"):
                blk = (w.get("blk") or "").strip('"')
                fn = Path(blk).name
                low_fn = fn.lower()
                low_grp = grp.lower() if (grp := (w.get("triggerGroup") or "").strip('"')) else ""
                # 烟幕弹 / 热焰弹 / 主动防护等非直射武器不参与模拟驾驶开火
                if not fn or low_fn.startswith("dummy_") or low_grp in (
                    "smoke", "smoke_grenade", "flare", "countermeasure", "aps", "cm"
                ) or any(k in low_fn for k in ("smoke", "grenade", "flare", "countermeasure", "_aps")):
                    idx += 1
                    continue
                meta = self.weapon_meta(fn) if fn else {}
                trig = (w.get("trigger") or "").strip('"')
                emitter = (w.get("emitter") or "").strip('"')
                flash = (w.get("flash") or "").strip('"')
                low_em = emitter.lower()
                is_missile = any(k in low_fn for k in ("missile", "atgm", "_agm_")) or (
                    "launcher" in low_fn and not any(k in low_fn for k in ("smoke", "grenade", "flare", "countermeasure", "_aps"))
                )
                if is_missile:
                    kind = "missile"
                elif low_grp == "machinegun" or "aa" in low_em or "aa_" in low_fn:
                    kind = "aa"
                elif low_grp == "coaxial" or "machinegun" in low_fn or low_fn.startswith(("7_62mm", "8mm")):
                    kind = "coax"
                elif any(k in low_fn for k in ("autocannon", "30mm", "2a42", "2a72")):
                    kind = "auto"
                else:
                    kind = "primary"
                tur = w.first_block("turret")
                head = (tur.get("head") or "").strip('"') if tur else ""
                gun = (tur.get("gun") or "").strip('"') if tur else ""
                barrel = (tur.get("barrel") or "").strip('"') if tur else ""
                limits = w.first_block("limits")
                yaw_lim = self._pair_or(limits.get("yaw"), [-180, 180]) if limits else [-180, 180]
                pitch_lim = self._pair_or(limits.get("pitch"), [-8, 20]) if limits else [-8, 20]
                speed_yaw = self._num_or(w.get("speedYaw"), turret["speedYaw"])
                speed_pitch = self._num_or(w.get("speedPitch"), 20.0)
                if kind == "primary" and not found_primary:
                    found_primary = True
                    turret = {
                        "head": head or turret["head"], "gun": gun or turret["gun"],
                        "barrel": barrel or turret["barrel"],
                        "speedYaw": max(18.0, min(90.0, speed_yaw or turret["speedYaw"])),
                        "speedPitch": max(8.0, min(60.0, speed_pitch or 20.0)),
                        "yawLimits": yaw_lim, "pitchLimits": pitch_lim,
                    }
                kind_zh = {"primary": "主炮", "auto": "机炮", "coax": "同轴机枪", "aa": "高射机枪", "missile": "导弹发射架"}.get(kind, "武器")
                cal = meta.get("caliberMm")
                cal_txt = ""
                if cal:
                    try:
                        cal_txt = f"{float(cal):g}mm"
                    except Exception:
                        cal_txt = f"{cal}mm"
                stem = re.sub(r"_\d{2,4}mm_?", "", Path(fn).stem)
                stem = re.sub(r"^(?:\d+(?:_\d+)?mm_)?", "", stem)
                stem = re.sub(r"_(?:user_)?(?:cannon|machinegun|launcher|gun)$", "", stem)
                stem = stem.replace("_", " ").strip()
                label = " · ".join([x for x in (kind_zh, cal_txt, stem) if x])
                weapons.append({
                    "index": idx, "file": fn, "blk": blk, "kind": kind, "label": label,
                    "trigger": trig, "triggerGroup": grp,
                    "emitter": emitter, "flash": flash,
                    "head": head, "gun": gun, "barrel": barrel,
                    "speedYaw": round(speed_yaw, 2), "speedPitch": round(speed_pitch, 2),
                    "yawLimits": yaw_lim, "pitchLimits": pitch_lim,
                    "fireConeAngle": self._num_or(w.get("fireConeAngle"), 1.0),
                    "chainfireTime": self._num_or(w.get("ChainfireTime"), 0.0),
                    "delayAfterShoot": self._num_or(w.get("DelayAfterShoot"), 0.0),
                    "bullets": w.get("bullets"),
                    "caliberMm": cal, "shotFreq": meta.get("shotFreq"),
                    "sound": meta.get("sound"), "soundPath": meta.get("soundPath"),
                    "soundInside": meta.get("soundInside"), "fxType": meta.get("fxType"),
                    "isMissile": bool(is_missile),
                })
                idx += 1
        return {
            "ok": True, "unit": unit, "drive": drive, "turret": turret, "weapons": weapons,
            "source": "VehiclePhys + commonWeapons/Weapon + weapons/groundModels_weapons/*.blk",
        }

    def schema(self, unit: str) -> dict:
        info = None
        if self.studio is not None and hasattr(self.studio, "vehicle_info"):
            try:
                info = self.studio.vehicle_info(unit)
            except Exception:
                info = None
        if info is None:
            info = self.mod_unit_info(unit)
        if info is None:
            for v in (self.studio.vehicles() if self.studio else []):
                if v["id"] == unit:
                    info = v
                    break
        if info is None:
            raise KeyError(f"未知载具：{unit}")
        if info.get("group") != "army":
            return {"ok": True, "supported": False, "unit": unit, "name": info["name"],
                    "reason": "编辑层当前只支持陆军坦克/装甲车辆；空军、直升机与舰艇尚未接入。"}
        text = self.unit_text(unit)
        root = blktext.parse(text)
        vp = root.first_block("VehiclePhys")
        eng = vp.first_block("engine") if vp else None
        mass_blk = vp.first_block("Mass") if vp else None
        basic = {
            "mass": root.get("mass"),
            "maxFwdSpeed": root.get("maxFwdSpeed"),
            "maxRevSpeed": root.get("maxRevSpeed"),
            "maxAccel": root.get("maxAccel"),
            "maxDecel": root.get("maxDecel"),
            "maxAngSpeed": root.get("maxAngSpeed"),
            "horsePowers": eng.get("horsePowers") if eng else None,
            "maxRPM": eng.get("maxRPM") if eng else None,
            "emptyMass": mass_blk.get("Empty") if mass_blk else None,
        }
        armor = []
        dp = root.first_block("DamageParts")
        if dp is not None:
            for n in self._armor_nodes(dp):
                s = n["scalars"]
                armor.append({
                    "path": n["path"], "name": n["name"], "isEra": n["isEra"],
                    "armorClass": s.get("armorClass", (None, None))[1].strip('"') if "armorClass" in s else None,
                    "armorThickness": s.get("armorThickness", (None, None))[1],
                    "hp": s.get("hp", (None, None))[1],
                    "scalars": {k: v[1].strip('"') if v[0] == "t" else v[1] for k, v in s.items()},
                })
        armor.sort(key=lambda a: (not a["isEra"], a["path"]))
        # 界面精简：ERA 子挂件并入其 ERA 总成（生成模组时仍会覆盖全部 ERA 子段）
        era_paths = {a["path"] for a in armor if a["isEra"]}
        armor = [a for a in armor if not any(a["path"].startswith(ep + "/") for ep in era_paths)]
        weapons = []
        cw = root.first_block("commonWeapons")
        if cw is not None:
            idx = 0
            for w in cw.blocks("Weapon"):
                blk = (w.get("blk") or "").strip('"')
                fn = Path(blk).name
                if not fn or fn.lower().startswith("dummy_"):
                    idx += 1
                    continue
                meta = self.weapon_meta(fn) if fn else {}
                weapons.append({
                    "index": idx, "trigger": (w.get("trigger") or "").strip('"'),
                    "triggerGroup": (w.get("triggerGroup") or "").strip('"'),
                    "blk": blk, "file": fn, "meta": meta,
                    "bullets": w.get("bullets"),
                })
                idx += 1
        snd = root.first_block("sound")
        sound = {k: (snd.get(k).strip('"') if snd and snd.get(k) else None) for k in SOUND_FIELDS}
        MODEL_DONORS = [
            "us_m2a4", "ussr_t_72b", "ussr_t_90a", "ussr_t_80bvm", "ussr_t_80u", "ussr_t_80uk",
            "germ_leopard_2a4", "germ_leopard_2a5", "us_m1a1_abrams", "cn_ztz_99a", "jp_type_10",
            "uk_challenger_2", "fr_leclerc_s1", "it_ariete", "sw_strv_122a",
        ]
        by_id = {v["id"]: v for v in (self.studio.vehicles() if self.studio else [])}
        model_choices = []
        for du in MODEL_DONORS:
            if du in by_id:
                try:
                    ref = self.studio.resolve_model(du) if self.studio else None
                    mname = ref.name if ref else None
                except Exception:
                    mname = None
                model_choices.append({"unit": du, "name": by_id[du]["name"], "model": mname})
        era = self.era_presets()
        mod_entry = self._mod_units.get(unit)
        return {
            "ok": True, "supported": True, "unit": unit, "name": info["name"], "info": info,
            "isMod": bool(info.get("isMod")), "mod": mod_entry["mod"] if mod_entry else None,
            "basic": basic, "armor": armor, "weapons": weapons, "sound": sound,
            "soundOptions": self.sound_presets(),
            "eraPresets": [{"class": k, "label": v["label"], "from": v["from"]} for k, v in era.items()],
            "armorClasses": sorted({v["armorClass"] for v in armor if v.get("armorClass")} |
                                   {k for k in era}),
            "model": (root.get("model") or "").strip('"'),
            "modelChoices": model_choices,
            "weaponCatalog": self.weapon_catalog_full(),
            "sim": self.sim_profile(unit),
        }

    # ---------------- 生成模组 ----------------
    def _inject_missile_weapon(self, root, unit: str, source_unit: str, weapon_file: str) -> str | None:
        """把挂载的导弹发射架追加为主坦克 commonWeapons 的一个特殊武器槽（沿用主炮发射点）。"""
        fn = Path(str(weapon_file or "")).name
        cw = root.first_block("commonWeapons")
        if cw is None:
            return f"导弹挂载：主坦克没有 commonWeapons，跳过武器槽 {fn}"
        donor_root = blktext.parse(self.unit_text(source_unit))
        donor_cw = donor_root.first_block("commonWeapons")
        src = None
        if donor_cw is not None:
            for w in donor_cw.blocks("Weapon"):
                if Path((w.get("blk") or "").strip('"')).name == fn:
                    src = w
                    break
        if src is None:
            return f"导弹挂载：在供体 {source_unit} 中未找到武器 {fn}，跳过武器槽"
        weapons = cw.blocks("Weapon")
        used = {(w.get("trigger") or "").strip('"') for w in weapons}
        free = None
        for t in ("gunner4", "gunner5", "gunner6", "gunner7"):
            if t not in used:
                free = t
                break
        if free is None:
            return f"导弹挂载：主坦克 gunner4-7 武器槽已占满，跳过 {fn}（仍写入 mounted_weapons.json）"
        main_w = None
        for w in weapons:
            if (w.get("trigger") or "").strip('"') == "gunner0":
                main_w = w
                break
        if main_w is None and weapons:
            main_w = weapons[0]
        clone = copy.deepcopy(src)
        clone.set("trigger", blktext.fmt_str(free), "t")
        clone.set("triggerGroup", blktext.fmt_str("special"), "t")
        emitter = (main_w.get("emitter") if main_w is not None else None) or '"bone_gun_barrel"'
        flash = (main_w.get("flash") if main_w is not None else None) or '"emtr_gun_flame"'
        clone.set("emitter", emitter, "t")
        clone.set("flash", flash, "t")
        clone.set("useEmitter", "true", "b")
        clone.set("createGunEffects", "true", "b")
        drop = {"emitterGenRange", "emitterGenFmt", "ammoDpGenFmt", "staticElevation",
                "breechDP", "barrelDP", "shellCasingEmitter", "shellCasingMesh",
                "openHatchTime", "shellCasingLifeTime", "shellCasingImpulse",
                "shellCasingImpulseOffset", "linkShellCasingToGun", "recoilMultiplier", "recoilOffset"}
        clone.children = [c for c in clone.children if c.is_block or c.key not in drop]
        # 炮塔/俯仰限制沿用主炮，保证新武器槽能跟着主炮塔一起瞄准
        for bname in ("turret", "limits", "gunStabilizer"):
            clone.children = [c for c in clone.children if not (c.is_block and c.key == bname)]
            if main_w is not None:
                for b in main_w.blocks(bname):
                    clone.children.append(copy.deepcopy(b))
        if main_w is not None:
            for k in ("barrelDP", "breechDP"):
                v = main_w.get(k)
                if v:
                    clone.set(k, v, "t")
        if clone.first_scalar("bullets") is None:
            clone.set("bullets", "4", "r")
        cw.children.append(clone)
        emit_name = emitter.strip('"')
        return f"导弹挂载：追加武器槽 {free}（special 组）→ {fn}，发射点沿用主炮 {emit_name}（实验性，需进离线试驾验证）"

    def create_mod(self, unit: str, mod_id: str, mod_name: str, version: str, edits: dict) -> dict:
        mod_id = (mod_id or "").strip().lower()
        if not re.match(r"^[a-z][a-z0-9_]{0,47}$", mod_id) or len(mod_id) < 2:
            return {"ok": False, "error": "模组 id 只能用小写字母/数字/下划线，字母开头，长度 2–48"}
        mod_src_entry = self._mod_units.get(unit)
        src_base = mod_src_entry["base"] if mod_src_entry else unit
        new_unit = f"mod_{mod_id}_{src_base}"
        if len(new_unit) > 48:
            return {"ok": False, "error": f"新载具 id 超长（{len(new_unit)}/48），请把模组 id 缩短到 {48 - len(src_base) - 5} 位以内"}
        root = blktext.parse(self.unit_text(unit))
        applied = []

        b = edits.get("basic") or {}
        def set_root(k, v):
            if v is None or v == "":
                return
            if root.set(k, blktext.fmt_num(float(v))):
                applied.append(k)
        for k in ("mass", "maxFwdSpeed", "maxRevSpeed", "maxAccel", "maxDecel", "maxAngSpeed"):
            if k in b and b[k] not in (None, ""):
                set_root(k, b[k])
        vp = root.first_block("VehiclePhys")
        eng = vp.first_block("engine") if vp else None
        if eng is not None:
            for k in ("horsePowers", "maxRPM"):
                if b.get(k) not in (None, ""):
                    eng.set(k, blktext.fmt_num(float(b[k])))
                    applied.append("engine." + k)

        # 装甲
        armor_edits = edits.get("armor") or {}
        dp = root.first_block("DamageParts")

        def find_block(path):
            if dp is None:
                return None
            parts = path.split("/")[1:]
            cur = dp
            for p in parts:
                found = None
                for c in cur.children:
                    if c.is_block and c.key == p:
                        found = c
                        break
                if found is None:
                    return None
                cur = found
            return cur

        if dp is not None and armor_edits:
            for path, fields in armor_edits.items():
                blk = find_block(path)
                if blk is None:
                    continue
                for k, v in fields.items():
                    if v in (None, ""):
                        continue
                    if k == "armorClass":
                        blk.set(k, blktext.fmt_str(v), "t")
                    else:
                        try:
                            blk.set(k, blktext.fmt_num(float(v)), "r")
                        except Exception:
                            continue
                    applied.append(f"{path}.{k}")

        # ERA 预设覆盖所有 ERA 段
        preset = edits.get("eraPreset")
        if preset:
            presets = self.era_presets()
            if preset in presets:
                for node in self._armor_nodes(dp) if dp is not None else []:
                    if not node["isEra"]:
                        continue
                    blk = find_block(node["path"])
                    if blk is None:
                        continue
                    for k, fv in presets[preset]["fields"].items():
                        blk.set(k, fv["raw"], fv["typ"])
                    applied.append(f"{node['path']} <- {preset}")

        # 武器
        w_edits = edits.get("weapons") or {}
        cw = root.first_block("commonWeapons")
        if cw is not None and w_edits:
            wlist = cw.blocks("Weapon")
            for sidx, fname in w_edits.items():
                if not fname:
                    continue
                try:
                    idx = int(sidx)
                    if idx < 0 or idx >= len(wlist):
                        continue
                except Exception:
                    continue
                fname = Path(str(fname)).name
                wblk = wlist[idx]
                old = Path((wblk.get("blk") or "").strip('"')).name
                if fname == old:
                    continue
                wblk.set("blk", blktext.fmt_str(f"gameData/Weapons/groundModels_weapons/{fname}"), "t")
                m = self.weapon_meta(fname)
                # 同步武器音量/射速相关的音效字段留在武器 BLK 内，单位 BLK 无需额外字段；
                # 机枪/机炮的 bullets 数量沿用基型设置。
                applied.append(f"weapon[{idx}] -> {fname} (口径 {m.get('caliberMm')}mm, 音效 {m.get('sound')})")

        # 音效
        s_edits = edits.get("sound") or {}
        snd = root.first_block("sound")
        if snd is not None and s_edits:
            for k, v in s_edits.items():
                if k in SOUND_FIELDS and v not in (None, ""):
                    snd.set(k, blktext.fmt_str(v), "t")
                    applied.append("sound." + k)

        # ERA 自由贴片（工坊预览/模拟数据；随模组导出配置，游戏内几何需 DM 挂点，暂不注入）
        era_placements = edits.get("eraPlacements") or []
        clean_placements = []
        if isinstance(era_placements, list):
            for p in era_placements[:300]:
                if not isinstance(p, dict):
                    continue
                try:
                    pos = [round(float(x), 4) for x in (p.get("p") or [])[:3]]
                    quat = [round(float(x), 5) for x in (p.get("q") or [])[:4]]
                    nrm = [round(float(x), 4) for x in (p.get("n") or [])[:3]]
                except Exception:
                    continue
                if len(pos) != 3 or len(quat) != 4:
                    continue
                cls = p.get("eraClass") or "ERA_K_V"
                zone = p.get("zone") or ""
                seg_key = str(p.get("segment") or "")
                prof = None
                try:
                    seg = self.era_profile_for(unit, cls, zone, seg_key)
                    if seg:
                        prof = {"kinetic": seg.get("kinetic"), "cumulative": seg.get("cumulative"),
                                "hp": seg.get("hp"), "source": "unit", "path": seg.get("path")}
                except Exception:
                    prof = None
                clean_placements.append({
                    "id": p.get("id"), "eraClass": cls,
                    "templateId": p.get("templateId") or "", "variant": p.get("variant") or "",
                    "p": pos, "q": quat, "n": nrm if len(nrm) == 3 else [0, 1, 0],
                    "baseNode": p.get("baseNode") or "", "zone": zone,
                    "modelSource": p.get("modelSource") or "", "modelNode": p.get("modelNode") or "",
                    "segment": seg_key,
                    "profile": prof, "scale": p.get("scale") or 1,
                    "status": "consumed" if p.get("consumed") else "active",
                })
        if clean_placements:
            applied.append(f"ERA 实物装配 {len(clean_placements)} 块（已写入 era_placements.json，含真实型号/防护数据；游戏内实体砖暂不注入）")

        # 外车武器挂载（工坊预览/导出记录；游戏内实体模型/挂点暂不注入）
        mounted_weapons = edits.get("mountedWeapons") or []
        clean_mounts = []
        if isinstance(mounted_weapons, list):
            for m in mounted_weapons[:100]:
                if not isinstance(m, dict):
                    continue
                try:
                    pos = [round(float(x), 4) for x in (m.get("pos") or [])[:3]]
                    rot = [round(float(x), 2) for x in (m.get("rot") or [])[:3]]
                    scale = round(float(m.get("scale") or 1), 3)
                except Exception:
                    continue
                if len(pos) != 3 or len(rot) != 3:
                    continue
                scale = max(0.05, min(20.0, scale))
                clean_mounts.append({
                    "id": m.get("id"),
                    "sourceUnit": str(m.get("sourceUnit") or "")[:80],
                    "sourceName": str(m.get("sourceName") or "")[:80],
                    "nodeName": str(m.get("nodeName") or "")[:120],
                    "label": str(m.get("label") or "")[:80],
                    "weaponType": str(m.get("weaponType") or "")[:20],
                    "weaponFile": Path(str(m.get("weaponFile") or "")).name[:180],
                    "weaponLabel": str(m.get("weaponLabel") or "")[:80],
                    "pos": pos, "rot": rot, "scale": scale,
                })
        if clean_mounts:
            applied.append(f"外车武器挂载 {len(clean_mounts)} 件（已写入 mounted_weapons.json，供工坊预览；游戏内实体模型/挂点暂不注入）")
            # 导弹发射架：向主坦克 commonWeapons 追加一个可用的导弹武器槽（沿用主炮发射点，实验性）
            seen_missile_files = set()
            for m in clean_mounts:
                if m.get("weaponType") != "missile" or not m.get("weaponFile") or m["weaponFile"] in seen_missile_files:
                    continue
                seen_missile_files.add(m["weaponFile"])
                try:
                    note = self._inject_missile_weapon(root, unit, m["sourceUnit"], m["weaponFile"])
                except Exception as exc:
                    note = f"导弹武器槽写入失败（{type(exc).__name__}: {exc}），仍保留 mounted_weapons.json"
                if note:
                    applied.append(note)

        # 模组
        model_edit = edits.get("model")
        if model_edit:
            model_edit = str(model_edit).strip()
            cur = (root.get("model") or "").strip('"')
            if model_edit != cur:
                root.set("model", blktext.fmt_str(model_edit), "t")
                applied.append(f"model -> {model_edit}")

        # 载具条目（vehicles.json）
        veh = {
            "id": new_unit,
            "base": src_base,
            "displayName": (edits.get("displayName") or f"{edits.get('baseName', unit)} 改").strip(),
            "nativeFile": f"native/{new_unit}.blk",
        }
        if edits.get("rank") not in (None, ""):
            veh["rank"] = int(edits["rank"])
        if edits.get("battleRating") not in (None, ""):
            veh["battleRating"] = float(edits["battleRating"])
        if edits.get("silver") not in (None, ""):
            veh["silver"] = int(edits["silver"])
        if edits.get("research") not in (None, ""):
            veh["research"] = int(edits["research"])
        # 源载具是 0.9.5+ MOD 时，保留其额外载具字段（previousUnit/newReleaseBadge/economySource 等）；
        # 是否真正写入由下一步按当前版本 mod_loader 白名单决定。
        if mod_src_entry:
            for k, v in (mod_src_entry["info"].get("modFields") or {}).items():
                if k not in veh:
                    veh[k] = copy.deepcopy(v)

        # 版本适配：按当前游戏 backend/mod_loader.py 的白名单过滤字段，避免多写字段导致整包加载失败
        from .version_compat import detect_game_compat, filter_vehicle_fields
        compat = self.studio.version_info() if self.studio is not None else detect_game_compat(self.game_dir)
        veh, dropped_fields = filter_vehicle_fields(veh, compat)
        if dropped_fields:
            applied.append("按当前版本 mod_loader 白名单省略字段：" + "、".join(dropped_fields))

        # 源载具来自他人 MOD 且引用了该 MOD 自带的武器 BLK：复制到新模组的武器命名空间并改写引用路径
        blk_out = blktext.to_text(root)
        carried_weapons = []
        if mod_src_entry:
            old_mod_id = mod_src_entry["mod"].get("id", "")
            for asset in self._mod_assets_by_mod.get(old_mod_id, []):
                old_target = asset["target"]
                old_fn = Path(old_target).name
                pat = re.compile(r"game[Dd]ata/weapons/mod_" + re.escape(old_mod_id) + r"/" + re.escape(old_fn), re.I)
                new_target = f"gamedata/weapons/mod_{mod_id}/{old_fn.lower()}"
                new_blk, n = pat.subn(new_target, blk_out)
                if n:
                    blk_out = new_blk
                    carried_weapons.append({"source": f"native/weapons/{old_fn.lower()}",
                                            "target": new_target, "text": asset["text"]})
                    applied.append(f"随模组携带原 MOD 武器：{old_fn} → {new_target}")

        mod_dir = self.game_dir / "Mod" / mod_id
        if mod_dir.exists():
            return {"ok": False, "error": f"Mod/{mod_id} 已存在，请换一个模组 id"}
        mod_dir.mkdir(parents=True, exist_ok=False)
        (mod_dir / "native").mkdir(exist_ok=True)
        manifest = {
            "apiVersion": 1,
            "id": mod_id,
            "name": (mod_name or mod_id).strip(),
            "version": (version or "1.0.0").strip(),
            "description": f"由 WT 载具工坊生成：基于 {src_base} 的载具变体",
            "defaultEnabled": False,
            "vehicles": "vehicles.json",
        }
        if carried_weapons:
            manifest["nativeFiles"] = [{"source": w["source"], "target": w["target"]} for w in carried_weapons]
            for w in carried_weapons:
                fp = mod_dir / w["source"]
                fp.parent.mkdir(parents=True, exist_ok=True)
                fp.write_text(w["text"], "utf-8", newline="\n")
        (mod_dir / "mod.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), "utf-8")
        (mod_dir / "vehicles.json").write_text(json.dumps([veh], ensure_ascii=False, indent=2), "utf-8")
        (mod_dir / "native" / f"{new_unit}.blk").write_text(blk_out, "utf-8", newline="\n")
        if clean_placements:
            (mod_dir / "era_placements.json").write_text(json.dumps({
                "unit": unit, "newUnit": new_unit, "note": "WT 载具工坊 ERA 实物装配数据（真实 ERA 型号/贴点方位/模型来源/本车 DamageParts 防护值；工坊预览与模拟用，不向游戏 DM 注入新增实体砖）",
                "placements": clean_placements,
            }, ensure_ascii=False, indent=2), "utf-8")
        if clean_mounts:
            (mod_dir / "mounted_weapons.json").write_text(json.dumps({
                "unit": unit, "newUnit": new_unit, "coordinateSystem": "main tank center-bottom; X forward, Y up, Z side; rotation XYZ degrees",
                "note": "WT 载具工坊外车武器挂载数据（工坊预览/导出记录用；导弹发射架同时会尝试向主坦克 commonWeapons 追加特殊武器槽）",
                "weapons": clean_mounts,
            }, ensure_ascii=False, indent=2), "utf-8")
        return {"ok": True, "modId": mod_id, "dir": str(mod_dir), "newUnit": new_unit,
                "vehicle": veh, "applied": applied, "manifest": manifest,
                "versionInfo": {"summary": compat.get("summary"), "modSchema": compat.get("modSchema"),
                                "modSchemaLabel": compat.get("modSchemaLabel"),
                                "clientVersion": compat.get("clientVersion")},
                "eraPlacements": len(clean_placements), "mountedWeapons": len(clean_mounts)}