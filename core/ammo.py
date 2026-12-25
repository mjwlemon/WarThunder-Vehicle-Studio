# -*- coding: utf-8 -*-
"""读取武器 BLK 的弹药列表（仅用于外车挂载导弹发射架时显示弹药名称 / 备弹数）。

早期版本包含的弹道穿深 / 装甲 / 模拟射击计算已整体删除。
"""
from __future__ import annotations

from pathlib import Path

from . import blktext

SHELL_TYPE_LABEL = {
    "apfsds": "APFSDS 尾翼稳定脱壳穿甲弹", "apds": "APDS 脱壳穿甲弹", "ap": "AP 穿甲弹",
    "apcbc": "APCBC 被帽穿甲弹", "apcr": "APCR 硬芯穿甲弹", "heat": "HEAT 破甲弹",
    "hesh": "HESH 碎甲弹", "atgm": "ATGM 反坦克导弹", "he": "HE 榴弹",
    "sap": "SAP 半穿甲弹", "practice": "练习弹", "other": "其他弹药",
}


def _f(v, default=None):
    if v is None:
        return default
    try:
        return float(str(v).strip().strip('"'))
    except Exception:
        return default


def _s(v, default=""):
    if v is None:
        return default
    return str(v).strip().strip('"')


def _find_blocks(block, key):
    out = []

    def walk(b):
        for c in b.children:
            if c.is_block:
                if c.key == key:
                    out.append(c)
                walk(c)
    walk(block)
    return out


def _first_deep(block, key):
    res = _find_blocks(block, key)
    return res[0] if res else None


def _scalar_dict(block):
    return {c.key: c.raw for c in block.children if not c.is_block}


def _classify(bullet_type: str, kinetic_fields: dict, armor_power: float) -> str:
    bt = (bullet_type or "").lower()
    if "atgm" in bt or "missile" in bt:
        return "atgm"
    if "practice" in bt:
        return "practice"
    if "heat" in bt:
        return "heat"
    if "hesh" in bt:
        return "hesh"
    if "apds_fs" in bt or "apfsds" in bt:
        return "apfsds"
    if "apds" in bt:
        return "apds"
    if "apcr" in bt or "hvap" in bt:
        return "apcr"
    if "apcbc" in bt:
        return "apcbc"
    if "sap" in bt:
        return "sap"
    if "he_frag" in bt or "he_" in bt or bt.endswith("he_tank") or "he" in bt:
        return "he"
    if "ap" in bt:
        return "ap"
    if armor_power > 0:
        return "heat" if abs(armor_power) >= 100 else "he"
    if kinetic_fields:
        return "ap"
    return "other"


def parse_shells(weapon_text: str) -> list[dict]:
    root = blktext.parse(weapon_text)
    shells = []
    seen_ids = set()

    def handle(shell_key: str, block):
        bullet = block if block.key == "bullet" else block.first_block("bullet")
        if bullet is None:
            return
        speed = _f(bullet.get("speed"))
        mass = _f(bullet.get("mass"))
        if speed is None and mass is None:
            return
        bullet_type = _s(bullet.get("bulletType"))
        bullet_name = _s(bullet.get("bulletName"))
        caliber_m = _f(bullet.get("caliber"), 0.0) or 0.0
        cal_mm = caliber_m * 1000.0 if caliber_m <= 0.5 else caliber_m
        explosive = _f(bullet.get("explosiveMass"), 0.0) or 0.0
        cum = _first_deep(block, "cumulativeDamage") or _first_deep(bullet, "cumulativeDamage")
        armor_power = 0.0
        if cum is not None:
            armor_power = _f(cum.get("armorPower"), 0.0) or 0.0
        if not armor_power:
            for ap in _find_blocks(block, "armorpower"):
                vals = []
                for c in ap.children:
                    if not c.is_block and c.key.lower().startswith("armorpower"):
                        v = _f(str(c.raw).split(",")[0])
                        if v is not None:
                            vals.append(v)
                if vals:
                    armor_power = max(vals)
                    break
        kinetic_list = []
        for dmg in _find_blocks(block, "damage"):
            for c in dmg.children:
                if c.is_block and c.key == "kinetic":
                    kinetic_list.append(_scalar_dict(c))
        if not kinetic_list and bullet is not None:
            for dmg in _find_blocks(bullet, "damage"):
                for c in dmg.children:
                    if c.is_block and c.key == "kinetic":
                        kinetic_list.append(_scalar_dict(c))
        main_kinetic = kinetic_list[0] if kinetic_list else {}
        kind = _classify(bullet_type, main_kinetic, armor_power)
        if speed is None:
            rocket_blk = block.first_block("rocket") if block is not bullet else None
            if rocket_blk is None:
                rocket_blk = _first_deep(block, "rocket")
            if rocket_blk is not None:
                speed = _f(rocket_blk.get("maxSpeed")) or _f(rocket_blk.get("startSpeed")) or _f(rocket_blk.get("endSpeed"))
        sid = shell_key if shell_key else "__default__"
        base_id = sid
        n = 2
        while sid in seen_ids:
            sid = f"{base_id}#{n}"
            n += 1
        seen_ids.add(sid)
        shells.append({
            "id": sid,
            "blockKey": shell_key or "bullet",
            "name": bullet_name or shell_key or "默认弹药",
            "bulletName": bullet_name,
            "bulletType": bullet_type,
            "kind": kind,
            "typeLabel": SHELL_TYPE_LABEL.get(kind, kind),
            "massKg": mass,
            "speedMps": speed,
            "caliberMm": round(cal_mm, 1) if cal_mm else None,
            "explosiveKg": explosive or None,
            "armorPowerMm": armor_power or None,
            "isDefault": shell_key == "",
        })

    for c in root.children:
        if not c.is_block:
            continue
        if c.key == "bullet":
            handle("", c)
            continue
        if c.first_block("bullet") is not None:
            handle(c.key, c)
    uniq, seen_sig = [], set()
    for sh in shells:
        sig = (sh["bulletName"], sh["kind"], sh["massKg"], sh["speedMps"])
        if sig in seen_sig:
            continue
        seen_sig.add(sig)
        uniq.append(sh)
    order = {"apfsds": 0, "apcbc": 1, "ap": 2, "apds": 3, "apcr": 4, "atgm": 5, "heat": 6,
             "hesh": 7, "sap": 8, "he": 9, "practice": 12, "other": 13}
    uniq.sort(key=lambda x: order.get(x["kind"], 10))
    return uniq


def get_shells_file(editor, unit: str, filename: str) -> dict:
    """读取指定武器 BLK 的弹药列表（用于外车挂载的导弹发射架展示弹药名）。"""
    fn = Path(str(filename or "")).name
    if not fn or not fn.lower().endswith(".blk"):
        raise ValueError("无效的武器文件名")
    txt = editor.decode_text(f"weapons/groundModels_weapons/{fn}",
                             editor.cache_dir / "weapon_txt" / (fn + ".txt"))
    return {"ok": True, "unit": unit, "weaponFile": fn, "shells": parse_shells(txt)}