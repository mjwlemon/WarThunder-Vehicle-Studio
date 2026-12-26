# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_submodules

hiddenimports = ['wtx.assets', 'webview.platforms.winforms', 'PIL._imaging', 'zstandard', 'core.era_real', 'core.era_bake', 'core.exporter', 'core.ammo', 'core.editor', 'core.version_compat', 'core.mod_reader', 'core.sound_bank', 'construct', 'blk', 'blk.binary', 'blk.text', 'vromfs', 'vromfs.bin', 'vromfs.vromfs']
hiddenimports += collect_submodules('parse')
hiddenimports += collect_submodules('util')
hiddenimports += collect_submodules('wtx')


a = Analysis(
    ['app.py'],
    pathex=['vendor/wtae/wt-asset-explorer-testing', 'vendor/wtae/wt-asset-explorer-testing/dae_core'],
    binaries=[],
    datas=[('web', 'web'), ('vendor/wtae/wt-asset-explorer-testing/wtx', 'vendor/wtae/wt-asset-explorer-testing/wtx'), ('vendor/wtae/wt-asset-explorer-testing/dae_core', 'vendor/wtae/wt-asset-explorer-testing/dae_core'), ('vendor/wtae/wt-asset-explorer-testing/lib', 'vendor/wtae/wt-asset-explorer-testing/lib'), ('vendor/wtae/wt-asset-explorer-testing/lib', 'lib'), ('vendor/wtae/wt-asset-explorer-testing/res', 'res'), ('vendor/wop/src', 'vendor/wop/src'), ('vendor/loc', 'vendor/loc')],
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='WTVehicleStudio',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='WTVehicleStudio',
)
