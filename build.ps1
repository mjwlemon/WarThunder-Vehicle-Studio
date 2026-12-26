$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
python -m PyInstaller --noconfirm --clean --onedir --noconsole --name WTVehicleStudio `
  --paths 'vendor\wtae\wt-asset-explorer-testing' `
  --paths 'vendor\wtae\wt-asset-explorer-testing\dae_core' `
  --add-data 'web;web' `
  --add-data 'vendor\wtae\wt-asset-explorer-testing\wtx;vendor\wtae\wt-asset-explorer-testing\wtx' `
  --add-data 'vendor\wtae\wt-asset-explorer-testing\dae_core;vendor\wtae\wt-asset-explorer-testing\dae_core' `
  --add-data 'vendor\wtae\wt-asset-explorer-testing\lib;vendor\wtae\wt-asset-explorer-testing\lib' `
  --add-data 'vendor\wtae\wt-asset-explorer-testing\lib;lib' `
  --add-data 'vendor\wtae\wt-asset-explorer-testing\res;res' `
  --add-data 'vendor\wop\src;vendor\wop\src' `
  --add-data 'vendor\loc;vendor\loc' `
  --collect-submodules parse --collect-submodules util --collect-submodules wtx `
  --hidden-import wtx.assets --hidden-import webview.platforms.winforms --hidden-import PIL._imaging --hidden-import zstandard `
  --hidden-import core.era_real --hidden-import core.era_bake --hidden-import core.exporter --hidden-import core.ammo --hidden-import core.editor --hidden-import core.version_compat --hidden-import core.mod_reader --hidden-import core.sound_bank `
  --hidden-import construct --hidden-import blk --hidden-import blk.binary --hidden-import blk.text `
  --hidden-import vromfs --hidden-import vromfs.bin --hidden-import vromfs.vromfs `
  app.py
Write-Host 'Build complete: dist\WTVehicleStudio\WTVehicleStudio.exe'