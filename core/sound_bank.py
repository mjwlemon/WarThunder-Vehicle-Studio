# -*- coding: utf-8 -*-
"""从离线版游戏音效库按事件名提取并解码开火音效。

游戏把武器音效放在 client/sound/tanks_weapons.assets.bank 的 FSB5 容器里
（125mm 炮声为 Vorbis 容器，机枪/机炮为 FADPCM 容器）。直接从 FSB5 解码
需要完整 Vorbis 实现，这里复用游戏自带的 fmod64.dll：先用低层 FMOD 把对应
subsound 解码成 PCM，再写成浏览器可播放的 WAV。只在用户点击“模拟驾驶”时
按需提取并缓存，不把游戏音频打包进工具。缺少 DLL 或解码失败时退回程序合成音。
"""
from __future__ import annotations

import ctypes
import hashlib
import math
import os
import random
import struct
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

FMOD_CREATESAMPLE = 0x00000100
FMOD_OUTPUTTYPE_NOSOUND = 2
FMOD_SPEAKERMODE_STEREO = 1
FMOD_ERR_NONE = 0

_SAMPLE_RATE = 48000
_LOCK_CHUNK = 16384

# 游戏 BLK 里的 sound 事件名 → FSB5 里的实际采样名
_EVENT_MAP = {
    "125mm_2a46": "cannon_125mm_2a46_shot_01",
    "125mm_2a46_interior": "cannon_125mm_2a46_shot_01",
    "30mm_2a42": "2a42_close-001",
    "30mm_2a42_interior": "2a42_close-001",
    "8mm_pkt": "pkt_close-001",
    "8mm_pkt_interior": "pkt_close-001",
    "13mm_nsvt": "nsvt_close-001",
    "13mm_nsvt_interior": "nsvt_close-001",
    "atgm_ussr": "atgm_kornet-001",
    "atgm_ussr_interior": "atgm_kornet-001",
    "atgm_cannon": "atgm_kornet-001",
    "atgm_cannon_interior": "atgm_kornet-001",
}


class BankSample:
    __slots__ = ("name", "bank", "fsb_off", "fsb_size", "index", "frames", "fmt", "fmt_ver")

    def __init__(self, name, bank, fsb_off, fsb_size, index, frames, fmt, fmt_ver):
        self.name = name
        self.bank = bank
        self.fsb_off = fsb_off
        self.fsb_size = fsb_size
        self.index = index
        self.frames = frames
        self.fmt = fmt
        self.fmt_ver = fmt_ver


class SoundBankExtractor:
    def __init__(self, game_dir: Path, cache_dir: Path):
        self.game_dir = Path(game_dir)
        self.cache_dir = Path(cache_dir) / "sim_sounds"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._samples: dict[str, BankSample] | None = None
        self._scan_error: str | None = None
        self._fmod_lib = None
        self._fmod_error: str | None = None
        self._dll_path = self.game_dir / "client" / "win64" / "fmod64.dll"

    # ---------- FSB5 扫描 ----------
    def _bank_files(self) -> list[Path]:
        sound_dir = self.game_dir / "client" / "sound"
        # 武器开火音效都在 tanks_weapons.assets.bank；其它 bank 体积很大且与武器无关
        pref = [sound_dir / "tanks_weapons.assets.bank"]
        out = [p for p in pref if p.is_file()]
        return out

    def _scan(self) -> dict[str, BankSample]:
        if self._samples is not None:
            return self._samples
        samples: dict[str, BankSample] = {}
        try:
            for bank in self._bank_files():
                samples.update(self._scan_bank(bank))
        except Exception as e:  # pragma: no cover - 依赖用户游戏文件
            self._scan_error = f"{type(e).__name__}: {e}"
        self._samples = samples
        return samples

    @staticmethod
    def _scan_bank(bank: Path) -> dict[str, BankSample]:
        data = bank.read_bytes()
        out: dict[str, BankSample] = {}
        pos = 0
        blen = len(data)
        while True:
            off = data.find(b"FSB5", pos)
            if off < 0 or off + 60 > blen:
                break
            pos = off + 4
            try:
                ver, num, hsz, nsz, dsz, fmt, fmt_ver = struct.unpack_from("<IIIIIII", data, off + 4)
            except Exception:
                continue
            if not (0 < num < 30000 and 0 < hsz < 4_000_000 and 0 < nsz < 4_000_000 and 0 < dsz < 300_000_000):
                continue
            if off + 60 + hsz + nsz + dsz > blen:
                continue
            hs = off + 60
            q = hs
            headers = []
            ok = True
            for _ in range(num):
                if q + 8 > hs + hsz:
                    ok = False
                    break
                a, samp = struct.unpack_from("<II", data, q)
                q += 8
                flags = a & 0x3F
                frames = samp & 0x3FFFFFFF
                if flags & 1:
                    while True:
                        if q + 4 > hs + hsz:
                            ok = False
                            break
                        ch = struct.unpack_from("<I", data, q)[0]
                        q += 4
                        size = (ch >> 1) & 0xFFFFFF
                        if size > 100_000 or q + size > hs + hsz:
                            ok = False
                            break
                        q += size
                        if not (ch & 1):
                            break
                if not ok:
                    break
                headers.append(frames)
            if not ok or len(headers) != num:
                continue
            names_start = off + 60 + hsz
            nt = data[names_start:names_start + nsz]
            fsb_size = 60 + hsz + nsz + dsz
            for k in range(num):
                try:
                    noff = struct.unpack_from("<I", nt, 4 * k)[0]
                    if noff >= len(nt):
                        continue
                    end = nt.find(b"\0", noff)
                    if end < 0:
                        end = len(nt)
                    name = nt[noff:end].decode("utf-8", "replace").strip()
                except Exception:
                    continue
                if not name:
                    continue
                # 同名多条时优先 close / 非 far / 非 interior
                prev = out.get(name)
                if prev is not None:
                    continue
                out[name] = BankSample(name, bank, off, fsb_size, k, headers[k], fmt, fmt_ver)
        return out

    # ---------- 事件名 → 采样名 ----------
    def _resolve(self, sound: str, sound_path: str = "", kind: str = "") -> BankSample | None:
        samples = self._scan()
        if not samples:
            return None
        snd = (sound or "").strip().strip('"').lower()
        low_keys = list(samples.keys())
        if snd in _EVENT_MAP and _EVENT_MAP[snd] in samples:
            return samples[_EVENT_MAP[snd]]
        if snd in samples:
            return samples[snd]

        tokens: list[str] = []
        if snd:
            tokens.append(snd)
            for part in snd.replace("-", "_").split("_"):
                if len(part) >= 2 and not part.isdigit():
                    tokens.append(part)
        sp = (sound_path or "").lower()
        hint = ""
        if "mguns" in sp or kind == "mg":
            hint = "pkt_close"
        elif "atgm" in sp or kind in ("missile", "atgm"):
            hint = "atgm_kornet"
        elif "cannons" in sp or kind in ("primary", "cannon", "auto"):
            hint = "cannon"

        # 特殊武器族直接按 token 找 close 采样
        if "2a42" in snd or ("30mm" in snd and "2a42" in sp + snd):
            for pref in ("2a42_close", "2a42_low_close", "2a42_far"):
                for n in low_keys:
                    if n.startswith(pref) and "-001" in n:
                        return samples[n]
        if "pkt" in snd or "8mm" in snd:
            for n in low_keys:
                if n.startswith("pkt_close-001"):
                    return samples[n]
        if "nsv" in snd or "13mm" in snd:
            for n in low_keys:
                if n.startswith("nsvt_close-001"):
                    return samples[n]
        if "2a46" in snd or "125mm" in snd:
            for n in low_keys:
                if n == "cannon_125mm_2a46_shot_01":
                    return samples[n]
        if "atgm" in snd or "kornet" in snd:
            for n in low_keys:
                if n.startswith("atgm_kornet-001"):
                    return samples[n]

        # 通用匹配：优先包含最长 token 且 not far / not interior
        def score(n: str) -> tuple:
            ln = n.lower()
            sc = 0
            for t in tokens:
                if len(t) >= 3 and t in ln:
                    sc += len(t) * 3
            if "close" in ln:
                sc += 5
            if "shot" in ln:
                sc += 2
            if "far" in ln or "interior" in ln or "last_" in ln:
                sc -= 6
            if hint and hint in ln:
                sc += 8
            return sc
        best = sorted(low_keys, key=score, reverse=True)
        if best and score(best[0]) > 0:
            return samples[best[0]]

        # 最后按类型兜底到经典采样
        fallback = {
            "mg": "pkt_close-001",
            "missile": "atgm_kornet-001",
            "atgm": "atgm_kornet-001",
            "auto": "2a42_close-001",
            "primary": "cannon_125mm_2a46_shot_01",
            "cannon": "cannon_125mm_2a46_shot_01",
        }.get((kind or "").lower())
        if fallback and fallback in samples:
            return samples[fallback]
        if "mguns" in sp:
            for n in low_keys:
                if n.startswith("pkt_close-001"):
                    return samples[n]
        if "cannons" in sp:
            for n in low_keys:
                if n.startswith("cannon_125mm_2a46_shot_01"):
                    return samples[n]
        if "atgm" in sp:
            for n in low_keys:
                if n.startswith("atgm_kornet-001"):
                    return samples[n]
        return None

    # ---------- FMOD 解码 ----------
    def _load_fmod(self):
        if self._fmod_lib is not None or self._fmod_error is not None:
            return self._fmod_lib
        if os.name != "nt" or not self._dll_path.is_file():
            self._fmod_error = "未找到游戏自带的 fmod64.dll"
            return None
        try:
            fm = ctypes.WinDLL(str(self._dll_path))
            fm.FMOD5_System_Create.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_uint]
            fm.FMOD5_System_Create.restype = ctypes.c_int
            fm.FMOD5_System_SetOutput.argtypes = [ctypes.c_void_p, ctypes.c_int]
            fm.FMOD5_System_SetOutput.restype = ctypes.c_int
            fm.FMOD5_System_Init.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p]
            fm.FMOD5_System_Init.restype = ctypes.c_int
            fm.FMOD5_System_SetSoftwareFormat.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int]
            fm.FMOD5_System_SetSoftwareFormat.restype = ctypes.c_int
            fm.FMOD5_System_CreateSound.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
            fm.FMOD5_System_CreateSound.restype = ctypes.c_int
            fm.FMOD5_Sound_GetSubSound.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
            fm.FMOD5_Sound_GetSubSound.restype = ctypes.c_int
            fm.FMOD5_Sound_GetFormat.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
            fm.FMOD5_Sound_GetFormat.restype = ctypes.c_int
            fm.FMOD5_Sound_Lock.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
            fm.FMOD5_Sound_Lock.restype = ctypes.c_int
            fm.FMOD5_Sound_Unlock.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint]
            fm.FMOD5_Sound_Unlock.restype = ctypes.c_int
            fm.FMOD5_Sound_Release.argtypes = [ctypes.c_void_p]
            fm.FMOD5_System_Release.argtypes = [ctypes.c_void_p]
            self._fmod_lib = fm
        except Exception as e:
            self._fmod_error = f"加载 fmod64.dll 失败：{e}"
        return self._fmod_lib

    def _decode_with_fmod(self, sample: BankSample, max_frames: int) -> bytes | None:
        fm = self._load_fmod()
        if fm is None:
            return None
        bank_bytes = sample.bank.read_bytes()
        chunk = bank_bytes[sample.fsb_off:sample.fsb_off + sample.fsb_size]
        tmp_path = self.cache_dir / f"_fsb_{os.getpid()}_{threading.get_ident()}.fsb"
        sys_ptr = ctypes.c_void_p()
        snd = ctypes.c_void_p()
        sub = ctypes.c_void_p()
        inited = False
        try:
            tmp_path.write_bytes(chunk)
            if fm.FMOD5_System_Create(ctypes.byref(sys_ptr), ctypes.c_uint(0x00010A0A)) != 0:
                return None
            if fm.FMOD5_System_SetOutput(sys_ptr, FMOD_OUTPUTTYPE_NOSOUND) != 0:
                return None
            if fm.FMOD5_System_Init(sys_ptr, 16, 0, None) != 0:
                return None
            inited = True
            fm.FMOD5_System_SetSoftwareFormat(sys_ptr, _SAMPLE_RATE, FMOD_SPEAKERMODE_STEREO, 0)
            if fm.FMOD5_System_CreateSound(sys_ptr, str(tmp_path).encode("utf-8"), FMOD_CREATESAMPLE, None, ctypes.byref(snd)) != 0:
                return None
            if fm.FMOD5_Sound_GetSubSound(snd, sample.index, ctypes.byref(sub)) != 0:
                return None
            st = ctypes.c_int(); sf = ctypes.c_int(); ch = ctypes.c_int(); bits = ctypes.c_int()
            if fm.FMOD5_Sound_GetFormat(sub, ctypes.byref(st), ctypes.byref(sf), ctypes.byref(ch), ctypes.byref(bits)) != 0:
                return None
            channels = max(1, min(2, ch.value or 2))
            width = 2 if (bits.value or 16) == 16 else 4
            # 目标是立体声输出；若非 16bit 则按 16bit 假设处理（游戏武器库均为 PCM16）
            if width != 2:
                return None
            # FSB5 头里的 frames 对 FADPCM 并不总是 PCM 帧数，这里按“最多 max_frames 帧”
            # 逐段 lock，直到 FMOD 返回越界/空块即认为到达采样末尾。
            hard_cap = int(max_frames) * channels * width
            if hard_cap <= 0:
                return None
            out = bytearray()
            offset = 0
            guard = 0
            while offset < hard_cap and guard < 8192:
                guard += 1
                req = min(4096, hard_cap - offset)
                p1 = ctypes.c_void_p(); p2 = ctypes.c_void_p()
                l1 = ctypes.c_uint(); l2 = ctypes.c_uint()
                r = fm.FMOD5_Sound_Lock(sub, offset, req, ctypes.byref(p1), ctypes.byref(p2), ctypes.byref(l1), ctypes.byref(l2))
                if r != 0 or not l1.value:
                    break
                out += ctypes.string_at(p1.value, l1.value)
                offset += l1.value
                fm.FMOD5_Sound_Unlock(sub, p1, p2, l1, l2)
            if len(out) < 2048:
                return None
            return bytes(out)
        except Exception:
            return None
        finally:
            try:
                if sub.value:
                    fm.FMOD5_Sound_Release(sub)
                if snd.value:
                    fm.FMOD5_Sound_Release(snd)
                if inited and sys_ptr.value:
                    fm.FMOD5_System_Release(sys_ptr)
            except Exception:
                pass
            try:
                tmp_path.unlink(missing_ok=True)
            except Exception:
                pass

    # ---------- 合成兜底 ----------
    @staticmethod
    def _synth_wav(kind: str, seconds: float) -> tuple[bytes, str]:
        n = int(_SAMPLE_RATE * seconds)
        rnd = random.Random(20261225 + sum(ord(c) for c in kind))
        low = (kind or "").lower()
        is_mg = low in ("mg", "auto", "mg_heavy")
        is_missile = low in ("missile", "atgm")
        out = bytearray()
        # 简单的加性合成：噪声爆裂 + 低频冲击 + 余韵
        for i in range(n):
            t = i / _SAMPLE_RATE
            if is_mg:
                env = math.exp(-t * 42.0)
                noise = (rnd.random() * 2 - 1) * env * 0.55
                body = math.sin(2 * math.pi * 180 * t) * env * 0.35
                v = noise + body
            elif is_missile:
                env = min(1.0, t / 0.03) * math.exp(-t * 2.8)
                noise = (rnd.random() * 2 - 1) * env * 0.6
                whoosh = math.sin(2 * math.pi * (220 + 80 * t) * t) * env * 0.25
                v = noise + whoosh
            else:
                env = math.exp(-t * 3.2)
                noise = (rnd.random() * 2 - 1) * env * 0.85
                boom = math.sin(2 * math.pi * 58 * t) * math.exp(-t * 4.5) * 0.7
                crack = (rnd.random() * 2 - 1) * math.exp(-t * 55.0) * 0.9
                v = noise + boom + crack
                # 轻微低通让爆裂更像炮声
                if i > 0:
                    v = v * 0.72 + (out[-2] / 32768.0 if len(out) >= 2 else 0) * 0.28
            s = int(max(-1.0, min(1.0, v * 0.9)) * 32767)
            out += struct.pack("<hh", s, s)
        return SoundBankExtractor._pcm_to_wav(bytes(out), 2, 2, _SAMPLE_RATE), "synth"

    @staticmethod
    def _pcm_to_wav(pcm: bytes, channels: int, width: int, rate: int) -> bytes:
        import io
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(channels)
            w.setsampwidth(width)
            w.setframerate(rate)
            w.writeframes(pcm)
        return buf.getvalue()

    @staticmethod
    def _fade_tail(pcm: bytes, channels: int, width: int, fade_sec: float = 0.12) -> bytes:
        bpf = channels * width
        frames = len(pcm) // bpf
        n = min(frames, int(_SAMPLE_RATE * fade_sec))
        if n <= 0:
            return pcm
        arr = bytearray(pcm)
        start = frames - n
        for i in range(n):
            gain = 1.0 - (i / max(1, n - 1))
            base = (start + i) * bpf
            for c in range(channels):
                off = base + c * 2
                if off + 2 > len(arr):
                    continue
                s = struct.unpack_from("<h", arr, off)[0]
                struct.pack_into("<h", arr, off, int(s * gain))
        return bytes(arr)

    # ---------- 对外接口 ----------
    def extract(self, sound: str, sound_path: str = "", kind: str = "", max_seconds: float = 2.0) -> dict:
        """返回 {wav: bytes, source: 'game'|'synth', sample: str|None, error: str|None}"""
        max_seconds = max(0.2, min(3.0, float(max_seconds or 2.0)))
        max_frames = int(max_seconds * _SAMPLE_RATE)
        kind = (kind or "").strip().lower()
        sample = self._resolve(sound, sound_path, kind)
        cache_key = ""
        if sample is not None:
            try:
                bank_mtime = int(sample.bank.stat().st_mtime)
            except Exception:
                bank_mtime = 0
            raw_key = f"{sample.name}|{max_seconds:.2f}|{sample.frames}|{bank_mtime}|{sample.fmt}"
            cache_key = hashlib.sha1(raw_key.encode("utf-8")).hexdigest()[:16]
            cache_file = self.cache_dir / f"{cache_key}.wav"
            if cache_file.is_file() and cache_file.stat().st_size > 1000:
                try:
                    return {"wav": cache_file.read_bytes(), "source": "game", "sample": sample.name, "error": None}
                except Exception:
                    pass
            with self._lock:
                if cache_file.is_file() and cache_file.stat().st_size > 1000:
                    return {"wav": cache_file.read_bytes(), "source": "game", "sample": sample.name, "error": None}
                pcm = self._decode_with_fmod(sample, max_frames)
                if pcm:
                    # 游戏内大量采样自带较长混响尾巴；这里只截取前段并在尾部淡出，避免开火后长时间拖音
                    pcm = self._fade_tail(pcm, 2, 2, 0.16)
                    wav = self._pcm_to_wav(pcm, 2, 2, _SAMPLE_RATE)
                    try:
                        cache_file.write_bytes(wav)
                    except Exception:
                        pass
                    return {"wav": wav, "source": "game", "sample": sample.name, "error": None}
        # 兜底：程序合成开火音（只在游戏库不可用时使用）
        try:
            wav, src = self._synth_wav(kind or "cannon", min(max_seconds, 1.6))
            err = self._scan_error or self._fmod_error
            return {"wav": wav, "source": src, "sample": sample.name if sample else None, "error": err}
        except Exception as e:
            return {"wav": b"", "source": "none", "sample": None, "error": f"{type(e).__name__}: {e}"}