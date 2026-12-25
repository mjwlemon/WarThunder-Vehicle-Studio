# -*- coding: utf-8 -*-
"""WT 载具工坊：桌面客户端（pywebview + 本地 HTTP + Three.js PBR 预览）。"""
from __future__ import annotations

import base64
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.exporter import Studio, find_game_dir
from core.sound_bank import SoundBankExtractor

FROZEN = getattr(sys, "frozen", False)
WEB_DIR = (Path(sys._MEIPASS) / "web") if FROZEN and hasattr(sys, "_MEIPASS") else (ROOT / "web")
DATA_DIR = (Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "WTVehicleStudio") if FROZEN else ROOT
CACHE_DIR = DATA_DIR / "cache"
OUT_DIR = DATA_DIR / "output"
CONFIG_PATH = DATA_DIR / "config.json"

studio: Studio | None = None
studio_lock = threading.Lock()
_sound_extractors: dict[str, SoundBankExtractor] = {}
_sound_lock = threading.Lock()


def get_sound_extractor(st: Studio | None) -> SoundBankExtractor | None:
    if st is None:
        return None
    key = str(st.game_dir)
    with _sound_lock:
        ex = _sound_extractors.get(key)
        if ex is None:
            ex = SoundBankExtractor(st.game_dir, CACHE_DIR)
            _sound_extractors[key] = ex
        return ex


def load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text("utf-8"))
    except Exception:
        return {}


def save_config(cfg: dict):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), "utf-8")


def is_game_root(p: Path) -> bool:
    """离线版根目录必须同时具备这两个文件，工坊才能读到模型与载具目录。"""
    try:
        return (p / "client" / "aces.vromfs.bin").is_file() and (p / "data" / "unit-catalog.json").is_file()
    except Exception:
        return False


def has_aces(p: Path) -> bool:
    try:
        return (p / "client" / "aces.vromfs.bin").is_file()
    except Exception:
        return False


def resolve_game_dir(raw: str) -> tuple[Path | None, str | None, str | None]:
    """把用户填写/选择的路径解析成离线版根目录。

    支持：根目录本身、上一级（例如解压出来的 WarThunderOffline_0.9.5）、
    里面嵌套一层的目录、client / data 子目录、WarThunderOffline.exe 或
    client\\aces.vromfs.bin 文件路径。返回 (路径, 错误提示, 自动定位提示)。
    """
    s = str(raw or "").strip().strip('"').strip("'").strip()
    if not s:
        return None, "还没有填写游戏目录：请点「浏览文件夹…」选择，或把路径粘贴到输入框里。", None
    try:
        s = os.path.expandvars(os.path.expanduser(s))
    except Exception:
        pass
    try:
        p = Path(s)
        exists = p.exists()
    except Exception:
        exists = False
    if not exists:
        return None, f"找不到这个路径：\n{s}\n请检查是否输入正确，或点「浏览文件夹…」重新选择。", None

    cands: list[Path] = []

    def add(c: Path):
        try:
            c = c.resolve()
        except Exception:
            return
        if c not in cands:
            cands.append(c)

    try:
        if p.is_file():
            if p.name.lower() == "aces.vromfs.bin":
                add(p.parent.parent)
            add(p.parent)
        else:
            add(p)
            if p.name.lower() in ("client", "data", "mod", "save", "cache"):
                add(p.parent)
            try:
                subs = [x for x in p.iterdir() if x.is_dir() and not x.name.startswith(".")]
            except Exception:
                subs = []
            inner = {"client", "data", "mod", "save", "cache", "tools", "bin", "backend", "runtime", "work", "工具"}
            subs = [x for x in subs if x.name.lower() not in inner]
            subs.sort(key=lambda x: (0 if re.search(r"(warthunder|war.?thunder|offline|wop)", x.name, re.I) else 1, x.name.lower()))
            for x in subs[:80]:
                add(x)
            # 再往下一层找（只沿着名字像游戏目录的子目录走，避免扫描整个磁盘）
            for x in subs[:80]:
                if re.search(r"(warthunder|war.?thunder|offline|wop)", x.name, re.I):
                    try:
                        for y in x.iterdir():
                            if y.is_dir():
                                add(y)
                    except Exception:
                        pass
    except Exception:
        if p.is_dir():
            add(p)

    near = None
    for c in cands:
        if has_aces(c):
            near = c
            if is_game_root(c):
                note = None
                try:
                    if c != p.resolve():
                        note = f"已自动定位到离线版根目录：{c}"
                except Exception:
                    pass
                return c, None, note
    if near is not None:
        return None, ("这个目录里有 client\\aces.vromfs.bin，但缺少 data\\unit-catalog.json：\n"
                      f"{near}\n可能不是完整的离线版，或选错了文件夹。"
                      "请选择包含 WarThunderOffline.exe、client、data 的那一层。"), None
    return None, ("在这个文件夹里没有找到离线版游戏。\n"
                  "请选择包含 WarThunderOffline.exe、client 和 data 文件夹的那一层（例如 E:\\WarThunderOffline）；"
                  "选它的上一层也可以，工坊会自动往里找。"), None


_suggest_state = {"done": False, "dir": None}


def suggest_game_dir() -> str | None:
    """首次启动时只探测一次常见位置，作为引导页的可选项，不自动跳过设置。"""
    if not _suggest_state["done"]:
        try:
            d = find_game_dir()
        except Exception:
            d = None
        _suggest_state["dir"] = str(d) if d else None
        _suggest_state["done"] = True
    return _suggest_state["dir"]


def pick_folder_dialog(description: str | None = None) -> dict:
    """在 Windows 上弹出系统文件夹选择框（通过 PowerShell + WinForms，避免阻塞界面线程）。"""
    if os.name != "nt":
        return {"ok": False, "error": "当前系统不支持弹出文件夹选择框，请直接粘贴路径。"}
    desc = description or "选择战争雷霆离线版根目录（包含 WarThunderOffline.exe、client、data 的文件夹）"
    script = r'''
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = "__DESC__"
$dlg.ShowNewFolderButton = $false
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.WriteLine("OK")
  [Console]::Out.WriteLine($dlg.SelectedPath)
} else {
  [Console]::Out.WriteLine("CANCEL")
}
'''.replace("__DESC__", desc.replace('"', "'"))
    enc = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(exe):
        exe = "powershell.exe"
    try:
        r = subprocess.run([exe, "-NoProfile", "-STA", "-EncodedCommand", enc],
                           capture_output=True, timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception as e:
        return {"ok": False, "error": f"无法打开文件夹选择框：{type(e).__name__}: {e}"}
    out = (r.stdout or b"").decode("utf-8", errors="replace").replace("\ufeff", "").strip()
    lines = [x.strip() for x in out.splitlines() if x.strip()]
    if lines and lines[0] == "OK" and len(lines) >= 2:
        return {"ok": True, "dir": lines[1]}
    if lines and lines[0] == "CANCEL":
        return {"ok": False, "cancelled": True}
    err = (r.stderr or b"").decode("utf-8", errors="replace").strip()
    return {"ok": False, "error": "文件夹选择框没有正常返回" + (f"：{err[:200]}" if err else "")}


def pick_mod_file_dialog() -> dict:
    """弹出文件选择框选其他人的 MOD 包（.zip 或 mod.json）。"""
    if os.name != "nt":
        return {"ok": False, "error": "当前系统不支持弹出文件选择框，请直接粘贴路径。"}
    script = r'''
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = "选择其他人给的 MOD 文件（.zip 或 mod.json）"
$dlg.Filter = "MOD 压缩包 (*.zip)|*.zip|MOD 描述文件 (mod.json)|mod.json|所有文件 (*.*)|*.*"
if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.WriteLine("OK")
  [Console]::Out.WriteLine($dlg.FileName)
} else {
  [Console]::Out.WriteLine("CANCEL")
}
'''
    enc = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(exe):
        exe = "powershell.exe"
    try:
        r = subprocess.run([exe, "-NoProfile", "-STA", "-EncodedCommand", enc],
                           capture_output=True, timeout=600, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception as e:
        return {"ok": False, "error": f"无法打开文件选择框：{type(e).__name__}: {e}"}
    out = (r.stdout or b"").decode("utf-8", errors="replace").replace("\ufeff", "").strip()
    lines = [x.strip() for x in out.splitlines() if x.strip()]
    if lines and lines[0] == "OK" and len(lines) >= 2:
        return {"ok": True, "file": lines[1]}
    if lines and lines[0] == "CANCEL":
        return {"ok": False, "cancelled": True}
    err = (r.stderr or b"").decode("utf-8", errors="replace").strip()
    return {"ok": False, "error": "文件选择框没有正常返回" + (f"：{err[:200]}" if err else "")}


def get_studio() -> Studio | None:
    """只使用用户已确认保存的目录；首次运行不自动接管，由引导页让用户填写。"""
    global studio
    with studio_lock:
        if studio is None:
            saved = str(load_config().get("game_dir") or "").strip()
            if saved:
                g = Path(saved)
                if is_game_root(g):
                    studio = Studio(g, CACHE_DIR, OUT_DIR)
        return studio


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: bytes, ctype: str):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _file(self, path: Path):
        if not path.is_file():
            self._json({"ok": False, "error": "not found"}, 404)
            return
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if path.suffix == ".js":
            ctype = "text/javascript; charset=utf-8"
        elif path.suffix == ".glb":
            ctype = "model/gltf-binary"
        elif path.suffix in (".html", ".css", ".json"):
            ctype = ctype + "; charset=utf-8"
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(u.path)
        st = get_studio()
        if path == "/api/status":
            saved = str(load_config().get("game_dir") or "").strip() or None
            out = {"ok": True, "gameDir": str(st.game_dir) if st else None,
                   "configured": st is not None, "savedDir": saved,
                   "savedInvalid": saved if (saved and st is None) else None,
                   "logs": st.logs() if st else []}
            if st is not None:
                out["versionInfo"] = st.version_info()
            if st is None:
                sug = suggest_game_dir()
                if sug and (not saved or Path(sug) != Path(saved)):
                    out["suggestedDir"] = sug
            self._json(out)
            return
        if path == "/api/vehicles":
            if st is None:
                self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
                return
            try:
                self._json({"ok": True, "items": st.vehicles(),
                            "modVehicles": st.mod_vehicles(), "mods": st.mod_summaries()})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 500)
            return
        if path == "/api/schema":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            unit = (qs.get("unit") or [""])[0].strip()
            if not unit:
                return self._json({"ok": False, "error": "缺少 unit"}, 400)
            try:
                self._json(st.editor.schema(unit))
            except Exception as e:
                import traceback
                traceback.print_exc()
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        if path == "/api/weapon_meta":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            f = (qs.get("file") or [""])[0].strip()
            if not f:
                return self._json({"ok": False, "error": "缺少 file"}, 400)
            try:
                self._json({"ok": True, "meta": st.editor.weapon_meta(f)})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 500)
            return
        if path == "/api/unit_weapons":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            unit = (qs.get("unit") or [""])[0].strip()
            if not unit:
                return self._json({"ok": False, "error": "缺少 unit"}, 400)
            try:
                self._json(st.editor.unit_weapons(unit))
            except Exception as e:
                import traceback
                traceback.print_exc()
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        if path == "/api/sim_sound":
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            name = (qs.get("name") or [""])[0].strip()
            spath = (qs.get("path") or [""])[0].strip()
            kind = (qs.get("kind") or ["cannon"])[0].strip()
            try:
                sec = float((qs.get("sec") or ["2.0"])[0])
            except Exception:
                sec = 2.0
            try:
                ex = get_sound_extractor(st)
                res = ex.extract(name, spath, kind, sec)
            except Exception as e:
                import traceback
                traceback.print_exc()
                res = {"wav": b"", "source": "none", "sample": None, "error": f"{type(e).__name__}: {e}"}
            if not res.get("wav"):
                return self._json({"ok": False, "error": res.get("error") or "音效提取失败"}, 404)
            body = res["wav"]
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Sim-Sound-Source", str(res.get("source") or "game"))
            self.send_header("X-Sim-Sound-Sample", urllib.parse.quote(str(res.get("sample") or "")))
            if res.get("error"):
                self.send_header("X-Sim-Sound-Warning", urllib.parse.quote(str(res.get("error"))[:200]))
            self.end_headers()
            try:
                self.wfile.write(body)
            except Exception:
                pass
            return
        if path == "/api/era_templates":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            unit = (qs.get("unit") or [""])[0].strip() or None
            force = (qs.get("force") or ["0"])[0] not in ("", "0")
            try:
                self._json(st.export_era_templates(unit, force))
            except Exception as e:
                import traceback
                traceback.print_exc()
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        if path == "/api/module_model":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            unit = (qs.get("unit") or [""])[0].strip()
            kind = (qs.get("kind") or ["xray"])[0].strip() or "xray"
            if not unit:
                return self._json({"ok": False, "error": "缺少 unit"}, 400)
            try:
                self._json(st.export_module_model(unit, kind, bool((qs.get("force") or ["0"])[0] not in ("", "0"))))
            except Exception as e:
                import traceback
                traceback.print_exc()
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        if path == "/api/module_info":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            qs = urllib.parse.parse_qs(u.query)
            unit = (qs.get("unit") or [""])[0].strip()
            if not unit:
                return self._json({"ok": False, "error": "缺少 unit"}, 400)
            try:
                self._json(st.editor.damage_parts(unit))
            except Exception as e:
                import traceback
                traceback.print_exc()
                self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)
            return
        if path.startswith("/exports/"):
            rel = path[len("/exports/"):]
            base = (st.out_dir if st else OUT_DIR).resolve()
            target = (base / rel).resolve()
            if not str(target).lower().startswith(str(base).lower()):
                self._json({"ok": False, "error": "forbidden"}, 403)
                return
            self._file(target)
            return
        if path == "/" or path == "/index.html":
            self._file(WEB_DIR / "index.html")
            return
        if path.startswith("/static/"):
            rel = path[len("/static/"):]
            base = WEB_DIR.resolve()
            target = (base / rel).resolve()
            if not str(target).lower().startswith(str(base).lower()):
                return self._json({"ok": False, "error": "forbidden"}, 403)
            self._file(target)
            return
        self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        global studio
        u = urllib.parse.urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        if u.path == "/api/pick_dir":
            self._json(pick_folder_dialog())
            return
        if u.path == "/api/pick_mod_file":
            self._json(pick_mod_file_dialog())
            return
        if u.path == "/api/pick_mod_dir":
            self._json(pick_folder_dialog("选择其他人给的 MOD 文件夹（里面应有 mod.json）"))
            return
        if u.path == "/api/mod/load":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录，请先在设置里填写游戏目录"}, 400)
            raw_path = str(body.get("path", "")).strip().strip('"').strip("'")
            if not raw_path:
                return self._json({"ok": False, "error": "请输入其他人的 MOD 文件路径（文件夹、.zip 或 mod.json）"}, 400)
            try:
                res = st.load_mod(raw_path)
            except Exception as e:
                import traceback
                traceback.print_exc()
                res = {"ok": False, "error": f"读取 MOD 时出错：{type(e).__name__}: {e}"}
            self._json(res, 200 if res.get("ok") else 400)
            return
        if u.path == "/api/set_game":
            d, err, note = resolve_game_dir(str(body.get("dir", "")))
            if err or d is None:
                self._json({"ok": False, "error": err or "游戏目录无效"}, 400)
                return
            save_config({"game_dir": str(d)})
            with studio_lock:
                studio = Studio(d, CACHE_DIR, OUT_DIR)
                version_info = studio.version_info()
            _suggest_state["done"] = True
            _suggest_state["dir"] = str(d)
            self._json({"ok": True, "gameDir": str(d), "note": note, "versionInfo": version_info})
            return
        if u.path == "/api/mod/create":
            st = get_studio()
            if st is None:
                return self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
            try:
                res = st.editor.create_mod(
                    str(body.get("unit", "")).strip(),
                    str(body.get("modId", "")).strip(),
                    str(body.get("modName", "")).strip(),
                    str(body.get("version", "1.0.0")).strip(),
                    body.get("edits") or {},
                )
            except Exception as e:
                import traceback
                traceback.print_exc()
                res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
            self._json(res)
            return
        if u.path == "/api/export":
            st = get_studio()
            if st is None:
                self._json({"ok": False, "error": "未找到离线版游戏目录"}, 400)
                return
            unit = str(body.get("unit", "")).strip()
            if not unit:
                self._json({"ok": False, "error": "缺少 unit"}, 400)
                return
            try:
                res = st.export(unit, bool(body.get("force")))
            except Exception as e:
                res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
            self._json(res)
            return
        self._json({"ok": False, "error": "not found"}, 404)


def serve():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port


def main():
    if "--decode-blk" in sys.argv:
        # 独立子进程解码单个原生 BLK：规避底层解析库在同进程二次解码时的卡死问题
        i = sys.argv.index("--decode-blk")
        rel, out_path, game = sys.argv[i + 1], Path(sys.argv[i + 2]), Path(sys.argv[i + 3])
        from core.editor import WopDecoder
        try:
            text = WopDecoder(game).decode_rel(rel)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(text, encoding="utf-8")
            print("OK", len(text), flush=True)
        except Exception as e:
            print(f"ERR {type(e).__name__}: {e}", flush=True)
            sys.exit(2)
        return
    if "--serve" in sys.argv:
        srv, port = serve()
        print(port, flush=True)
        threading.Event().wait()
        return
    srv, port = serve()
    url = f"http://127.0.0.1:{port}/"
    try:
        import webview
        webview.create_window("WT 载具工坊 · 离线版模型预览", url, width=1480, height=930,
                              min_size=(1120, 700), background_color="#0d1117")
        webview.start()
    except Exception as e:
        print(f"[WARN] 桌面窗口启动失败：{e}\n用浏览器打开：{url}", flush=True)
        import webbrowser
        webbrowser.open(url)
        threading.Event().wait()


if __name__ == "__main__":
    main()