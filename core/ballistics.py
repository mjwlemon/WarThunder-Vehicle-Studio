# -*- coding: utf-8 -*-
"""模拟射击：从游戏 BLK 读取弹药/装甲参数，按公开弹道公式做可解释近似。

数据来源（均为离线版游戏原生文件，只读）：
- weapons/groundModels_weapons/*.blk：弹药块（bullet / sabot / cumulativeDamage / damage.kinetic）
- damage_model/armor_classes.blk：装甲类质量、跳弹角等
- 单位 BLK 的 DamageParts：装甲段厚度、质量系数、ERA 动能/化学防护等效

公式说明：
- 全口径穿甲弹/榴弹：De Marre 公式（使用弹药自带的 demarrePenetrationK 与速度/质量/口径指数）
- 尾翼稳定脱壳穿甲弹（APFSDS）：Lanz-Odermatt 长杆公式；有 lanzOdermattWorkingLength 直接使用，
  没有时由弹芯质量/密度/直径反推等效杆长（标注为估算）
- 破甲弹 / 反坦克导弹：直接采用 cumulativeDamage.armorPower
- 斜穿：APFSDS cos^0.775，全口径穿甲弹 cos^1.15，破甲弹不衰减；入射角超过跳弹极限判定跳弹
- 界面会明确标注“近似模拟”，并非战雷官方逐层弹道/碎弹实现。
"""
from __future__ import annotations

import math
import re
from pathlib import Path

from . import blktext

AIR_DENSITY = 1.225
RHA_DENSITY = 7850.0
RHA_UTS_PA = 900e6  # 均质钢靶板抗拉强度近似（Lanz-Odermatt 用）
DEFAULT_ERA = {
    "ERA_K_I": {"label": "接触-1（Kontakt-1）", "kinetic": 5, "cumulative": 370, "hp": 250},
    "ERA_K_V": {"label": "接触-5（Kontakt-5）", "kinetic": 120, "cumulative": 450, "hp": 250},
    "ERA_Relict": {"label": "化石（Relict）", "kinetic": 250, "cumulative": 600, "hp": 250},
    "ERA_K_I_modern": {"label": "接触-1 改进型", "kinetic": 5, "cumulative": 370, "hp": 250},
}
ZONE_LABEL = {
    "hull_front": "车体正面", "hull_side": "车体侧面", "hull_top": "车体顶部", "hull_back": "车体后部",
    "turret_front": "炮塔正面", "turret_side": "炮塔侧面", "turret_top": "炮塔顶部", "turret_back": "炮塔后部",
    "gun": "火炮/炮管", "other": "其他部位",
}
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


def _speed_at_range(v0: float, cx: float, d_m: float, mass: float, dist_m: float) -> float:
    if not v0 or v0 <= 0:
        return 0.0
    if not cx or not d_m or not mass or dist_m <= 0:
        return v0
    area = math.pi * (d_m / 2.0) ** 2
    k = 0.5 * AIR_DENSITY * cx * area / mass
    return v0 * math.exp(-k * max(0.0, dist_m))


def demarre_pen(mass: float, v: float, cal_mm: float, k: float = 1.0) -> float:
    """De Marre：P(mm) = K * v^1.43 * m^0.71 / (1900^1.43 * (cal_dm)^1.07) * 100"""
    if not mass or not v or not cal_mm:
        return 0.0
    cal_dm = cal_mm / 100.0
    base = (v ** 1.43) * (mass ** 0.71) / ((1900.0 ** 1.43) * (cal_dm ** 1.07)) * 100.0
    return base * (k if k else 1.0)


def lanz_odermann_pen(length_mm: float, dia_mm: float, rho_p: float, v: float) -> float:
    """Lanz-Odermatt 长杆弹近似（RHA 靶）：P/L = f(λ) * sqrt(ρp/ρt) * exp(-c*UTS/(ρp*v²))"""
    if not length_mm or not dia_mm or not v or length_mm / dia_mm < 3:
        return 0.0
    lam = length_mm / dia_mm
    f_lam = 1.0 + (3.94 / lam) * (1.0 - math.tanh((lam - 10.0) / 11.2))
    uts_mpa = 900.0
    c = 22.1 + 1.274e-2 * uts_mpa - 9.47e-6 * uts_mpa * uts_mpa
    expo = -c * RHA_UTS_PA / max(rho_p * v * v, 1.0)
    return length_mm * f_lam * math.sqrt(rho_p / RHA_DENSITY) * math.exp(expo)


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
        dmg_cal_m = _f(bullet.get("damageCaliber"), 0.0) or 0.0
        bal_cal_m = _f(bullet.get("ballisticCaliber"), 0.0) or 0.0
        dmg_cal_mm = dmg_cal_m * 1000.0 if dmg_cal_m <= 0.5 else dmg_cal_m
        bal_cal_mm = bal_cal_m * 1000.0 if bal_cal_m <= 0.5 else bal_cal_m
        cx = _f(bullet.get("Cx"), 0.0) or 0.0
        explosive = _f(bullet.get("explosiveMass"), 0.0) or 0.0

        # cumulativeDamage 可能在父弹块或 bullet 内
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

        # 收集 damage.kinetic 字段（bullet 主弹芯优先，sabot 分开记录）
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

        sabot_kinetic = {}
        sb = block.first_block("sabot") if block is not bullet else None
        if sb is not None:
            for dmg in _find_blocks(sb, "damage"):
                for c in dmg.children:
                    if c.is_block and c.key == "kinetic":
                        sabot_kinetic.update(_scalar_dict(c))
        main_kinetic = kinetic_list[0] if kinetic_list else {}
        # 跳过只是带 demarre 参数的 sabot 段（路径在 sabot 下的已在上方单独收集）
        for kd in kinetic_list:
            if any(k.startswith("lanzOdermatt") for k in kd):
                main_kinetic = kd
                break

        kind = _classify(bullet_type, main_kinetic or sabot_kinetic, armor_power)
        # 反坦克导弹的 bullet 通常不写 speed，速度写在父块的 rocket.maxSpeed / startSpeed
        if speed is None:
            rocket_blk = block.first_block("rocket") if block is not bullet else None
            if rocket_blk is None:
                rocket_blk = _first_deep(block, "rocket")
            if rocket_blk is not None:
                speed = _f(rocket_blk.get("maxSpeed")) or _f(rocket_blk.get("startSpeed")) or _f(rocket_blk.get("endSpeed"))
        # SAP-HE / 练习弹 / HE 里面带 demarre 的仍按动能公式
        if kind in ("sap", "practice", "he") and main_kinetic.get("demarrePenetrationK") is not None:
            kinetic_family = True
        elif kind in ("heat", "hesh", "atgm"):
            kinetic_family = False
        else:
            kinetic_family = True

        formula = "none"
        estimate_note = ""
        pen0 = 0.0
        lanz_length_mm = None
        rho_p = None
        d_pen_mm = None
        k_demarre = None

        if not kinetic_family:
            formula = "cumulative"
            pen0 = armor_power
        else:
            # APFSDS / APDS：优先 Lanz-Odermatt
            if kind in ("apfsds", "apds"):
                lanz_len = _f(main_kinetic.get("lanzOdermattWorkingLength"))
                rho = _f(main_kinetic.get("lanzOdermattDensity"), 17500.0) or 17500.0
                dia = dmg_cal_mm or bal_cal_mm or (cal_mm * 0.2)
                if lanz_len:
                    lanz_length_mm = lanz_len
                    rho_p = rho
                    d_pen_mm = dia
                    pen0 = lanz_odermann_pen(lanz_len, dia, rho, speed or 1500.0)
                    formula = "lanz"
                elif mass and dia and dia > 1:
                    # 由弹芯质量/密度/直径反推等效杆长
                    area_m2 = math.pi * (dia / 1000.0 / 2.0) ** 2
                    length_mm = (mass / (rho * area_m2)) * 1000.0
                    lanz_length_mm = length_mm
                    rho_p = rho
                    d_pen_mm = dia
                    pen0 = lanz_odermann_pen(length_mm, dia, rho, speed or 1500.0) * 1.04
                    formula = "lanz_est"
                    estimate_note = "未提供 lanzOdermattWorkingLength，按质量/密度/弹芯直径反推杆长并做 +4% 校准"
                else:
                    k_demarre = _f(main_kinetic.get("demarrePenetrationK"), 1.0)
                    pen0 = demarre_pen(mass or 0, speed or 0, cal_mm, k_demarre)
                    formula = "demarre"
            else:
                k = _f(main_kinetic.get("demarrePenetrationK"))
                if k is None:
                    k = _f(sabot_kinetic.get("demarrePenetrationK"), 1.0)
                k_demarre = k
                pen0 = demarre_pen(mass or 0, speed or 0, cal_mm, k)
                formula = "demarre"

        drag_d = (dmg_cal_m or bal_cal_m or caliber_m or 0.0)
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
            "formula": formula,
            "formulaEstimate": estimate_note,
            "massKg": mass,
            "speedMps": speed,
            "caliberMm": round(cal_mm, 1) if cal_mm else None,
            "damageCaliberMm": round(dmg_cal_mm, 1) if dmg_cal_mm else None,
            "ballisticCaliberMm": round(bal_cal_mm, 1) if bal_cal_mm else None,
            "cx": cx,
            "explosiveKg": explosive or None,
            "armorPowerMm": armor_power or None,
            "demarreK": k_demarre,
            "lanzLengthMm": round(lanz_length_mm, 1) if lanz_length_mm else None,
            "lanzDensity": rho_p,
            "penetratorDiaMm": round(d_pen_mm, 1) if d_pen_mm else None,
            "pen0Mm": round(pen0, 1) if pen0 else 0.0,
            "isDefault": shell_key == "",
            "dragDiaM": drag_d,
        })

    for c in root.children:
        if not c.is_block:
            continue
        if c.key == "bullet":
            handle("", c)
            continue
        # 顶层弹药块：含 bullet 子块（或本身是 bullet 结构）
        if c.first_block("bullet") is not None:
            handle(c.key, c)
    # 去重：同名同速同弹芯的重复块（例如两个 3BM42）只保留第一项
    uniq, seen_sig = [], set()
    for sh in shells:
        sig = (sh["bulletName"], sh["kind"], sh["massKg"], sh["speedMps"], sh["pen0Mm"])
        if sig in seen_sig:
            continue
        seen_sig.add(sig)
        uniq.append(sh)
    # 主弹种排序：穿甲/破甲/导弹在前，练习弹靠后
    order = {"apfsds": 0, "apcbc": 1, "ap": 2, "apds": 3, "apcr": 4, "atgm": 5, "heat": 6,
             "hesh": 7, "sap": 8, "he": 9, "practice": 12, "other": 13}
    uniq.sort(key=lambda x: (order.get(x["kind"], 10), -(x["pen0Mm"] or 0)))
    return uniq


def pick_main_weapon_file(editor, unit: str) -> str:
    """从单位 BLK 的 commonWeapons 中选主炮（cannon）文件；没有则第一门非 dummy 武器。"""
    root = blktext.parse(editor.unit_text(unit))
    cw = root.first_block("commonWeapons")
    cands = []
    if cw is not None:
        for w in cw.blocks("Weapon"):
            fn = Path((w.get("blk") or "").strip('"')).name
            if not fn or fn.lower().startswith("dummy_"):
                continue
            cands.append(fn)
    for fn in cands:
        if "cannon" in fn.lower():
            return fn
    if cands:
        return cands[0]
    raise ValueError("该载具没有可用主炮")


def _shells_from_file(editor, unit: str, fn: str) -> dict:
    fn = Path(str(fn or "")).name
    if not fn or not fn.lower().endswith(".blk"):
        raise ValueError("无效的武器文件名")
    txt = editor.decode_text(f"weapons/groundModels_weapons/{fn}",
                             editor.cache_dir / "weapon_txt" / (fn + ".txt"))
    shells = parse_shells(txt)
    # 计算 10m 处的预估穿深（用游戏速度衰减 + 对应公式；导弹按破甲战斗部固定值）
    for sh in shells:
        if sh["formula"] == "cumulative":
            sh["pen10Mm"] = sh["pen0Mm"]
            continue
        if not sh.get("speedMps"):
            sh["pen10Mm"] = sh["pen0Mm"]
            continue
        v10 = _speed_at_range(sh["speedMps"] or 0, sh["cx"], sh["dragDiaM"], sh["massKg"] or 0, 10.0)
        if sh["formula"] in ("lanz", "lanz_est"):
            v0 = sh["speedMps"] or 1.0
            base = sh["pen0Mm"] / (1.04 if sh["formula"] == "lanz_est" else 1.0)
            sh["pen10Mm"] = round(base * ((v10 / v0) ** 1.2) * (1.04 if sh["formula"] == "lanz_est" else 1.0), 1)
        else:
            sh["pen10Mm"] = round(demarre_pen(sh["massKg"] or 0, v10, sh["caliberMm"] or 0, sh["demarreK"]), 1)
    return {"ok": True, "unit": unit, "weaponFile": fn, "shells": shells}


def get_shells(editor, unit: str) -> dict:
    fn = pick_main_weapon_file(editor, unit)
    return _shells_from_file(editor, unit, fn)


def get_shells_file(editor, unit: str, filename: str) -> dict:
    """读取指定武器 BLK 的弹药（用于外车挂载的导弹发射架等）。"""
    return _shells_from_file(editor, unit, filename)


# ---------------- 装甲段 / ERA ----------------

def load_armor_classes(editor) -> dict:
    cf = editor.cache_dir / "dm" / "armor_classes.blk.txt"
    text = editor.decode_text("damage_model/armor_classes.blk", cf)
    root = blktext.parse(text)
    out = {}
    for c in root.children:
        if c.is_block:
            d = {}
            for s in c.children:
                if not s.is_block:
                    v = _f(s.raw)
                    d[s.key] = v if v is not None else _s(s.raw)
            out.setdefault(c.key, d)
    return out


def _armor_segments(root):
    dp = root.first_block("DamageParts")
    if dp is None:
        return []
    segs = []
    root_class = _s(dp.get("armorClass"))

    def visit(block, path, group, inherited_class, parent_thickness=None):
        for ch in block.children:
            if not ch.is_block or ch.key == "__raw__":
                continue
            fields = {}
            for s in ch.children:
                if not s.is_block:
                    fields[s.key] = s.raw
            own_class = _s(fields.get("armorClass")) or None
            eff_class = own_class or inherited_class
            own_thick = _f(fields.get("armorThickness"))
            thick = own_thick if own_thick is not None else parent_thickness
            name = ch.key
            sub_path = f"{path}/{name}"
            low = sub_path.lower()
            is_era = ("era" in name.lower()) or (eff_class or "").startswith("ERA") or ("/era_" in low)
            seg = {
                "path": sub_path,
                "name": name,
                "group": group or name,
                "parent": path,
                "class": eff_class,
                "thickness": thick,
                "fields": fields,
                "isEra": is_era,
                "hasOwnThickness": own_thick is not None,
            }
            segs.append(seg)
            # 递归（限制深度，避免进入乘员/弹药等超深目录）
            if path.count("/") < 4 and name not in ("ammo", "fuel_tanks", "crew", "chassis", "tracks"):
                visit(ch, sub_path, group or name, eff_class, thick)

    visit(dp, "DamageParts", None, root_class)
    return segs


def _quality(seg, kind, classes):
    f = seg.get("fields") or {}
    cls = classes.get(seg.get("class") or "", {})
    keys = ("genericArmorQuality", "cumulativeArmorQuality", "armorQuality") if kind == "kinetic" else \
           ("cumulativeArmorQuality", "armorQuality", "genericArmorQuality")
    for k in keys:
        v = _f(f.get(k))
        if v is not None:
            return v
    for k in keys:
        v = cls.get(k)
        if isinstance(v, (int, float)):
            return float(v)
    return 1.0


def _era_info_from_fields(fields: dict, classes: dict, era_presets: dict, era_class: str):
    """返回 ERA 防护数据：默认 → 全局预设 → 本车原生段字段（优先级递增，本车真实字段最优先）。"""
    info = dict(DEFAULT_ERA.get(era_class, {"label": era_class, "kinetic": 0, "cumulative": 0, "hp": 250}))
    # 预设库作为次优先（只有当本车段没有写该字段时才用）
    if era_class in (era_presets or {}):
        pf = (era_presets[era_class] or {}).get("fields") or {}
        for key, dk in (("kineticProtectionEquivalent", "kinetic"), ("cumulativeProtectionEquivalent", "cumulative"), ("hp", "hp")):
            if key in pf:
                v = _f(pf[key].get("raw"))
                if v is not None:
                    info[dk] = v
        info["label"] = (era_presets[era_class] or {}).get("label") or info["label"]
    # 本车原生段字段优先，避免全局预设把不同载具的真实数值盖掉（如 T-72B3 的 370 mm）
    for key, dk in (("kineticProtectionEquivalent", "kinetic"), ("cumulativeProtectionEquivalent", "cumulative"), ("hp", "hp")):
        if key in fields:
            v = _f(fields.get(key))
            if v is not None:
                info[dk] = v
    return info


def _placed_era_profile(editor, unit: str, era_class: str, zone: str, classes: dict, era_presets: dict,
                        segment: str = ""):
    """贴片使用的防护：优先实物模块对应的本车真实 DamageParts 段，其次按贴点方位，本车没有才回退预设。"""
    try:
        profiles = editor.era_protection(unit) or {}
    except Exception:
        profiles = {}
    segs = [s for s in (profiles.get(era_class) or [])
            if s.get("kinetic") is not None or s.get("cumulative") is not None]
    chosen = None
    seg_key = str(segment or "").strip().lower()
    if segs and seg_key:
        # 侧裙软包等实物模块直接锁定同名 DamageParts 段（如 relict_era_hull_side_bag）
        for s in segs:
            p = str(s.get("path") or "").lower()
            if p.endswith("/" + seg_key) or str(s.get("name") or "").lower() == seg_key:
                chosen = s
                break
    if segs and chosen is None:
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

        chosen = sorted(segs, key=score, reverse=True)[0]
    if chosen is not None:
        info = {
            "label": chosen.get("label") or era_class,
            "kinetic": chosen.get("kinetic") or 0.0,
            "cumulative": chosen.get("cumulative") or 0.0,
            "hp": chosen.get("hp") if chosen.get("hp") is not None else 250.0,
        }
        return info, "unit", chosen.get("path")
    info = _era_info_from_fields({}, classes, era_presets, era_class)
    return info, "catalog", None


def _armor_zone(segments, classes, zone_key: str, kind: str):
    """返回 {thickness, effective, parts, class, maxRicochetAngle, allowRicochet}"""
    def eff(seg):
        t = seg.get("thickness")
        if t is None:
            t = 1.0
        q = _quality(seg, kind, classes)
        return t * q

    def nm(s):
        return str(s.get("name") or "").lower()

    def gp(s):
        return str(s.get("group") or "").lower()

    def pt(s):
        return str(s.get("path") or "").lower()

    def is_hull(s):
        return not ("turret" in pt(s)) and (
            "hull" in gp(s) or "hull" in pt(s) or "body" in nm(s) or "ufp" in nm(s)
        )

    def is_turret(s):
        return ("turret" in gp(s) or "turret" in pt(s) or nm(s).startswith("gun_mask")
                or "composite_armor_turret" in nm(s))

    def collect_by_names(names):
        return [s for s in segments if not s["isEra"] and s["group"] in ("hull", "ufp_composite_armor_steel_textolite",
                                                                         "ufp_inner_35mm_composite_armor") and s["name"] in names]

    def collect_group(prefix):
        return [s for s in segments if not s["isEra"] and prefix in s["path"]]

    def pick_heaviest(parts):
        """重复的小模块（如 MOD 的 ex_armor_body_l_01..10）不累加，只取其中防护最高的一块。"""
        if len(parts) <= 1:
            return parts
        mods = [p for p in parts if nm(p).startswith("ex_armor_body_") or "body_l_" in nm(p) or "body_r_" in nm(p)]
        if mods and len(mods) == len(parts):
            return [max(parts, key=eff)]
        rest = [p for p in parts if p not in mods]
        return ([max(mods, key=eff)] if mods else []) + rest

    if zone_key == "hull_front":
        parts = []
        parts += [s for s in segments if not s["isEra"] and s["path"].startswith("DamageParts/ufp_")]
        parts += [s for s in segments if not s["isEra"] and is_hull(s) and s["name"] in ("body_front_dm", "superstructure_front_dm")]
        if not parts:
            parts = [s for s in segments if not s["isEra"] and is_hull(s) and "composite_armor_hull" in nm(s)]
    elif zone_key == "hull_side":
        parts = [s for s in segments if not s["isEra"] and is_hull(s) and (
            s["name"] in ("body_side_dm", "superstructure_side_dm")
            or ("side" in nm(s) and ("body" in nm(s) or "superstructure" in nm(s)))
            or nm(s).startswith("ex_armor_body_")
            or ("side" in nm(s) and "modules" in gp(s))
        )]
        parts = pick_heaviest(parts)
    elif zone_key == "hull_top":
        parts = collect_by_names({"body_top_dm", "superstructure_top_dm"})
    elif zone_key == "hull_back":
        parts = collect_by_names({"body_back_dm", "superstructure_back_dm"})
    elif zone_key == "turret_front":
        parts = [s for s in segments if not s["isEra"] and is_turret(s) and s["name"] == "turret_front_dm"]
        if not parts:
            parts = [s for s in segments if not s["isEra"] and is_turret(s) and "front" in nm(s)]
        # 复合/模块化炮塔装甲（如 ZTZ100 的 composite_armor_turret_01/02_dm）计入炮塔正面
        comp = [s for s in segments if not s["isEra"] and "composite_armor_turret" in nm(s)]
        if comp:
            parts = list(parts) + comp
    elif zone_key == "turret_side":
        parts = [s for s in segments if not s["isEra"] and is_turret(s) and s["name"] == "turret_side_dm"]
        if not parts:
            parts = [s for s in segments if not s["isEra"] and is_turret(s) and "side" in nm(s)]
    elif zone_key == "turret_top":
        parts = [s for s in segments if not s["isEra"] and is_turret(s) and s["name"] == "turret_top_dm"]
        if not parts:
            parts = [s for s in segments if not s["isEra"] and is_turret(s) and "top" in nm(s)]
    elif zone_key == "turret_back":
        parts = [s for s in segments if not s["isEra"] and is_turret(s) and s["name"] == "turret_back_dm"]
        if not parts:
            parts = [s for s in segments if not s["isEra"] and is_turret(s) and ("back" in nm(s) or "rear" in nm(s))]
    elif zone_key == "gun":
        parts = [s for s in segments if not s["isEra"] and s["group"] == "gun"
                 and s["name"] in ("gun", "gun_barrel_dm", "gun_barrel_01_dm")]
    else:
        parts = []

    parts = [p for p in parts if (p.get("thickness") is not None and (eff(p) >= 0.5 or (p.get("fields") or {}).get("armorClass")))]
    if not parts:
        want_turret = zone_key.startswith("turret")
        grp = [s for s in segments if not s["isEra"] and (is_turret(s) if want_turret else is_hull(s) if zone_key != "gun" else s["group"] == "gun")
               and (s.get("thickness") or 0) >= 20]
        if zone_key.endswith(("_side", "_top", "_back")):
            # 侧/顶/后部没有单独建模的非 ERA 底板时，不套用正面最厚装甲，改用同组较薄结构件/默认 20mm 结构钢估算
            if grp:
                parts = [min(grp, key=eff)]
            else:
                parts = [{"path": "DamageParts/_base", "name": "结构底板（估算）", "group": "hull",
                          "class": "RHA_tank", "thickness": 20.0, "fields": {}, "isEra": False}]
        else:
            # 回退：取全车最厚的非 ERA 段
            cand = [s for s in segments if not s["isEra"] and (s.get("thickness") or 0) > 1 and eff(s) > 0]
            cand.sort(key=eff, reverse=True)
            parts = cand[:1]
    total_t = sum((p.get("thickness") if p.get("thickness") is not None else 1.0) for p in parts)
    total_eff = sum(eff(p) for p in parts)
    # 主装甲类：取有效厚度最大的段
    main_seg = max(parts, key=eff) if parts else None
    cls_name = main_seg.get("class") if main_seg else ""
    cdef = classes.get(cls_name or "", {})
    ric_angle = cdef.get("ricochetAngle") if isinstance(cdef.get("ricochetAngle"), (int, float)) else 70.0
    allow_ric = cdef.get("allowRicochet", True)
    return {
        "zone": zone_key,
        "label": ZONE_LABEL.get(zone_key, zone_key),
        "thicknessMm": round(total_t, 1),
        "effectiveMm": round(total_eff, 1),
        "parts": [p["name"] for p in parts],
        "class": cls_name,
        "ricochetAngle": float(ric_angle) if ric_angle else 70.0,
        "allowRicochet": bool(allow_ric),
    }


def zone_for_node(node_name: str) -> str:
    n = (node_name or "").lower()
    if "gun" in n or "barrel" in n or "cannon" in n or "breech" in n:
        return "gun"
    if "era" in n:
        if "turret" in n:
            return "turret_front"
        return "hull_front"
    if "turret" in n or "mask" in n:
        if "side" in n:
            return "turret_side"
        if "back" in n or "rear" in n:
            return "turret_back"
        if "top" in n:
            return "turret_top"
        return "turret_front"
    if "wheel" in n or "track" in n or "chassis" in n:
        return "hull_side"
    if "body" in n or "hull" in n or "armor" in n or "decor" in n:
        if "side" in n or "_l_" in n or "_r_" in n:
            return "hull_side"
        if "back" in n or "rear" in n:
            return "hull_back"
        if "top" in n:
            return "hull_top"
        return "hull_front"
    return "hull_front"


def _find_native_era(segments, node_name: str, classes, era_presets, zone: str = ""):
    n = (node_name or "").lower()
    z = (zone or "").lower()
    if z == "gun" or z.startswith("gun_"):
        return None
    # ex_era_hull_01 → 找 era_hull 段；按命中区域优先匹配同方位（side/front/back/top）
    want_turret = ("turret" in n) or z.startswith("turret")
    want_hull = ("hull" in n or "body" in n) or z.startswith("hull")
    part = ""
    for key in ("side", "front", "back", "top"):
        if key in z or key in n:
            part = key
            break
    cands = [s for s in segments if s["isEra"] and (s.get("class") or "").startswith("ERA")]
    if not cands:
        return None

    def score(s):
        low_path = s["path"].lower()
        nml = s["name"].lower()
        hay = low_path + " " + nml
        sc = 0
        if want_turret and "turret" in hay:
            sc += 6
        if want_hull and ("hull" in hay or "body" in hay):
            sc += 6
        if part and part in hay:
            sc += 5
        if low_path.rstrip("/").endswith(("/era_hull", "/era_turret", "/era")):
            sc += 2
        if nml.endswith("_01_dm") or "_01_" in nml:
            sc += 1
        if nml.startswith("ex_"):
            sc -= 2
        return (sc, -len(s["path"]))

    cands.sort(key=score, reverse=True)
    best = cands[0]
    # 指定了方位但没有同方位 ERA 段时不用其它方位顶替；但用户直接点中名字带 era 的 ERA 节点时沿用旧逻辑
    if part and "era" not in n:
        best_hay = (best["path"] + " " + best["name"]).lower()
        if part not in best_hay:
            return None
    seg = best
    cls = seg.get("class") or "ERA_K_I"
    return seg, cls


def shoot(editor, unit: str, payload: dict) -> dict:
    # 外车挂载的导弹发射架：前端传入武器 BLK 名，按该武器自己的弹药块计算
    weapon_override = str(payload.get("weaponFile") or "").strip()
    if weapon_override:
        try:
            shells_res = get_shells_file(editor, unit, weapon_override)
        except Exception:
            shells_res = get_shells(editor, unit)
    else:
        shells_res = get_shells(editor, unit)
    shells = shells_res["shells"]
    sid = str(payload.get("shellId") or "").strip()
    shell = None
    for s in shells:
        if s["id"] == sid:
            shell = s
            break
    if shell is None and shells:
        shell = shells[0]
    if shell is None:
        return {"ok": False, "error": "所选武器没有解析到可用弹药"}
    distance = max(0.0, _f(payload.get("distance"), 100.0) or 0.0)
    angle = max(0.0, min(89.9, _f(payload.get("angleDeg"), 0.0) or 0.0))
    zone = str(payload.get("zone") or "auto").strip()
    era_zone = str(payload.get("eraZone") or "").strip()
    node_name = str(payload.get("nodeName") or "")
    if zone == "auto" or zone not in ZONE_LABEL:
        zone = era_zone if era_zone in ZONE_LABEL else zone_for_node(node_name)

    root = blktext.parse(editor.unit_text(unit))
    segments = _armor_segments(root)
    classes = load_armor_classes(editor)
    era_presets = {}
    try:
        era_presets = editor.era_presets() or {}
    except Exception:
        era_presets = {}

    kind = shell["kind"]
    is_chem = shell["formula"] == "cumulative"
    kin_zone = _armor_zone(segments, classes, zone, "kinetic")
    chem_zone = _armor_zone(segments, classes, zone, "cumulative")
    base_zone = chem_zone if is_chem else kin_zone
    base_eff = base_zone["effectiveMm"]

    # ERA 判定：用户贴片优先于原生 ERA 节点
    era_placed = payload.get("eraSource") == "placed"
    era_native = (not era_placed) and (bool(payload.get("eraNative")) or "era" in node_name.lower())
    if not era_placed and not era_native:
        # 命中区域本身有原生 ERA 段（如 ZTZ100 的 body_01_side_dm / 玩家 MOD 的装甲命名）时自动触发
        try:
            if _find_native_era(segments, node_name, classes, era_presets, zone):
                era_native = True
        except Exception:
            pass
    era_class = _s(payload.get("eraClass"))
    era_segment = str(payload.get("eraSegment") or "").strip()
    era_variant = str(payload.get("eraVariant") or "").strip()
    era_template = str(payload.get("eraTemplate") or "").strip()
    era_meta = None
    era_bonus = 0.0
    era_triggered = False
    if era_placed or era_native:
        if era_placed:
            if not era_class:
                era_class = "ERA_K_I"
            info, prof_src, prof_path = _placed_era_profile(editor, unit, era_class, zone, classes, era_presets, era_segment)
            era_meta = {"source": "placed", "class": era_class, "label": info["label"],
                        "variant": era_variant, "templateId": era_template,
                        "placementId": payload.get("placementId"), "hp": info.get("hp"),
                        "profileSource": prof_src, "profilePath": prof_path, "zone": zone,
                        "kinetic": _f(info.get("kinetic"), 0.0) or 0.0,
                        "cumulative": _f(info.get("cumulative"), 0.0) or 0.0}
        else:
            found = _find_native_era(segments, node_name, classes, era_presets, zone)
            if found:
                seg, native_cls = found
                if era_class and era_class in DEFAULT_ERA:
                    # 用户在装甲页选了预设覆盖
                    pass
                else:
                    era_class = native_cls
                info = _era_info_from_fields(seg.get("fields") or {}, classes, era_presets, era_class)
                era_meta = {"source": "native", "class": era_class, "label": info["label"],
                            "segment": seg["name"], "hp": info.get("hp")}
            else:
                info = _era_info_from_fields({}, classes, era_presets, era_class or "ERA_K_I")
                era_meta = {"source": "native", "class": era_class or "ERA_K_I", "label": info["label"]}
        if era_meta is not None:
            era_meta.setdefault("kinetic", _f(info.get("kinetic"), 0.0) or 0.0)
            era_meta.setdefault("cumulative", _f(info.get("cumulative"), 0.0) or 0.0)
        if is_chem:
            era_bonus = _f(info.get("cumulative"), 0.0) or 0.0
            if "tandem" in (shell.get("bulletType") or "").lower():
                era_bonus *= 0.35
        else:
            era_bonus = _f(info.get("kinetic"), 0.0) or 0.0
        era_triggered = era_bonus > 0

    # 跳弹判定
    ric_angle = base_zone.get("ricochetAngle") or 70.0
    if kind in ("apfsds", "apds"):
        ric_threshold = 80.0
    elif is_chem:
        ric_threshold = 80.0
    else:
        ric_threshold = min(float(ric_angle), 78.0)
    ricochet = bool(angle >= ric_threshold)
    if kind in ("he", "practice"):
        ricochet = False

    # 速度 / 穿深
    v0 = shell["speedMps"] or 0.0
    v_impact = _speed_at_range(v0, shell["cx"], shell["dragDiaM"], shell["massKg"] or 0.0, distance) if v0 else 0.0
    formula = shell["formula"]
    pen0 = shell["pen0Mm"] or 0.0
    estimate_note = shell.get("formulaEstimate") or ""
    if is_chem:
        pen_range = pen0
        formula_label = "cumulativeDamage.armorPower（破甲战斗部）"
    elif formula in ("lanz", "lanz_est"):
        factor = 1.04 if formula == "lanz_est" else 1.0
        base = pen0 / factor
        vr = (v_impact / v0) if v0 else 1.0
        pen_range = base * (vr ** 1.2) * factor
        formula_label = "Lanz-Odermatt 长杆近似" + ("（杆长估算）" if formula == "lanz_est" else "")
    else:
        pen_range = demarre_pen(shell["massKg"] or 0.0, v_impact, shell["caliberMm"] or 0.0, shell["demarreK"])
        formula_label = "De Marre 公式（demarrePenetrationK=%.2f）" % (shell["demarreK"] or 1.0)

    cos_a = max(math.cos(math.radians(angle)), 0.05)
    if is_chem:
        angle_exp = 0.0
        angle_factor = 1.0
    elif kind in ("apfsds", "apds"):
        angle_exp = 0.775
        angle_factor = cos_a ** angle_exp
    else:
        angle_exp = 1.15
        angle_factor = cos_a ** angle_exp
    pen_angle = pen_range * angle_factor

    total_armor = base_eff + (era_bonus if era_triggered else 0.0)
    if ricochet:
        result = "ricochet"
        remaining = 0.0
    else:
        remaining = pen_angle - total_armor
        result = "penetrate" if remaining > 0 else "stop"
        if remaining <= 0:
            remaining = 0.0

    era_intercepted = bool(era_triggered and not ricochet and result == "stop" and pen_angle > base_eff)
    era_saved = min(era_bonus, pen_angle - base_eff) if era_intercepted else 0.0

    if result == "penetrate":
        verdict = "击穿"
        summary = f"击穿！剩余穿透能力约 {remaining:.0f} mm"
    elif result == "stop":
        if era_intercepted:
            verdict = "未击穿（ERA 拦截）"
            summary = f"ERA 起爆成功拦截：裸车会被击穿约 {pen_angle - base_eff:.0f} mm，起爆后仍差约 {total_armor - pen_angle:.0f} mm"
        else:
            verdict = "未击穿"
            summary = f"未击穿（差约 {total_armor - pen_angle:.0f} mm）"
    else:
        verdict = "跳弹"
        summary = f"入射角 {angle:.1f}° 超过跳弹极限 {ric_threshold:.0f}°，跳弹"

    # 补充说明
    notes = []
    if estimate_note:
        notes.append(estimate_note)
    if is_chem and era_triggered and "tandem" in (shell.get("bulletType") or "").lower():
        notes.append("串联战斗部：ERA 附加防护按 35% 估算")
    if era_triggered:
        prof_where = ("本车 DamageParts：" + str(era_meta.get("profilePath") or "ERA 段")) if era_meta.get("profileSource") == "unit" else "游戏同型 ERA 标准数据"
        notes.append(f"ERA 真实防护数据（{prof_where}）：动能 +{era_meta.get('kinetic', 0):.0f} mm / 化学 +{era_meta.get('cumulative', 0):.0f} mm；本次按{'化学' if is_chem else '动能'}叠加 +{era_bonus:.0f} mm")
        if era_intercepted:
            notes.append(f"ERA 拦截：无 ERA 时剩余穿深约 {pen_angle - base_eff:.0f} mm，砖块起爆后未击穿")
    if base_zone["parts"]:
        notes.append("基础装甲组成：" + " + ".join(base_zone["parts"]))

    return {
        "ok": True,
        "unit": unit,
        "weaponFile": shells_res["weaponFile"],
        "shell": shell,
        "distanceM": distance,
        "angleDeg": round(angle, 1),
        "speedImpactMps": round(v_impact, 1) if v_impact else None,
        "zone": base_zone,
        "era": {
            "triggered": era_triggered,
            "bonusMm": round(era_bonus, 1) if era_triggered else 0.0,
            "intercepted": era_intercepted,
            "savedMm": round(era_saved, 1) if era_intercepted else 0.0,
            "meta": era_meta,
            "consumed": bool(era_triggered and not ricochet),
        },
        "armor": {
            "baseMm": round(base_eff, 1),
            "eraBonusMm": round(era_bonus if era_triggered else 0.0, 1),
            "totalMm": round(total_armor, 1),
            "thicknessMm": base_zone["thicknessMm"],
            "class": base_zone["class"],
            "parts": base_zone["parts"],
        },
        "penetration": {
            "formula": formula,
            "formulaLabel": formula_label,
            "at0Mm": round(pen_range, 1),
            "atAngleMm": round(pen_angle, 1),
            "muzzlePenMm": round(pen0, 1),
            "angleExp": angle_exp,
        },
        "ricochetThreshold": ric_threshold,
        "result": result,
        "verdict": verdict,
        "remainingMm": round(remaining, 1),
        "summary": summary,
        "notes": notes,
    }