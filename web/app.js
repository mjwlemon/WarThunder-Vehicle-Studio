import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const GROUP_ORDER = ['army', 'aviation', 'helicopters', 'ships', 'boats'];
const GROUP_ZH = { army: '陆军', aviation: '空军', helicopters: '直升机', ships: '海军', boats: '近岸舰艇' };
const COUNTRY_ORDER = ['美国', '德国', '苏联', '英国', '日本', '中国', '意大利', '法国', '瑞典', '以色列'];
const MOD_COUNTRY = '其他载具';

const S = {
  vehicles: [],
  byId: {},
  nav: { country: null, group: null },
  kw: '',
  activeUnit: null,
  activeTab: 'basic',
  schema: null,
  edits: null,
  busy: false,
  loadingSchema: false,
  modelRoot: null,
  previewUnit: null,
  exportResult: null,
  // ERA 真实模块装配
  placements: [],
  nextPlacementId: 1,
  eraPlaceMode: false,
  eraNewId: 'k5_standard',
  eraScale: 1,
  eraSpin: 0,
  eraCatalog: null,
  eraCatalogLoading: null,
  eraCatalogToken: 0,
  eraTemplates: {},
  eraTemplateLoading: {},
  // 外车武器挂载
  mounts: [],
  nextMountId: 1,
  selectedMountId: null,
  mountHelper: null,
  mountGizmoMode: 'translate',
  eraRotateId: null,
  gizmoTarget: null,
  mainBox: null,
  mainLabel: null,
  donorLabel: null,
  donor: {
    unit: null, name: '', meta: null, root: null, box: null,
    parts: [], weapons: [], loading: false, token: 0, search: '', pick: '', error: null,
  },
  // 模块化组件视图
  mod: {
    entered: false,
    colored: true,
    opacity: 1,
    xrayOn: false,
    xrayLoading: false,
    xrayError: null,
    xrayRoot: null,
    xrayUnit: null,
    xrayToken: 0,
    hiddenCats: { stray: true },
    search: '',
    parts: [],           // 全部模块（外观 + 已贴 ERA / 外车挂载武器 + 已加载的 _xray 内部模块）
    extraParts: [],      // 动态绑定到主坦克的 ERA 贴片与外车挂载武器
    meshPart: new Map(), // mesh -> part
    selectedId: null,
    selectedIds: [],     // 组件页多选（A + 左键框选累加）
    aHeld: false,
    boxDrag: null,
    moveLastPos: null,
    gizmoMode: 'translate', // 组件页三轴手柄：translate 移动 / rotate 旋转
    rotateLastQ: null,
    helper: null,
    infoMap: null,
    infoList: null,
    infoUnit: null,
    infoLoading: false,
    infoError: null,
    infoToken: 0,
    savedCamera: null,
    error: null,
  },
  // 其他人给的 MOD（运行时读取，不写入游戏目录）
  modLib: { vehicles: [], summaries: [] },
  // 模拟驾驶（导出前绑定检查）
  sim: {
    running: false, token: 0, finished: false, audioOn: true,
    audioCtx: null, soundCache: new Map(), lastReport: null,
    rig: null, stage: '', stageLabel: '', hudEl: null,
  },
};

/* ================= three.js 场景 ================= */
const canvas = $('viewer');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 5000);
camera.position.set(4, 2.4, 5);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true; controls.dampingFactor = 0.07;
controls.autoRotateSpeed = 1.2; controls.autoRotate = true;
controls.minDistance = 0.5; controls.maxDistance = 200;

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.9;
const keyLight = new THREE.DirectionalLight(0xfff3df, 2.1);
keyLight.position.set(6, 10, 7); keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.bias = -0.0004;
scene.add(keyLight);
scene.add(keyLight.target);
scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x2a2f36, 0.55));
const ground = new THREE.Mesh(new THREE.CircleGeometry(30, 64), new THREE.ShadowMaterial({ opacity: 0.38 }));
ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
const grid = new THREE.GridHelper(60, 60, 0x33465c, 0x1c2733);
grid.material.opacity = 0.5; grid.material.transparent = true; scene.add(grid);

// ERA 贴片分组（独立于 modelRoot，避免切换模型时被误释放）
const eraGroup = new THREE.Group();
scene.add(eraGroup);
// 外车武器挂载：挂载物统一放在场景坐标（与主坦克同一坐标系），可实时改 XYZ
const mountGroup = new THREE.Group();
scene.add(mountGroup);
const labelGroup = new THREE.Group();
scene.add(labelGroup);
// 模拟驾驶的炮口火光/烟雾，全部挂在场景坐标；离开模拟页时清空
const simFxGroup = new THREE.Group();
simFxGroup.name = 'sim_fx_group';
scene.add(simFxGroup);
// 三维三轴操作手柄：挂载武器移动/旋转、ERA 右键自由旋转
const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
function normDeg(v) { v = Number(v) || 0; v = ((v + 180) % 360 + 360) % 360 - 180; return Math.round(v * 10) / 10; }
const gizmo = new TransformControls(camera, canvas);
gizmo.setSize(0.85);
gizmo.setSpace('world');
const gizmoHelper = gizmo.getHelper();
gizmoHelper.visible = false;
// 三轴手柄始终画在模型上层，避免选中车体内部组件时箭头被网格挡住
gizmoHelper.traverse(o => {
  if (o.material) {
    (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => {
      if (m) { m.depthTest = false; m.depthWrite = false; }
    });
  }
  o.renderOrder = 1000;
});
scene.add(gizmoHelper);
// 组件页多选移动用的临时枢轴（只移动选中组件的全部网格，不改模型层级）
const modMoveRoot = new THREE.Object3D();
modMoveRoot.name = 'mod_move_root';
modMoveRoot.visible = false;
scene.add(modMoveRoot);
gizmo.addEventListener('dragging-changed', (e) => {
  controls.enabled = !e.value;
  if (e.value) { controls.autoRotate = false; const ar = $('autoRotate'); if (ar) ar.checked = false; }
  S.gizmoDragging = !!e.value;
  if (S.gizmoTarget && S.gizmoTarget.kind === 'module') {
    if (e.value && S.mod && S.mod.gizmoMode === 'rotate' && gizmo.object) {
      S.mod.rotateLastQ = gizmo.object.quaternion.clone();
    } else if (!e.value && typeof modFinalizeModuleDrag === 'function') {
      modFinalizeModuleDrag();
    }
  }
});
gizmo.addEventListener('objectChange', () => {
  const tgt = S.gizmoTarget, obj = gizmo.object;
  if (!tgt || !obj) return;
  if (tgt.kind === 'mount') {
    const m = findMount(tgt.id); if (!m) return;
    m.pos = [round3(obj.position.x), round3(obj.position.y), round3(obj.position.z)];
    m.rot = [normDeg(obj.rotation.x / MOUNT_DEG), normDeg(obj.rotation.y / MOUNT_DEG), normDeg(obj.rotation.z / MOUNT_DEG)];
    syncMountControlInputs(m);
    updateMountHelper();
  } else if (tgt.kind === 'era') {
    const p = S.placements.find(x => x.id === tgt.id); if (!p) return;
    p.q = [obj.quaternion.x, obj.quaternion.y, obj.quaternion.z, obj.quaternion.w];
  } else if (tgt.kind === 'module') {
    if (!S.mod || !S.mod.entered || !S.mod.selectedIds || !S.mod.selectedIds.length) return;
    if ((S.mod.gizmoMode || 'translate') === 'rotate') {
      const qNow = obj.quaternion.clone();
      const qLast = S.mod.rotateLastQ || new THREE.Quaternion();
      const dq = qNow.clone().multiply(qLast.clone().invert());
      if (dq.angleTo(new THREE.Quaternion()) < 1e-7) return;
      applyModuleRotateDelta(dq, obj.position.clone());
      S.mod.rotateLastQ = qNow;
      modUpdateSelectionHelper();
      return;
    }
    const last = S.mod.moveLastPos;
    if (!last) { S.mod.moveLastPos = obj.position.clone(); return; }
    const delta = obj.position.clone().sub(last);
    if (delta.lengthSq() < 1e-12) return;
    applyModuleMoveDelta(delta);
    S.mod.moveLastPos.copy(obj.position);
    modUpdateSelectionHelper();
  }
});
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let ghostBrick = null;
const ERA_FALLBACK_CLASSES = [
  { class: 'ERA_K_I', label: '接触-1（Kontakt-1）' },
  { class: 'ERA_K_V', label: '接触-5（Kontakt-5）' },
  { class: 'ERA_Relict', label: '化石（Relict）' },
];

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w || canvas.height !== h) {
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(h, 1); camera.updateProjectionMatrix();
  }
}
new ResizeObserver(resize).observe(canvas);
let lastT = performance.now();
function tick(t) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.1, Math.max(0, (t - lastT) / 1000));
  lastT = t; resize();
  if (S.sim && S.sim.running && typeof simTickFx === 'function') simTickFx(t, dt);
  controls.update(); renderer.render(scene, camera);
}
requestAnimationFrame(tick);

/* ================= API ================= */
async function apiGet(path) { const r = await fetch(path); return await r.json(); }
async function apiPost(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return await r.json();
}

/* ================= 左侧两级导航（载具按权重排序） ================= */
function countBy(list, fn) {
  const m = new Map();
  for (const v of list) { const k = fn(v); m.set(k, (m.get(k) || 0) + 1); }
  return m;
}
function brNum(v) { const n = Number(v.br); return Number.isFinite(n) ? n : 0; }
function sortByBr(list) {
  return list.slice().sort((a, b) => brNum(a) - brNum(b) || (Number(a.rank) || 0) - (Number(b.rank) || 0) || a.name.localeCompare(b.name, 'zh'));
}
function setNav(patch) {
  Object.assign(S.nav, patch);
  renderNav();
}
function renderBreadcrumb() {
  const { country, group } = S.nav;
  const parts = [];
  if (country) parts.push('<a data-crumb="all">全部</a>');
  if (country) parts.push(group ? `<a data-crumb="country">${esc(country)}</a>` : `<span>${esc(country)}</span>`);
  if (group) parts.push(`<span>${esc(GROUP_ZH[group] || group)}</span>`);
  $('breadcrumb').innerHTML = parts.length ? parts.join(' / ') : (S.kw ? '全局搜索结果' : '选择国家');
}
function renderNav() {
  renderBreadcrumb();
  const nav = $('navPanel'), vp = $('vehiclePanel'), list = $('vehicleList');
  if (S.kw.trim()) {
    nav.classList.remove('hidden'); vp.classList.add('hidden');
    const kw = S.kw.trim().toLowerCase();
    const hits = sortByBr(S.vehicles.filter(v => v.name.toLowerCase().includes(kw) || v.id.toLowerCase().includes(kw)));
    nav.innerHTML = `<div class="nav-title">找到 ${hits.length} 台（按权重从低到高），点击直接查看</div>` +
      hits.slice(0, 150).map(v => navItemHtml(v.name, `${v.countryLabel} · ${v.groupLabel} · ${v.classLabel} · 权重 ${v.br}${v.isMod ? ' · MOD ' + (v.modName || v.modId || '') : ''}`, 'v:' + v.id)).join('') +
      (hits.length > 150 ? `<div class="nav-title">仅显示前 150 台，请补充关键词</div>` : '');
    return;
  }
  const { country, group } = S.nav;
  if (!country) {
    nav.classList.remove('hidden'); vp.classList.add('hidden');
    const baseList = S.vehicles.filter(v => !v.isMod);
    const counts = countBy(baseList, v => v.countryLabel);
    const names = [...COUNTRY_ORDER.filter(c => counts.has(c)), ...[...counts.keys()].filter(c => !COUNTRY_ORDER.includes(c))];
    const modCount = S.modLib.vehicles.length;
    const modSub = modCount
      ? `已读取 ${modCount} 台载具 · 来自 ${S.modLib.summaries.length} 个 MOD`
      : '点击读取别人给的 MOD 文件';
    nav.innerHTML = `<div class="nav-title">第 1 步 · 选择国家</div>` +
      names.map(c => navItemHtml(c, `${counts.get(c)} 台载具`, 'c:' + c)).join('') +
      `<div class="nav-sep"><span>MOD</span></div>` +
      navItemHtml(MOD_COUNTRY, modSub, 'mod:open');
    return;
  }
  if (country === MOD_COUNTRY) {
    // 其他人的 MOD 载具：不再分军种，直接按权重列出来，顶部提供「读取其他 MOD」
    nav.classList.add('hidden'); vp.classList.remove('hidden');
    const items = sortByBr(S.modLib.vehicles);
    $('listCount').textContent = `${MOD_COUNTRY}（${items.length}）· 权重↑`;
    const srcLines = (S.modLib.summaries || []).map(m => `<div class="mod-src-line">已读取：${esc(m.name || m.id)}${m.version ? ' v' + esc(m.version) : ''} · ${esc(m.vehicleCount)} 台</div>`);
    const warns = [];
    (S.modLib.summaries || []).forEach(m => (m.warnings || []).forEach(w => warns.push(`<div class="mod-warn-line">${esc(w)}</div>`)));
    list.innerHTML =
      `<div class="mod-banner" data-mod-open="1"><b>＋ 读取其他 MOD…</b><span>${items.length ? '再读取一个别人给的 MOD 文件（.zip / 文件夹）' : '还没有读取 MOD，点这里输入 MOD 文件路径'}</span></div>` +
      (srcLines.length || warns.length ? `<div class="mod-src-box">${srcLines.join('')}${warns.join('')}</div>` : '') +
      items.map(v => `
    <div class="v-item ${v.id === S.activeUnit ? 'active' : ''}" data-unit="${esc(v.id)}">
      <div>
        <div class="v-name">${esc(v.name)}</div>
        <div class="v-sub">${esc(v.modName || v.modId || '其他 MOD')}${v.baseName ? ' · 基型 ' + esc(v.baseName) : ''} · ${esc(v.classLabel)}</div>
      </div>
      <div class="v-badges"><span class="badge br">BR ${esc(v.br)}</span><span class="badge">R${esc(v.rank)}</span></div>
    </div>`).join('');
    return;
  }
  const inCountry = S.vehicles.filter(v => !v.isMod && v.countryLabel === country);
  if (!group) {
    nav.classList.remove('hidden'); vp.classList.add('hidden');
    const counts = countBy(inCountry, v => v.group);
    const groups = [...GROUP_ORDER.filter(g => counts.has(g)), ...[...counts.keys()].filter(g => !GROUP_ORDER.includes(g))];
    nav.innerHTML = `<div class="nav-title">第 2 步 · ${esc(country)} · 选择军种</div>` +
      groups.map(g => navItemHtml(GROUP_ZH[g] || g, `${counts.get(g)} 台`, 'g:' + g)).join('');
    return;
  }
  // 载具列表：同一军种下不再按轻/中/重/主战分组，全部载具直接按权重 BR 从低到高排序
  nav.classList.add('hidden'); vp.classList.remove('hidden');
  const items = sortByBr(inCountry.filter(v => v.group === group));
  $('listCount').textContent = `${country} · ${GROUP_ZH[group] || group}（${items.length}）· 权重↑`;
  list.innerHTML = items.map(v => `
    <div class="v-item ${v.id === S.activeUnit ? 'active' : ''}" data-unit="${esc(v.id)}">
      <div>
        <div class="v-name">${esc(v.name)}</div>
        <div class="v-sub">${esc(v.countryLabel)} · ${esc(v.groupLabel)} · ${esc(v.classLabel)}</div>
      </div>
      <div class="v-badges"><span class="badge br">BR ${esc(v.br)}</span><span class="badge">R${esc(v.rank)}</span></div>
    </div>`).join('');
}
function navItemHtml(title, sub, action) {
  return `<div class="nav-item" data-act="${esc(action)}"><div><div class="n">${esc(title)}</div><div class="c">${esc(sub)}</div></div><span class="arrow">›</span></div>`;
}

$('navPanel').addEventListener('click', (e) => {
  const item = e.target.closest('.nav-item');
  if (!item) return;
  const act = item.dataset.act || '';
  if (act === 'mod:open') {
    // 已读过 MOD：点「其他载具」先看列表，列表顶部还有「读取其他 MOD…」入口；没读过才直接弹输入框
    if (S.modLib.vehicles.length) setNav({ country: MOD_COUNTRY, group: null });
    else openModModal();
  }
  else if (act.startsWith('v:')) {
    const v = S.byId[act.slice(2)];
    if (v) selectVehicle(v, true);
  } else if (act.startsWith('c:')) setNav({ country: act.slice(2), group: null });
  else if (act.startsWith('g:')) setNav({ group: act.slice(2) });
});
$('vehicleList').addEventListener('click', (e) => {
  if (e.target.closest('[data-mod-open]')) { openModModal(); return; }
  const item = e.target.closest('.v-item');
  if (!item) return;
  const v = S.byId[item.dataset.unit];
  if (v) selectVehicle(v);
});
$('breadcrumb').addEventListener('click', (e) => {
  const a = e.target.closest('[data-crumb]');
  if (!a) return;
  if (a.dataset.crumb === 'all') setNav({ country: null, group: null });
  else if (a.dataset.crumb === 'country') setNav({ group: null });
});
$('backBtn').addEventListener('click', () => {
  if (S.nav.country === MOD_COUNTRY) setNav({ country: null, group: null });
  else setNav({ group: null });
});
$('search').addEventListener('input', (e) => { S.kw = e.target.value; renderNav(); });

/* ================= 选择载具 ================= */
function setSidebarCollapsed(collapsed) {
  const sb = $('sidebar'), btn = $('sidebarToggle');
  if (!sb || !btn) return;
  sb.classList.toggle('collapsed', !!collapsed);
  btn.textContent = collapsed ? '☰ 载具列表' : '⟨ 收起列表';
  btn.title = collapsed ? '展开左侧载具列表' : '收起左侧载具列表';
  btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  // 侧栏宽度动画结束后让 3D 视口按新宽度重算一次
  setTimeout(() => { if (typeof resize === 'function') resize(); }, 260);
}
$('sidebarToggle').addEventListener('click', () => {
  setSidebarCollapsed(!$('sidebar').classList.contains('collapsed'));
});

/* 编辑层面板宽度可左右拖动，双击恢复默认 */
const EDITOR_W_DEFAULT = 392, EDITOR_W_MIN = 300, EDITOR_W_MAX = 760;
function applyEditorWidth(width, save = true) {
  const panel = $('editorPanel');
  if (!panel) return;
  const maxByWindow = Math.max(EDITOR_W_MIN, window.innerWidth - 260);
  const w = Math.round(Math.max(EDITOR_W_MIN, Math.min(EDITOR_W_MAX, maxByWindow, width || EDITOR_W_DEFAULT)));
  panel.style.width = w + 'px';
  if (save) { try { localStorage.setItem('wt_editor_panel_width', String(w)); } catch (_) {} }
  if (typeof resize === 'function') requestAnimationFrame(() => resize());
}
(function initEditorResizer() {
  const panel = $('editorPanel'), rz = $('editorResizer');
  if (!panel || !rz) return;
  try {
    const saved = Number(localStorage.getItem('wt_editor_panel_width'));
    if (saved >= EDITOR_W_MIN) applyEditorWidth(saved, false);
  } catch (_) {}
  let dragging = false, startX = 0, startW = 0;
  rz.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX;
    startW = panel.getBoundingClientRect().width;
    document.body.classList.add('editor-resizing');
    try { rz.setPointerCapture(e.pointerId); } catch (_) {}
    e.preventDefault();
  });
  rz.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    // 左边缘往左拖 → 面板变宽；往右拖 → 面板变窄
    applyEditorWidth(startW + (startX - e.clientX));
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('editor-resizing');
    try { if (rz.hasPointerCapture(e.pointerId)) rz.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  rz.addEventListener('pointerup', endDrag);
  rz.addEventListener('pointercancel', endDrag);
  rz.addEventListener('dblclick', () => applyEditorWidth(EDITOR_W_DEFAULT));
  window.addEventListener('resize', () => {
    const cur = parseFloat(panel.style.width);
    if (cur) applyEditorWidth(cur, false);
  });
})();

function selectVehicle(v, fromSearch = false) {
  if (fromSearch) { S.kw = ''; $('search').value = ''; S.nav = { country: v.isMod ? MOD_COUNTRY : v.countryLabel, group: v.isMod ? null : v.group }; renderNav(); }
  else if (v.isMod && S.nav.country !== MOD_COUNTRY) { S.nav = { country: MOD_COUNTRY, group: null }; renderNav(); }
  S.activeUnit = v.id;
  S.previewUnit = null;
  resetVehicleInteractions();
  S.edits = null; S.schema = null; S.exportResult = null; S.activeTab = 'basic';
  $('vName').textContent = v.name;
  const modMeta = v.isMod
    ? ` · 来自 MOD「${v.modName || v.modId || '未知'}」${v.baseName ? ' · 基型 ' + v.baseName : ''}`
    : '';
  $('vMeta').textContent = `${v.countryLabel} · ${v.groupLabel} · ${v.classLabel} · 等级 ${v.rank} · 权重 ${v.br}${modMeta}`;
  $('welcome').classList.add('hidden');
  renderNav();
  // 3D 与编辑层并行加载；模型加载成功后自动收起左侧载具列表
  exportAndShow(v.id, { collapseSidebar: true });
  loadSchema(v.id);
}

async function exportAndShow(unit, opts = {}) {
  if (S.busy) return;
  S.busy = true;
  showLoading('正在导出模型…', '首次打开需建立资产索引（约 1–3 分钟），之后每台约 5–15 秒；全程只读游戏文件');
  try {
    const res = await apiPost('/api/export', { unit, force: !!opts.force });
    if (!res.ok) throw new Error(res.error || '导出失败');
    await loadGlb(res.url, opts.label || unit);
    if (opts.collapseSidebar) setSidebarCollapsed(true);
  } catch (e) {
    showLoading('出错了', e.message || String(e), 2200);
  } finally {
    S.busy = false;
    $('loading').classList.add('hidden');
  }
}
function showLoading(title, sub, autoHide = 0) {
  $('loadingTitle').textContent = title; $('loadingSub').textContent = sub || '';
  $('loading').classList.remove('hidden');
  if (autoHide) setTimeout(() => $('loading').classList.add('hidden'), autoHide);
}
function disposeModel() {
  clearArmorHighlight();
  disposeArmorXray();
  if (!S.modelRoot) return;
  S.modelRoot.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => {
        for (const k of Object.keys(m)) { const val = m[k]; if (val && val.isTexture) val.dispose(); }
        m.dispose();
      });
    }
  });
  scene.remove(S.modelRoot); S.modelRoot = null;
}
function computeRobustBox(root) {
  // 用全体顶点抽样 + 0.4%/99.6% 分位，忽略隐藏弹架/备用天线等离群网格，避免整辆坦克被抬离地面或镜头拉太远
  root.updateMatrixWorld(true);
  const meshes = [];
  let total = 0;
  root.traverse(o => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes || !o.geometry.attributes.position) return;
    const cnt = o.geometry.attributes.position.count;
    if (cnt > 0) { meshes.push(o); total += cnt; }
  });
  if (!meshes.length) return new THREE.Box3().setFromObject(root);
  const stride = Math.max(1, Math.ceil(total / 70000));
  const xs = [], ys = [], zs = [];
  const v = new THREE.Vector3();
  let base = 0;
  for (const o of meshes) {
    const attr = o.geometry.attributes.position, cnt = attr.count;
    for (let i = 0; i < cnt; i++) {
      if ((base + i) % stride !== 0) continue;
      v.fromBufferAttribute(attr, i).applyMatrix4(o.matrixWorld);
      if (Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)) { xs.push(v.x); ys.push(v.y); zs.push(v.z); }
    }
    base += cnt;
  }
  if (xs.length < 8) return new THREE.Box3().setFromObject(root);
  const pct = (arr, q) => { arr.sort((a, b) => a - b); return arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))))]; };
  const lo = 0.004, hi = 0.996;
  const box = new THREE.Box3(
    new THREE.Vector3(pct(xs.slice(), lo), pct(ys.slice(), lo), pct(zs.slice(), lo)),
    new THREE.Vector3(pct(xs.slice(), hi), pct(ys.slice(), hi), pct(zs.slice(), hi))
  );
  const sz = box.getSize(new THREE.Vector3());
  if (box.isEmpty() || sz.x < 0.1 || sz.y < 0.1 || sz.z < 0.1) return new THREE.Box3().setFromObject(root);
  return box;
}
async function loadGlb(url, label) {
  stopSimDrive(true);
  $('loadingTitle').textContent = '正在加载模型…';
  const gltf = await new GLTFLoader().loadAsync(url + '?t=' + Date.now());
  if (S.mod.entered) exitModuleView();
  resetModuleState();
  disposeModel();
  const root = gltf.scene;
  root.traverse(o => {
    if (o.isMesh) {
      o.castShadow = true; o.receiveShadow = true;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => {
        if (m && 'envMapIntensity' in m) m.envMapIntensity = 1.0;
      });
    }
  });
  scene.add(root); S.modelRoot = root;
  root.updateMatrixWorld(true);
  const box = computeRobustBox(root);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  root.position.x -= center.x; root.position.z -= center.z; root.position.y -= box.min.y;
  root.updateMatrixWorld(true);
  S.mainBox = box.clone().translate(root.position);
  syncPlacementsToScene();
  const dist = maxDim * 1.55;
  camera.position.set(dist * 0.72, maxDim * 0.46, dist * 0.78);
  camera.near = Math.max(maxDim / 2000, 0.01); camera.far = maxDim * 40; camera.updateProjectionMatrix();
  controls.target.set(0, size.y * 0.42, 0); controls.minDistance = maxDim * 0.35; controls.maxDistance = maxDim * 6; controls.update();
  keyLight.position.set(maxDim * 1.2, maxDim * 2.0, maxDim * 1.4);
  keyLight.target.position.set(0, 0, 0);
  Object.assign(keyLight.shadow.camera, { left: -maxDim * 1.2, right: maxDim * 1.2, top: maxDim * 1.2, bottom: -maxDim * 1.2 });
  keyLight.shadow.camera.updateProjectionMatrix();
  setMainLabel();
  if (S.donor.root) { positionDonorBesideMain(); frameMainAndDonor(); }
  let tris = 0, meshes = 0; const mats = new Set();
  root.traverse(o => {
    if (o.isMesh) {
      meshes++;
      const g = o.geometry;
      tris += g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && mats.add(m.uuid));
    }
  });
  $('modelStats').classList.remove('hidden');
  $('modelStats').innerHTML = `<b>${esc(label)}</b><br>三角面 ${Math.round(tris).toLocaleString()} · 网格 ${meshes} · 材质 ${mats.size}` +
    `<br>尺寸 ${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} m`;
  applyWireframe($('wireframe').checked);
  if (S.activeTab === 'modules' && S.schema) {
    if (enterModuleView()) renderTab();
  } else if (S.activeTab === 'sim' && S.schema) {
    renderTab();
  }
}
function applyWireframe(on) {
  if (!S.modelRoot) return;
  S.modelRoot.traverse(o => {
    if (o.isMesh && o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => { if (m && 'wireframe' in m) m.wireframe = on; });
  });
  if (S.mod && S.mod.xrayRoot) {
    S.mod.xrayRoot.traverse(o => {
      if (o.isMesh && o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => { if (m && 'wireframe' in m) m.wireframe = on; });
    });
  }
}

/* ================= 编辑层 ================= */
async function loadSchema(unit) {
  S.loadingSchema = true;
  $('editorEmpty').classList.remove('hidden');
  $('editorEmpty').innerHTML = '正在读取载具配置与游戏组件库…<br/>首次读取某台载具约需几秒';
  $('editorBody').classList.add('hidden');
  $('editorSub').textContent = '读取中…';
  try {
    const s = await apiGet('/api/schema?unit=' + encodeURIComponent(unit));
    if (S.activeUnit !== unit) return;
    if (!s.ok) throw new Error(s.error || '读取失败');
    S.schema = s;
    if (!s.supported) {
      $('editorEmpty').innerHTML = `${esc(s.name || unit)}<br/><br/>${esc(s.reason || '暂不支持该载具类型')}`;
      $('editorSub').textContent = '未接入此类型';
      return;
    }
    S.edits = freshEdits(s);
    S.activeTab = 'basic';
    $('editorSub').textContent = `${s.name} · ${s.info.classLabel}`;
    $('editorEmpty').classList.add('hidden');
    $('editorBody').classList.remove('hidden');
    $('resetEdits').classList.remove('hidden');
    renderTab();
  } catch (e) {
    $('editorEmpty').innerHTML = `读取配置失败：<br/>${esc(e.message || e)}`;
    $('editorSub').textContent = '读取失败';
  } finally {
    S.loadingSchema = false;
  }
}
function freshEdits(s) {
  return {
    displayName: `${s.name} 改`,
    rank: s.info.rank,
    battleRating: s.info.br,
    silver: '', research: '',
    basic: {}, weapons: {}, armor: {}, sound: {},
    eraPreset: null, model: null,
  };
}

const TAB_BUILDERS = {
  basic: buildBasic, weapons: buildWeapons, armor: buildArmor, era: buildEra, mount: buildMount,
  modules: buildModules, sound: buildSound, model: buildModel, sim: buildSim, export: buildExport,
};
function renderTab() {
  const s = S.schema, e = S.edits;
  if (!s || !e) return;
  clearArmorHighlight();
  if (S.activeTab === 'modules') {
    if (!S.mod.entered) enterModuleView();
  } else if (S.mod.entered) {
    exitModuleView();
  }
  document.querySelectorAll('#editorTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === S.activeTab));
  document.querySelectorAll('.tab-page').forEach(p => p.classList.add('hidden'));
  const page = $('tab-' + S.activeTab);
  page.classList.remove('hidden');
  page.innerHTML = '';
  TAB_BUILDERS[S.activeTab](page, s, e);
  syncGizmoAttachment();
}
$('editorTabs').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-tab]');
  if (!b) return;
  if (S.activeTab === 'sim' && b.dataset.tab !== 'sim') stopSimDrive(true);
  if (b.dataset.tab !== S.activeTab) exitModes(true);
  S.activeTab = b.dataset.tab;
  renderTab();
});
$('resetEdits').addEventListener('click', () => {
  if (!S.schema) return;
  stopSimDrive(true);
  exitModes(true);
  S.placements = []; S.nextPlacementId = 1; clearEraGroup();
  clearMountedWeapons();
  S.edits = freshEdits(S.schema);
  S.exportResult = null;
  renderTab();
});

function numField(label, cur, base, onChange, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const lab = document.createElement('label'); lab.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'number'; inp.step = opts.step || 'any';
  inp.value = cur ?? '';
  inp.placeholder = base ?? '';
  if (opts.min !== undefined) inp.min = opts.min;
  if (opts.max !== undefined) inp.max = opts.max;
  inp.addEventListener('input', () => {
    onChange(inp.value);
    inp.classList.toggle('dirty', inp.value !== '' && inp.value !== String(base ?? ''));
  });
  wrap.append(lab, inp);
  return wrap;
}
function textField(label, value, onChange, opts = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'field' + (opts.wide ? ' field-wide' : '');
  const lab = document.createElement('label'); lab.textContent = label;
  const inp = document.createElement('input');
  inp.type = 'text'; inp.value = value ?? '';
  if (opts.list) { inp.setAttribute('list', opts.list); }
  if (opts.placeholder) inp.placeholder = opts.placeholder;
  inp.addEventListener('input', () => { onChange(inp.value); inp.classList.toggle('dirty', true); });
  wrap.append(lab, inp);
  return wrap;
}

/* ---------- 基础 ---------- */
function buildBasic(page, s, e) {
  const sec1 = document.createElement('div'); sec1.className = 'section';
  sec1.innerHTML = '<div class="section-title">载具条目 <span class="chip">vehicles.json</span></div>';
  sec1.append(
    textField('显示名称', e.displayName, v => e.displayName = v, { wide: true }),
    numField('等级', e.rank, s.info.rank, v => e.rank = v, { min: 1, max: 9, step: 1 }),
    numField('权重 BR', e.battleRating, s.info.br, v => e.battleRating = v, { min: 1, max: 15, step: 0.3 }),
    textField('银狮价格', e.silver, v => e.silver = v, { placeholder: `默认沿用基型`, wide: true }),
    textField('研发点需求', e.research, v => e.research = v, { placeholder: `默认沿用基型`, wide: true }),
  );
  page.append(sec1);

  const sec2 = document.createElement('div'); sec2.className = 'section';
  sec2.innerHTML = '<div class="section-title">机动与物理 <span class="chip">原生 BLK</span></div>';
  const b = s.basic;
  const mk = (label, key, opts) => numField(label, e.basic[key] ?? b[key], b[key], v => { if (v === '' || v === String(b[key])) delete e.basic[key]; else e.basic[key] = v; }, opts);
  sec2.append(
    mk('战斗全重 (kg)', 'mass', { step: 10 }),
    mk('最大前进速度 (km/h)', 'maxFwdSpeed'),
    mk('最大倒车速度 (km/h)', 'maxRevSpeed'),
    mk('最大加速度', 'maxAccel'),
    mk('最大减速度', 'maxDecel'),
    mk('炮塔最大转速 (°/s)', 'maxAngSpeed'),
    mk('发动机功率 (hp)', 'horsePowers', { step: 5 }),
    mk('最大转速 (RPM)', 'maxRPM', { step: 10 }),
  );
  page.append(sec2);
  const note = document.createElement('div'); note.className = 'section-note';
  note.textContent = '橙色边框表示该项已被修改。未改动的字段保持基型原值。';
  page.append(note);
}

/* ---------- 武器 ---------- */
const ROLE_HINT = { gunner0: '主炮', '': '武器' };
function weaponRole(w, idx) {
  if (idx === 0) return '主炮';
  const g = (w.triggerGroup || '').toLowerCase();
  if (g === 'coaxial') return '同轴机枪';
  if (g === 'antiaircraft' || g === 'aa') return '防空机枪';
  return idx === 1 ? '同轴机枪 / 副武器' : `机枪 / 副武器 #${idx}`;
}
function metaLine(meta) {
  if (!meta) return '';
  if (meta.error) return `<div class="meta-line" style="color:#ff9b9b">读取失败：${esc(meta.error)}</div>`;
  const parts = [];
  if (meta.caliberMm) parts.push(`口径 <b>${esc(meta.caliberMm)} mm</b>`);
  if (meta.sound) parts.push(`开火音效 <b>${esc(meta.sound)}</b>`);
  if (meta.soundInside) parts.push(`车内 <b>${esc(meta.soundInside)}</b>`);
  if (meta.fxType) parts.push(`枪口特效 <b>${esc(meta.fxType)}</b>`);
  if (meta.shotFreq) parts.push(`射击间隔 <b>${esc(meta.shotFreq)} s</b>`);
  return `<div class="meta-line">${parts.join(' · ') || '—'}</div>`;
}
function buildWeapons(page, s, e) {
  const cat = s.weaponCatalog || { main: [], mg: [], calibers: [] };
  s.weapons.forEach((w, idx) => {
    const card = document.createElement('div'); card.className = 'weapon-card';
    card.innerHTML = `<div class="weapon-head"><span class="weapon-role">${idx === 0 ? '主炮' : '武器 #' + idx + ' · ' + esc(w.triggerGroup || w.trigger || '')}</span><span class="chip">trigger ${esc(w.trigger || '')}</span></div>` +
      `<div class="weapon-file">当前：${esc(w.file)}</div>`;
    const metaBox = document.createElement('div');
    metaBox.innerHTML = metaLine(w.meta);
    card.append(metaBox);

    const selected = e.weapons[idx] || w.file;
    if (idx === 0) {
      // 口径筛选
      const row = document.createElement('div'); row.className = 'field field-wide';
      const lab = document.createElement('label'); lab.textContent = '按口径筛选';
      const calSel = document.createElement('select');
      calSel.innerHTML = `<option value="">全部口径（${cat.main.length} 门）</option>` +
        cat.calibers.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      row.append(lab, calSel); card.append(row);

      const row2 = document.createElement('div'); row2.className = 'field field-wide';
      const lab2 = document.createElement('label'); lab2.textContent = '选择主炮（游戏内武器资产）';
      const sel = document.createElement('select');
      const fill = (cal) => {
        const list = cat.main.filter(x => !cal || x.caliber === cal);
        sel.innerHTML = list.map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('');
        if (!list.some(x => x.id === selected)) {
          const opt = document.createElement('option'); opt.value = selected; opt.textContent = selected + '（当前）'; sel.prepend(opt);
        }
        sel.value = selected;
      };
      fill('');
      calSel.addEventListener('change', () => fill(calSel.value));
      sel.addEventListener('change', async () => {
        if (sel.value === w.file) delete e.weapons[idx]; else e.weapons[idx] = sel.value;
        sel.classList.toggle('dirty', sel.value !== w.file);
        metaBox.innerHTML = '<div class="meta-line">正在读取武器 BLK…</div>';
        try {
          const r = await apiGet('/api/weapon_meta?file=' + encodeURIComponent(sel.value));
          metaBox.innerHTML = metaLine(r.meta || { error: r.error || '读取失败' }) + ' <div class="meta-line">（已选新武器：生成模组时单位 BLK 的 commonWeapons.blk 将指向它，开火音效/枪口特效随该武器原生绑定）</div>';
        } catch (err) { metaBox.innerHTML = metaLine({ error: String(err) }); }
      });
      row2.append(lab2, sel); card.append(row2);
    } else {
      const row = document.createElement('div'); row.className = 'field field-wide';
      const lab = document.createElement('label'); lab.textContent = '选择机枪（游戏内武器资产）';
      const sel = document.createElement('select');
      const list = cat.mg;
      sel.innerHTML = list.map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('');
      if (!list.some(x => x.id === selected)) {
        const opt = document.createElement('option'); opt.value = selected; opt.textContent = selected + '（当前）'; sel.prepend(opt);
      }
      sel.value = selected;
      sel.addEventListener('change', async () => {
        if (sel.value === w.file) delete e.weapons[idx]; else e.weapons[idx] = sel.value;
        sel.classList.toggle('dirty', sel.value !== w.file);
        metaBox.innerHTML = '<div class="meta-line">正在读取武器 BLK…</div>';
        try {
          const r = await apiGet('/api/weapon_meta?file=' + encodeURIComponent(sel.value));
          metaBox.innerHTML = metaLine(r.meta || { error: r.error || '读取失败' });
        } catch (err) { metaBox.innerHTML = metaLine({ error: String(err) }); }
      });
      row.append(lab, sel); card.append(row);
    }
    page.append(card);
  });
  if (S.mounts.length) {
    const sec = document.createElement('div'); sec.className = 'section';
    sec.innerHTML = `<div class="section-title">已安装的挂载武器 <span class="chip">${S.mounts.length} 件 · 已绑定主坦克</span></div>`;
    const tip = document.createElement('div'); tip.className = 'section-note'; tip.style.marginTop = '0'; tip.style.marginBottom = '7px';
    tip.textContent = '这些武器已安装在主坦克上并绑定：模型会保留在所有编辑页面里，本列表会与「挂载」页实时同步。删除或调整位置请回到「挂载」页操作。';
    sec.append(tip);
    S.mounts.forEach(m => {
      const card = document.createElement('div'); card.className = 'weapon-card';
      const chips = [`<span class="chip">${m.pair ? '左右成对 · 间距 ' + Number(m.spacing ?? m.initSpacing ?? 0).toFixed(2) + 'm' : '外车绑定'}</span>`,
        m.weaponType === 'missile' ? '<span class="chip">导弹发射架</span>' : '',
        m.weaponType === 'missile' && m.weaponFile ? `<span class="chip">${esc(m.weaponLabel || '导弹')} ×${esc(m.weaponBullets || (m.weaponShells || []).length || '?')}</span>` : ''].join('');
      card.innerHTML = `<div class="weapon-head"><span class="weapon-role">${esc(m.label)}</span><span>${chips}</span></div>` +
        `<div class="weapon-file">来自 ${esc(m.sourceName || m.sourceUnit || '供体')} · 节点 ${esc(m.nodeName)}${m.weaponFile ? ' · ' + esc(m.weaponFile) : ''}</div>` +
        `<div class="meta-line">状态 <b>已安装并绑定主坦克</b> · 模型与音效/发射数据随挂载保留；返回「挂载」页可删除或调整 XYZ 与旋转。</div>`;
      if (m.weaponType === 'missile' && (m.weaponShells || []).length) {
        const sh = document.createElement('div'); sh.className = 'meta-line';
        sh.innerHTML = '可选弹药：' + m.weaponShells.map(s => `<b>${esc(s.name || s.label || s.id || '导弹')}</b>`).join(' / ');
        card.append(sh);
      }
      const btnRow = document.createElement('div'); btnRow.className = 'btn-row'; btnRow.style.marginTop = '7px';
      const goBtn = document.createElement('button'); goBtn.className = 'btn ghost small'; goBtn.textContent = '到「挂载」页调整 / 删除';
      goBtn.addEventListener('click', () => { S.activeTab = 'mount'; exitModes(true); renderTab(); });
      btnRow.append(goBtn); card.append(btnRow);
      sec.append(card);
    });
    page.prepend(sec);
  }
  const note = document.createElement('div'); note.className = 'section-note';
  note.textContent = S.mounts.length
    ? '说明：上方「已安装的挂载武器」是从供体坦克提取并绑定到主坦克上的真实模型，会一直保留到你在「挂载」页删除；下方是主坦克原生武器槽（换 BLK 会改变口径、弹道、音效与射速）。'
    : '说明：武器 BLK 自带口径、弹道、开火音效（sound / sound_inside）、枪口特效（fxType）与射速。换武器 = 同时换炮管口径表现、音效绑定与射击节奏；模型上的炮管外形不会自动改变。';
  page.append(note);
}

/* ---------- 装甲 / ERA ---------- */
const ARMOR_ZH = { hull: '车体', turret: '炮塔', mask: '炮盾', body_shields: '车体附加装甲', superstructure: '上部结构' };
const ARMOR_PART_ZH = {
  body_front_dm: '前部', body_back_dm: '后部', body_side_dm: '侧面', body_bottom_dm: '底部', body_top_dm: '顶部',
  gun_barrel: '炮管', driver_hatch: '驾驶员舱盖', cannon_breech: '炮闩', fuel_tanks: '油箱', fuel_tanks_exterior: '外挂油箱',
  body_screens: '车体侧屏', body_side_screens: '车体侧屏', crew: '乘员', gun: '火炮', equipment_body_turret: '车体/炮塔设备',
  turret_front_dm: '炮塔前部', turret_back_dm: '炮塔后部', turret_side_dm: '炮塔侧面', turret_top_dm: '炮塔顶部', turret_bottom_dm: '炮塔底部',
  turret_07_top_dm: '炮塔顶部附加', turret_07_side_dm: '炮塔侧面附加', turret_07_bottom_dm: '炮塔底部附加',
  mask_dm: '炮盾', gun_mask_dm: '炮盾', cannon_breech_dm: '炮闩',
};
function armorLabel(a) {
  const segs = a.path.split('/').slice(1);
  const top = segs[0];
  if (a.isEra || top.startsWith('era_')) {
    const where = top.includes('turret') ? '炮塔' : top.includes('hull') ? '车体' : top.replace(/^era_/, '');
    return `ERA 挂点 · ${where}`;
  }
  const partZh = (name) => {
    if (ARMOR_PART_ZH[name]) return ARMOR_PART_ZH[name];
    const m = name.match(/^(gun_barrel)_(\d+)/);
    if (m) return `炮管段 ${Number(m[2])}`;
    const m2 = name.match(/^(turret|hull)_(\d+)_(front|side|top|bottom|back)/);
    if (m2) return `${m2[1] === 'turret' ? '炮塔' : '车体'}${m2[2]}号 · ${{ front: '前', side: '侧', top: '顶', bottom: '底', back: '后' }[m2[3]]}`;
    return name.replace(/_dm$/, '').replace(/_/g, ' ');
  };
  if (ARMOR_ZH[top] && segs.length === 1) return ARMOR_ZH[top];
  if (segs.length > 1) return `${ARMOR_ZH[top] || top} / ${partZh(segs.slice(1).join('/'))}`;
  return ARMOR_ZH[top] || partZh(top);
}
/* ---------- 装甲段点击高亮 ---------- */
const ARMOR_HL_HINT = '点击装甲段可在模型上高亮对应部位（再点一次取消）';
function armorNorm(s) {
  let n = String(s || '').trim().toLowerCase();
  n = n.split('/').pop();
  n = stripModSuffix(n).replace(/_mesh$/, '');
  return n;
}
function armorInfo(a) {
  const segs = String((a && a.path) || '').split('/').filter(Boolean);
  return {
    leaf: armorNorm((a && a.name) || segs[segs.length - 1] || ''),
    parent: armorNorm(segs[1] || segs[0] || ''),
    full: String((a && a.path) || '').toLowerCase(),
  };
}
function armorCandidateKeys(a) {
  const p = String((a && a.path) || ''), out = new Set();
  const add = (path, name) => {
    if (name) { const n = armorNorm(name); if (n) out.add(n); }
    if (path) { const n = armorNorm(path.split('/').pop()); if (n) out.add(n); }
  };
  add(p, a && a.name);
  for (const x of ((S.schema && S.schema.armor) || [])) {
    if (x && x.path && x.path.startsWith(p + '/')) add(x.path, x.name);
  }
  return out;
}
function armorMeshLabel(m) { return armorNorm(modLogicalName(m)) + ' ' + armorNorm(m.name); }
function armorMatchExact(root, keys) {
  const out = [];
  if (!root) return out;
  root.traverse(o => {
    if (!o.isMesh) return;
    if (keys.has(armorNorm(modLogicalName(o))) || keys.has(armorNorm(o.name))) out.push(o);
  });
  return out;
}
function armorMatchEra(root, info) {
  const out = [];
  if (!root) return out;
  const txt = info.full + ' ' + info.leaf;
  const wantTurret = /turret/.test(txt), wantHull = /hull|body/.test(txt);
  root.traverse(o => {
    if (!o.isMesh) return;
    const n = armorMeshLabel(o);
    if (!/(^|_)era(_|$)|ex_era/.test(n)) return;
    if (wantTurret && !/turret/.test(n)) return;
    if (wantHull && !/hull/.test(n)) return;
    out.push(o);
  });
  if (!out.length && (wantTurret || wantHull)) {
    root.traverse(o => { if (o.isMesh && /(^|_)era(_|$)|ex_era/.test(armorMeshLabel(o))) out.push(o); });
  }
  return out;
}
function armorFamilyMeshes(root, re) {
  const out = [];
  if (!root) return out;
  root.traverse(o => { if (o.isMesh && re.test(armorMeshLabel(o))) out.push(o); });
  return out;
}
function armorPickPrimary(root, kind) {
  const re = kind === 'turret' ? /^(bone_turret|turret)(_\d+)?$/ : /^(@?root|hull|body|bone_body|upper_hull|lower_hull)(_\d+)?$/;
  const out = [];
  if (!root) return out;
  root.traverse(o => {
    if (!o.isMesh) return;
    const names = [armorNorm(modLogicalName(o)), armorNorm(o.name), String(modLogicalName(o) || '').toLowerCase(), String(o.name || '').toLowerCase()];
    if (names.some(n => re.test(n))) out.push(o);
  });
  return out;
}
function armorInternalFirst(info) {
  const txt = info.full + ' ' + info.leaf;
  return /breech|autoload|crew|fuel|engine|transmission|power_block|radiator|ammo|equipment|electronic|radio|composite|hull_cha|firewall/.test(txt);
}
function armorMatchAppFamily(root, info) {
  const txt = info.full + ' ' + info.leaf, leaf = info.leaf;
  let meshes = [], approx = false;
  if (/track/.test(txt)) meshes = armorFamilyMeshes(root, /^track/);
  else if (/decor|lantern/.test(txt)) { meshes = armorFamilyMeshes(root, /decor|lantern/); approx = true; }
  else if (/skirt/.test(txt)) meshes = armorFamilyMeshes(root, /skirt|ex_armor_[lr]/);
  else if (/spaced_armor/.test(txt)) { meshes = armorFamilyMeshes(root, /ex_armor|ex_skirt/); approx = true; }
  else if (/sensor|sight|optic|panoramic/.test(txt)) { meshes = armorFamilyMeshes(root, /optic|sight|sensor|commander|gunner/); approx = true; }
  else if (/gun_mask/.test(txt)) {
    meshes = armorFamilyMeshes(root, /gun_mask|mask/);
    if (!meshes.length) meshes = armorFamilyMeshes(root, /bone_gun/);
    if (!meshes.length) meshes = armorFamilyMeshes(root, /gun_barrel/);
    approx = true;
  }
  else if (/gun_barrel|(^|[\/_])gun($|[\/_])/.test(txt)) meshes = armorFamilyMeshes(root, /gun_barrel/);
  else if (/^turret/.test(leaf) || (info.parent === 'turret' && !/hull|body/.test(leaf))) { meshes = armorPickPrimary(root, 'turret'); approx = true; }
  else if (/body|hull|firewall|superstructure|rha/.test(txt)) { meshes = armorPickPrimary(root, 'hull'); approx = true; }
  return { meshes, approx };
}
function armorMatchXrayFamily(root, info) {
  const txt = info.full + ' ' + info.leaf;
  if (/breech|autoload/.test(txt)) return armorFamilyMeshes(root, /breech|gun_trunnion|autoload/);
  if (/crew/.test(txt)) return armorFamilyMeshes(root, /^(driver|commander|gunner|loader|machine_gunner)/);
  if (/fuel/.test(txt)) return armorFamilyMeshes(root, /fuel_tank/);
  if (/engine|transmission|power_block|radiator/.test(txt)) return armorFamilyMeshes(root, /engine|transmission|radiator|power_system/);
  if (/ammo/.test(txt)) return armorFamilyMeshes(root, /^ammo_/);
  if (/equipment|electronic|radio|fire_control/.test(txt)) return armorFamilyMeshes(root, /electronic_equipment|fire_control|radio/);
  if (/firewall/.test(txt)) return armorFamilyMeshes(root, /firewall_armor/);
  if (/hull_cha|composite/.test(txt)) return armorFamilyMeshes(root, /composite_armor_hull/);
  if (/sensor|sight|optic|panoramic/.test(txt)) return armorFamilyMeshes(root, /optic|sensor|commander|gunner/);
  return [];
}
function armorSetStatus(text, cls) {
  const el = S.armorStatusEl;
  if (!el) return;
  el.textContent = text;
  el.className = 'armor-status' + (cls ? ' ' + cls : '');
}
function clearArmorHighlight() {
  S.armorHlTok = (S.armorHlTok || 0) + 1;
  const h = S.armorHl;
  if (h) {
    for (const it of (h.prev || [])) {
      if (!it || !it.m) continue;
      it.m.material = it.mat;
      it.m.renderOrder = it.order;
      if (it.hi) (Array.isArray(it.hi) ? it.hi : [it.hi]).forEach(mm => mm && mm.dispose && mm.dispose());
      if (h.source === 'xray') it.m.visible = false;
    }
    if (h.helper) {
      scene.remove(h.helper);
      if (h.helper.geometry) h.helper.geometry.dispose();
      if (h.helper.material) h.helper.material.dispose();
    }
    if (h.mat) h.mat.dispose();
    S.armorHl = null;
  }
  document.querySelectorAll('.armor-row.selected').forEach(r => r.classList.remove('selected'));
  if (S.armorStatusEl) armorSetStatus(ARMOR_HL_HINT, '');
}
function disposeArmorXray() {
  S.armorXraySeq = (S.armorXraySeq || 0) + 1;
  const ax = S.armorXray;
  if (S.armorHl && S.armorHl.source === 'xray') clearArmorHighlight();
  if (ax && ax.root) {
    scene.remove(ax.root);
    ax.root.traverse(o => {
      if (!o.isMesh) return;
      if (o.geometry) o.geometry.dispose();
      const m = o.userData._armorOrigMat || o.material;
      (Array.isArray(m) ? m : [m]).forEach(mm => mm && mm.dispose && mm.dispose());
    });
  }
  S.armorXray = null;
  S.armorXrayPending = null;
}
function ensureArmorXray(unit) {
  if (S.armorXray && S.armorXray.unit === unit && S.armorXray.root) return Promise.resolve(S.armorXray.root);
  if (S.armorXrayPending && S.armorXrayPending.unit === unit) return S.armorXrayPending.promise;
  disposeArmorXray();
  const seq = S.armorXraySeq;
  const promise = (async () => {
    try {
      const res = await apiGet('/api/module_model?unit=' + encodeURIComponent(unit) + '&kind=xray');
      if (!res.ok) throw new Error(res.error || '内部模块模型加载失败');
      const gltf = await new GLTFLoader().loadAsync(res.url + '?t=' + Date.now());
      if (S.activeUnit !== unit || seq !== S.armorXraySeq) {
        gltf.scene.traverse(o => {
          if (!o.isMesh) return;
          if (o.geometry) o.geometry.dispose();
          (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && m.dispose && m.dispose());
        });
        throw new Error('载具已切换');
      }
      const root = gltf.scene;
      root.traverse(o => {
        if (!o.isMesh) return;
        o.visible = false; o.castShadow = false; o.receiveShadow = false;
        o.userData._armorOrigMat = o.material;
      });
      root.visible = true;
      if (S.modelRoot) {
        root.position.copy(S.modelRoot.position);
        root.quaternion.copy(S.modelRoot.quaternion);
        root.scale.copy(S.modelRoot.scale);
      }
      root.updateMatrixWorld(true);
      scene.add(root);
      S.armorXray = { unit, root };
      return root;
    } finally {
      if (S.armorXrayPending && S.armorXrayPending.promise === promise) S.armorXrayPending = null;
    }
  })();
  S.armorXrayPending = { unit, promise };
  return promise;
}
function armorTintMat(orig, approx) {
  const arr = Array.isArray(orig) ? orig : [orig];
  const out = arr.map(o => {
    if (!o) return o;
    const c = o.clone();
    if (c.emissive) { c.emissive.setHex(0xff7a12); c.emissiveIntensity = approx ? 0.45 : 0.9; }
    else if (c.color) c.color.setHex(0xffa53a);
    return c;
  });
  return Array.isArray(orig) ? out : out[0];
}
function armorApplyHighlight(meshes, a, token, source, approx) {
  if (token !== S.armorHlTok) return;
  const through = source === 'xray';
  const mat = through ? new THREE.MeshBasicMaterial({
    color: 0xffa53a, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }) : null;
  const prev = [];
  for (const m of meshes) {
    if (through) {
      prev.push({ m, mat: m.material, order: m.renderOrder });
      m.material = mat; m.renderOrder = 1000; m.visible = true;
    } else {
      const hi = armorTintMat(m.material, approx);
      prev.push({ m, mat: m.material, hi, order: m.renderOrder });
      m.material = hi;
    }
  }
  if (S.modelRoot) S.modelRoot.updateMatrixWorld(true);
  if (source === 'xray' && S.armorXray && S.armorXray.root) S.armorXray.root.updateMatrixWorld(true);
  const box = modUnionBox(meshes);
  let helper = null;
  if (!box.isEmpty()) {
    helper = new THREE.Box3Helper(box, 0xffa53a);
    helper.material.depthTest = false; helper.material.transparent = true; helper.material.opacity = 0.95; helper.renderOrder = 999;
    scene.add(helper);
  }
  S.armorHl = { path: a.path, token, source, mat, prev, helper };
  armorSetStatus(`已高亮：${armorLabel(a)}（${meshes.length} 个网格${approx ? ' · 近似部位' : ''}）`, 'on');
}
async function toggleArmorHighlight(a, row) {
  if (!S.modelRoot) { armorSetStatus('模型尚未加载，请稍候再点…', 'warn'); return; }
  if (S.armorHl && S.armorHl.path === a.path) { clearArmorHighlight(); return; }
  clearArmorHighlight();
  const token = S.armorHlTok, unit = S.activeUnit;
  document.querySelectorAll('.armor-row.selected').forEach(r => r.classList.remove('selected'));
  row.classList.add('selected');
  S.armorHl = { path: a.path, token, pending: true };
  armorSetStatus('正在定位装甲部位…', '');
  const info = armorInfo(a), keys = armorCandidateKeys(a);
  if (a.isEra) {
    const m = armorMatchEra(S.modelRoot, info);
    if (m.length) { armorApplyHighlight(m, a, token, 'main', false); return; }
  }
  const matched = armorMatchExact(S.modelRoot, keys);
  if (matched.length) { armorApplyHighlight(matched, a, token, 'main', false); return; }
  if (armorInternalFirst(info)) {
    try {
      const xr = await ensureArmorXray(unit);
      if (token !== S.armorHlTok || S.activeUnit !== unit || S.activeTab !== 'armor') return;
      let xm = armorMatchExact(xr, keys), approx = false;
      if (!xm.length) { xm = armorMatchXrayFamily(xr, info); approx = xm.length > 0; }
      if (xm.length) { armorApplyHighlight(xm, a, token, 'xray', approx); return; }
    } catch (e) { if (token !== S.armorHlTok) return; }
  }
  const fam = armorMatchAppFamily(S.modelRoot, info);
  if (fam.meshes.length) { armorApplyHighlight(fam.meshes, a, token, 'main', fam.approx); return; }
  if (!armorInternalFirst(info) && /sensor|sight|optic|panoramic/.test(info.full + ' ' + info.leaf)) {
    try {
      const xr = await ensureArmorXray(unit);
      if (token !== S.armorHlTok || S.activeUnit !== unit || S.activeTab !== 'armor') return;
      let xm = armorMatchExact(xr, keys);
      if (!xm.length) xm = armorMatchXrayFamily(xr, info);
      if (xm.length) { armorApplyHighlight(xm, a, token, 'xray', true); return; }
    } catch (e) { if (token !== S.armorHlTok) return; }
  }
  if (token !== S.armorHlTok) return;
  armorSetStatus(`未能在模型中找到「${armorLabel(a)}」对应的独立网格（该段可能只是逻辑判定区）`, 'warn');
}

function buildArmor(page, s, e) {
  const eraRows = s.armor.filter(a => a.isEra);
  const eraSec = document.createElement('div'); eraSec.className = 'section';
  eraSec.innerHTML = `<div class="section-title">爆炸反应装甲 ERA <span class="chip era">${eraRows.length} 个挂点</span></div>`;
  if (eraRows.length) {
    const row = document.createElement('div'); row.className = 'field field-wide';
    const lab = document.createElement('label'); lab.textContent = '套用游戏原生 ERA 预设（覆盖全部 ERA 段）';
    const sel = document.createElement('select');
    sel.innerHTML = `<option value="">不套用预设</option>` + s.eraPresets.map(p => `<option value="${esc(p.class)}">${esc(p.label)}（${esc(p.class)} · 来自 ${esc(p.from)}）</option>`).join('');
    if (e.eraPreset) sel.value = e.eraPreset;
    const note = document.createElement('div'); note.className = 'section-note';
const baseNote = '预设会整体替换该载具所有 ERA 挂点的装甲类、动能/化学防护等效、厚度与 HP（保留原有 ERA 块零件名）。仅能看到原车已有的 ERA 挂点，不会凭空增加 ERA 模型。';
const updNote = () => {
  note.textContent = e.eraPreset
    ? `已选预设 ${e.eraPreset}：生成模组时会覆盖全部 ERA 挂点（下方各行仍显示原车数值，仅供对照）。${baseNote}`
    : baseNote;
};
sel.addEventListener('change', () => { e.eraPreset = sel.value || null; sel.classList.toggle('dirty', !!sel.value); updNote(); });
row.append(lab, sel); eraSec.append(row);
updNote();
eraSec.append(note);
  } else {
    const note = document.createElement('div'); note.className = 'section-note';
    note.innerHTML = '这台载具没有 ERA 挂点，无法直接挂 ERA。可改用带 ERA 的基型（如 T-72B、T-90A、T-80BVM），或到「模型」页换成带 ERA 的外观底模（仅外观，不产生 ERA 防护）。';
    eraSec.append(note);
  }
  page.append(eraSec);

  const sec = document.createElement('div'); sec.className = 'section';
  sec.innerHTML = '<div class="section-title">基础装甲参数 <span class="chip">armorThickness / armorClass / hp</span></div>';
  const statusEl = document.createElement('div'); statusEl.className = 'armor-status'; statusEl.textContent = ARMOR_HL_HINT;
  S.armorStatusEl = statusEl; sec.append(statusEl);
  const head = document.createElement('div'); head.className = 'armor-head';
  head.innerHTML = '<span>装甲段</span><span>装甲类</span><span>厚度/HP</span>';
  sec.append(head);
  const rows = [...eraRows, ...s.armor.filter(a => !a.isEra)];
  const classOpts = s.armorClasses || [];
  rows.forEach(a => {
    const row = document.createElement('div'); row.className = 'armor-row';
    row.title = '点击在模型上高亮该装甲段';
    row.addEventListener('click', ev => {
      if (ev.target && ev.target.closest && ev.target.closest('select,input,option')) return;
      toggleArmorHighlight(a, row);
    });
    const name = document.createElement('div'); name.className = 'an'; name.title = a.path;
    name.innerHTML = esc(armorLabel(a)) + (a.isEra ? ' <span class="chip era">ERA</span>' : '');
    const clsSel = document.createElement('select');
    const classes = [...new Set([a.armorClass, ...classOpts].filter(Boolean))];
    clsSel.innerHTML = classes.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    if (a.armorClass) clsSel.value = a.armorClass;
    clsSel.addEventListener('change', () => {
      const ae = e.armor[a.path] || (e.armor[a.path] = {});
      if (clsSel.value === a.armorClass) delete ae.armorClass; else ae.armorClass = clsSel.value;
      clsSel.classList.toggle('dirty', clsSel.value !== a.armorClass);
    });
    const thInp = document.createElement('input');
    thInp.type = 'number'; thInp.step = 'any'; thInp.placeholder = '厚度';
    thInp.value = (e.armor[a.path] && e.armor[a.path].armorThickness !== undefined) ? e.armor[a.path].armorThickness : (a.armorThickness ?? '');
    if (a.armorThickness == null) thInp.title = '原生无此字段（可填值新增）';
    thInp.addEventListener('input', () => {
      const ae = e.armor[a.path] || (e.armor[a.path] = {});
      if (thInp.value === '' || thInp.value === String(a.armorThickness)) delete ae.armorThickness; else ae.armorThickness = thInp.value;
      thInp.classList.toggle('dirty', thInp.value !== '' && thInp.value !== String(a.armorThickness ?? ''));
    });
    row.append(name, clsSel, thInp);
    sec.append(row);
  });
  page.append(sec);
  const note = document.createElement('div'); note.className = 'section-note';
  note.textContent = '装甲类决定材料系数（均质钢/复合/ERA 等），厚度单位为毫米。ERA 的完整防护参数请优先用上方预设，手改单段厚度只影响该段。';
  page.append(note);
}

/* ---------- 音效 ---------- */
const SOUND_LABEL = {
  EngineName: '发动机音效', TrackSoundName: '履带行进音效', TrackSoundPath: '履带音效路径',
  TrackSoundNameCockpit: '车内履带音效', turret_turn: '炮塔旋转音效', gun_turn: '机枪旋转音效',
  EngineNameAi: 'AI 车辆发动机音效',
};
let dlCounter = 0;
function buildSound(page, s, e) {
  const sec = document.createElement('div'); sec.className = 'section';
  sec.innerHTML = '<div class="section-title">整车音效绑定 <span class="chip">单位 BLK · sound</span></div>';
  const dlWrap = document.createElement('div'); dlWrap.style.display = 'none';
  Object.keys(SOUND_LABEL).forEach(k => {
    const id = 'dl' + (++dlCounter);
    const dl = document.createElement('datalist'); dl.id = id;
    (s.soundOptions[k] || []).forEach(v => { const o = document.createElement('option'); o.value = v; dl.append(o); });
    dlWrap.append(dl);
    const cur = e.sound[k] !== undefined ? e.sound[k] : (s.sound[k] || '');
    sec.append(textField(SOUND_LABEL[k], cur, v => {
      if (v === (s.sound[k] || '')) delete e.sound[k]; else e.sound[k] = v;
    }, { list: id, wide: true }));
  });
  sec.append(dlWrap);
  const note = document.createElement('div'); note.className = 'section-note';
  note.innerHTML = '输入框带下拉候选（来自多台原版载具的真实音效事件名），也可自由输入。<br/>开火音效不是单独字段：它绑定在所选武器 BLK 的 sound / sound_inside 里，换武器自动随之切换；ERA 爆炸使用引擎内置的坦克爆炸/破片表现。';
  sec.append(note);
  page.append(sec);

  // 当前开火音效汇总
  const sec2 = document.createElement('div'); sec2.className = 'section';
  sec2.innerHTML = '<div class="section-title">当前武器音效绑定</div>';
  s.weapons.forEach(w => {
    const div = document.createElement('div'); div.className = 'meta-line';
    div.innerHTML = `${w.index === 0 ? '<b>主炮</b>' : '武器 #' + w.index}：${esc(w.file)}<br>` + metaLine(w.meta).replace(/^<div class="meta-line">|<\/div>$/g, '');
    sec2.append(div);
  });
  page.append(sec2);
}

/* ---------- 模型 ---------- */
function buildModel(page, s, e) {
  const sec = document.createElement('div'); sec.className = 'section';
  sec.innerHTML = `<div class="section-title">外观底模 <span class="chip">单位 BLK · model</span></div>`;
  const cur = document.createElement('div'); cur.className = 'meta-line';
  cur.innerHTML = `当前模型：<b>${esc(e.model || s.model)}</b>`;
  sec.append(cur);

  const row = document.createElement('div'); row.className = 'field field-wide';
  const lab = document.createElement('label'); lab.textContent = '从游戏内载具底模中选择（调用它的 ERA/炮管/机枪/附加件模型）';
  const sel = document.createElement('select');
  sel.innerHTML = `<option value="">保持原模型</option>` + s.modelChoices.map(c => `<option value="${esc(c.unit)}" data-model="${esc(c.model || '')}">${esc(c.name)} · ${esc(c.model || '?')}</option>`).join('');
  sel.addEventListener('change', () => {
    const opt = sel.selectedOptions[0];
    e.model = sel.value ? (opt.dataset.model || null) : null;
    e.previewUnit = sel.value || null;
    cur.innerHTML = `当前模型：<b>${esc(e.model || s.model)}</b>`;
    sel.classList.toggle('dirty', !!e.model && e.model !== s.model);
  });
  row.append(lab, sel); sec.append(row);

  const previewRow = document.createElement('div'); previewRow.className = 'btn-row';
  const btn = document.createElement('button'); btn.className = 'btn ghost'; btn.textContent = '预览所选底模（不改当前编辑）';
  btn.addEventListener('click', async () => {
    const donor = sel.value || S.activeUnit;
    const info = S.byId[donor];
    await exportAndShow(donor, { label: `${info ? info.name : donor}（底模预览）` });
  });
  previewRow.append(btn); sec.append(previewRow);
  const note = document.createElement('div'); note.className = 'section-note';
  note.innerHTML = '底模决定坦克在游戏里的整套组件外观（ERA 块、炮管、机枪、附加装甲等）。<b>实验性</b>：换成与基型骨架/伤害模型差异太大的底模，可能导致游戏内模型错位或加载失败，请先在离线试驾验证。';
  sec.append(note);
  page.append(sec);
}

/* ---------- 导出 ---------- */
function defaultModId(unit) {
  const maxId = 48 - 5 - unit.length;
  let id = ('my_mod_' + unit).replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, 'm');
  return id.slice(0, Math.max(2, maxId));
}
function summarizeEdits(s, e) {
  const out = [];
  if (e.displayName && e.displayName !== `${s.name} 改`) out.push(`显示名称 → ${e.displayName}`);
  if (String(e.rank) !== String(s.info.rank)) out.push(`等级 → ${e.rank}`);
  if (String(e.battleRating) !== String(s.info.br)) out.push(`权重 → ${e.battleRating}`);
  if (e.silver !== '') out.push(`银狮价格 → ${e.silver}`);
  if (e.research !== '') out.push(`研发点 → ${e.research}`);
  for (const [k, v] of Object.entries(e.basic)) out.push(`基础参数 ${k} → ${v}`);
  for (const [idx, f] of Object.entries(e.weapons)) {
    const w = s.weapons[Number(idx)];
    out.push(`${Number(idx) === 0 ? '主炮' : '武器 #' + idx} ${w ? w.file + ' ' : ''}→ ${f}`);
  }
  for (const [path, fields] of Object.entries(e.armor)) {
    for (const [k, v] of Object.entries(fields)) out.push(`${path}.${k} → ${v}`);
  }
  if (e.eraPreset) out.push(`ERA 预设 → ${e.eraPreset}（套用到全部 ERA 段）`);
  if (S.placements.length) {
    const active = S.placements.filter(p => !p.consumed).length;
    const byCls = {};
    S.placements.forEach(p => { byCls[p.eraClass] = (byCls[p.eraClass] || 0) + 1; });
    out.push(`ERA 实物装配 → ${S.placements.length} 块（${active} 块有效）· ` +
      Object.entries(byCls).map(([k, v]) => `${k}×${v}`).join(' / '));
  }
  if (S.mounts.length) {
    const bySrc = {};
    S.mounts.forEach(m => { const k = `${m.sourceName}·${m.label}`; bySrc[k] = (bySrc[k] || 0) + 1; });
    out.push(`外车武器挂载 → ${S.mounts.length} 件（` + Object.entries(bySrc).map(([k, v]) => `${k}${v > 1 ? '×' + v : ''}`).join(' / ') + '）');
  }
  for (const [k, v] of Object.entries(e.sound)) out.push(`音效 ${k} → ${v}`);
  if (e.model) out.push(`外观底模 → ${e.model}`);
  return out;
}
function buildExport(page, s, e) {
  const sec = document.createElement('div'); sec.className = 'section';
  sec.innerHTML = '<div class="section-title">模组信息 <span class="chip">WOP API 1</span></div>';
  const modId = e.modId || defaultModId(s.unit);
  const modWrap = document.createElement('div'); modWrap.className = 'field field-wide';
  const lab = document.createElement('label'); lab.textContent = '模组 id（小写字母/数字/下划线）';
  const modInp = document.createElement('input'); modInp.type = 'text'; modInp.value = modId;
  const hint = document.createElement('div'); hint.className = 'section-note';
  const updHint = () => {
    const v = modInp.value.trim();
    const srcBase = s.info && (s.info.isMod || s.info.isAutoMod) ? (s.info.base || s.unit) : s.unit;
    const newUnit = `mod_${v}_${srcBase}`;
    hint.textContent = `将生成新载具 id：${newUnit}（${newUnit.length}/48）`;
    hint.style.color = newUnit.length > 48 ? 'var(--danger)' : '';
  };
  modInp.addEventListener('input', () => { e.modId = modInp.value.trim(); updHint(); });
  updHint();
  modWrap.append(lab, modInp); sec.append(modWrap, hint);

  sec.append(textField('模组名称', e.modName ?? `${s.name} 自定义型`, v => e.modName = v, { wide: true }));
  sec.append(textField('版本号', e.version ?? '1.0.0', v => e.version = v, { wide: true }));
  page.append(sec);

  const sumSec = document.createElement('div'); sumSec.className = 'section';
  sumSec.innerHTML = '<div class="section-title">待写入修改</div>';
  const sum = document.createElement('ul'); sum.className = 'summary-list';
  const drawSummary = () => {
    const items = summarizeEdits(s, e);
    sum.innerHTML = items.length ? items.map(x => `<li>${esc(x)}</li>`).join('') : '<li style="color:#8b98a9">未改动任何参数（仍会生成一个沿用基型的独立变体）</li>';
  };
  drawSummary(); sumSec.append(sum);
  page.append(sumSec);

  const btnRow = document.createElement('div'); btnRow.className = 'btn-row';
  const btn = document.createElement('button'); btn.className = 'btn primary'; btn.textContent = '生成模组到 Mod 文件夹';
  btn.addEventListener('click', async () => {
    drawSummary();
    e.modId = modInp.value.trim();
    btn.disabled = true; btn.textContent = '正在生成…';
    try {
      const payload = { unit: s.unit, modId: e.modId, modName: e.modName ?? `${s.name} 自定义型`, version: e.version ?? '1.0.0',
        edits: { ...e, baseName: s.name, eraPlacements: S.placements.map(p => ({ ...p, scale: p.scale || S.eraScale })),
          mountedWeapons: S.mounts.map(m => ({ id: m.id, sourceUnit: m.sourceUnit, sourceName: m.sourceName, nodeName: m.nodeName,
            label: m.label, weaponType: m.weaponType || '', weaponFile: m.weaponFile || '', weaponLabel: m.weaponLabel || '',
            pos: [...m.pos], rot: [...m.rot], scale: m.scale || 1,
            pair: !!m.pair, pairKind: m.pairKind || '', spacing: m.pair ? m.spacing : null })) } };
      const r = await apiPost('/api/mod/create', payload);
      S.exportResult = r;
      renderResult();
    } catch (err) { S.exportResult = { ok: false, error: String(err) }; renderResult(); }
    finally { btn.disabled = false; btn.textContent = '生成模组到 Mod 文件夹'; }
  });
  btnRow.append(btn); page.append(btnRow);

  const resBox = document.createElement('div'); resBox.id = 'exportResult';
  const renderResult = () => {
    const r = S.exportResult;
    if (!r) { resBox.innerHTML = ''; return; }
    if (!r.ok) { resBox.className = 'result-box err'; resBox.textContent = '生成失败：' + (r.error || '未知错误'); return; }
    resBox.className = 'result-box';
    resBox.innerHTML = `<b>已生成：${esc(r.newUnit)}</b><br>目录：${esc(r.dir)}<br>生效修改（${r.applied.length} 项）：<br>` +
      (r.applied.map(x => '· ' + esc(x)).join('<br>') || '（无）') +
      `<br><br>启用步骤：启动离线版 → 选项 → 离线版右侧「模组管理器」→ 刷新 → 启用「${esc(r.manifest.name)}」→ 正常退出并重启游戏 → 在科技树对应位置找到并购买该变体。`;
  };
  renderResult();
  page.append(resBox);

  const note = document.createElement('div'); note.className = 'section-note';
  note.textContent = '模组默认关闭，只写入 Mod/<模组 id>/（mod.json、vehicles.json、native/*.blk），不改动原版文件与存档。原生武器直接引用离线版已有武器 BLK。';
  page.append(note);
}

/* ================= 模拟驾驶（导出前绑定检查） =================
   流程：前进一小段并停车 → 炮塔左/右旋转并回正 → 武器依次开火（火光 + 游戏音效）→ 全部回正。
   目的：检查新加的 ERA、挂载武器、其他改装件是否正确绑定在车体/炮塔上，并杜绝穿模。
   行为参数来自游戏 BLK（core/editor.py 的 sim_profile）；音效由 /api/sim_sound 从游戏音效库解码。 */
const SIM_UP = new THREE.Vector3(0, 1, 0);
const SIM_STEPS = [
  { key: 'drive', title: '前进与停车', desc: '按 VehiclePhys 的加速度/减速度向前行驶一小段后停稳' },
  { key: 'turret', title: '炮塔左右旋转并回正', desc: '按 Weapon.turret.head / speedYaw 左转、右转再回正，检查炮塔随动件' },
  { key: 'fire', title: '武器依次开火', desc: '按 commonWeapons 顺序开火；火光在 BLK flash 节点，音效取自游戏音效库' },
  { key: 'reset', title: '全部回正', desc: '炮塔、炮管、爆反与挂载武器全部回正，保持与车体/炮塔绑定' },
];
const SIM_STAGE_TITLE = { prep: '准备中', drive: '前进与停车', turret: '炮塔左右旋转', fire: '武器依次开火', reset: '全部回正', done: '模拟完成' };

function simFindNode(root, name) {
  if (!root || !name) return null;
  const low = String(name).toLowerCase();
  let exact = null, loose = null;
  root.traverse(o => {
    if (exact) return;
    const nm = String(o.name || '').toLowerCase();
    if (!nm) return;
    if (nm === low) exact = o;
    else if (!loose && nm.includes(low)) loose = o;
  });
  return exact || loose;
}

function simTurretInfo(root = S.modelRoot) {
  const sim = (S.schema && S.schema.sim) || {};
  const tc = sim.turret || {};
  if (!root) return { turret: null, gun: null, barrel: null, box: new THREE.Box3() };
  root.updateMatrixWorld(true);
  const turret = simFindNode(root, tc.head || 'bone_turret') || simFindNode(root, 'bone_turret') || simFindNode(root, 'turret');
  const gun = simFindNode(root, tc.gun || 'bone_gun') || simFindNode(root, 'bone_gun');
  const barrel = simFindNode(root, tc.barrel || 'bone_gun_barrel') || simFindNode(root, 'bone_gun_barrel') || gun;
  const box = new THREE.Box3();
  if (turret) {
    const walk = (o) => {
      if (o !== turret && (o === gun || (gun && isDescendantOf(o, gun)))) return;
      if (o.isMesh && o.geometry) {
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        if (o.geometry.boundingBox) box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
      }
      for (const c of o.children) walk(c);
    };
    walk(turret);
  }
  return { turret, gun, barrel, box };
}

// 是否属于炮塔随动组：优先按 ERA 贴片的 baseNode/zone 判断，其次看中心是否落在炮塔包围盒内
function simEraIsTurret(p, worldPos, turretBox) {
  const z = String((p && p.zone) || '');
  const bn = String((p && p.baseNode) || '').toLowerCase();
  if (z.startsWith('turret_')) return true;
  if (z.startsWith('hull_')) return false;
  if (/(turret|mask|gun|barrel|cannon)/.test(bn)) return true;
  if (worldPos && turretBox && !turretBox.isEmpty()) {
    const b = turretBox.clone().expandByScalar(0.12);
    if (b.containsPoint(worldPos)) return true;
  }
  return false;
}

function simPointOnTurret(pt, turretBox, pad = 0.35) {
  if (!pt || !turretBox || turretBox.isEmpty()) return false;
  return pt.x >= turretBox.min.x - pad && pt.x <= turretBox.max.x + pad &&
    pt.y >= turretBox.min.y - 0.2 && pt.y <= turretBox.max.y + pad &&
    pt.z >= turretBox.min.z - pad && pt.z <= turretBox.max.z + pad;
}

function simAnalyzeBindings() {
  const out = {
    eraTotal: 0, eraTurret: 0, eraHull: 0,
    mountTotal: 0, mountTurret: 0, mountHull: 0,
    floating: 0, hasTurret: false, turretName: '', hasBarrel: false,
  };
  const info = simTurretInfo();
  out.hasTurret = !!info.turret;
  out.hasBarrel = !!info.barrel;
  out.turretName = info.turret ? info.turret.name : '';
  const mainBox = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox : null;
  const safeBox = mainBox ? mainBox.clone().expandByScalar(0.6) : null;
  for (const p of S.placements) {
    if (p.consumed) continue;
    out.eraTotal++;
    if (simEraIsTurret(p, null, info.box)) out.eraTurret++; else out.eraHull++;
    if (safeBox) {
      const mesh = findPlacementMesh(p.id);
      if (mesh) {
        mesh.updateWorldMatrix(true, false);
        const c = mesh.getWorldPosition(new THREE.Vector3());
        if (!safeBox.containsPoint(c)) out.floating++;
      }
    }
  }
  for (const m of S.mounts) {
    const obj = findMountObject(m.id);
    if (!obj) continue;
    out.mountTotal++;
    obj.updateWorldMatrix(true, false);
    const b = new THREE.Box3().setFromObject(obj);
    if (b.isEmpty()) continue;
    const c = b.getCenter(new THREE.Vector3());
    if (simPointOnTurret(c, info.box)) out.mountTurret++; else out.mountHull++;
    if (safeBox && !safeBox.containsPoint(c)) out.floating++;
  }
  return out;
}

function simOrientedBoxInObject(obj) {
  const box = new THREE.Box3();
  if (!obj) return box;
  obj.updateMatrixWorld(true);
  const inv = obj.matrixWorld.clone().invert();
  const tmp = new THREE.Box3();
  obj.traverse(o => {
    if (!o.isMesh || !o.geometry) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    if (!o.geometry.boundingBox) return;
    tmp.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld).applyMatrix4(inv);
    box.union(tmp);
  });
  return box;
}

function simBarrelTipWorld(node) {
  if (!node) return new THREE.Vector3();
  scene.updateMatrixWorld(true);
  const b = simOrientedBoxInObject(node);
  if (b.isEmpty()) return node.getWorldPosition(new THREE.Vector3());
  return node.localToWorld(new THREE.Vector3(b.max.x - 0.01, (b.min.y + b.max.y) * 0.5, (b.min.z + b.max.z) * 0.5));
}

function simMountedMuzzle(sub) {
  scene.updateMatrixWorld(true);
  const box = simOrientedBoxInObject(sub);
  if (box.isEmpty()) return null;
  const lp = new THREE.Vector3(box.max.x - 0.01, (box.min.y + box.max.y) * 0.5, (box.min.z + box.max.z) * 0.5);
  const pos = sub.localToWorld(lp.clone());
  const dir = new THREE.Vector3(1, 0, 0).transformDirection(sub.matrixWorld);
  if (dir.lengthSq() < 1e-6) return null;
  dir.normalize();
  return { pos, dir };
}

// 构建模拟用的“绑定快照”：记录车体初始位姿、炮塔枢轴、ERA 与挂载武器的静态世界位姿及其绑定组
function simBuildRig() {
  const root = S.modelRoot;
  scene.updateMatrixWorld(true);
  const info = simTurretInfo(root);
  const { turret, gun, barrel } = info;
  let fwd = new THREE.Vector3(1, 0, 0).transformDirection(root.matrixWorld);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(1, 0, 0);
  fwd.normalize();
  const rig = {
    root, turret, gun, barrel, fwd,
    restRootPos: root.position.clone(),
    pivotWorld: null, turretAxisLocal: null, turretBaseQ: null,
    gunBasePos: gun ? gun.position.clone() : null,
    gunRecoilAxis: null,
    eraList: [], mountList: [],
    camRestPos: camera.position.clone(), camRestTarget: controls.target.clone(),
    simCamPos: null, simCamTarget: null,
    savedAutoRotate: controls.autoRotate, savedControlsEnabled: controls.enabled,
    savedVis: null,
  };
  // 模拟专用 3/4 视角：始终把整辆坦克、炮口和爆反放在画面内，避免用户随便转视角后炮口出画
  {
    const box = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox : null;
    let center = new THREE.Vector3(0, 1.2, 0), size = new THREE.Vector3(6, 2.5, 3);
    if (box) { center = box.getCenter(new THREE.Vector3()); size = box.getSize(new THREE.Vector3()); }
    const maxDim = Math.max(2, size.x || 2, size.y || 2, size.z || 2);
    const right = new THREE.Vector3().crossVectors(fwd, SIM_UP);
    if (right.lengthSq() < 1e-6) right.set(0, 0, 1);
    right.normalize();
    // 画布左侧被载具栏、右侧被编辑层遮住，因此整体向左侧偏移一点，并拉远到能完整看到炮口
    rig.simCamTarget = new THREE.Vector3(center.x, Math.max(0.4, size.y * 0.45), center.z)
      .addScaledVector(right, -maxDim * 0.2);
    rig.simCamPos = rig.simCamTarget.clone()
      .addScaledVector(fwd, maxDim * 1.22)
      .addScaledVector(right, maxDim * 1.28)
      .addScaledVector(SIM_UP, Math.max(2.0, size.y * 1.35, maxDim * 0.68));
  }
  if (turret) {
    turret.updateWorldMatrix(true, false);
    const parent = turret.parent || root;
    parent.updateWorldMatrix(true, false);
    rig.pivotWorld = turret.getWorldPosition(new THREE.Vector3());
    rig.turretBaseQ = turret.quaternion.clone();
    const parentQ = parent.getWorldQuaternion(new THREE.Quaternion());
    rig.turretAxisLocal = SIM_UP.clone().applyQuaternion(parentQ.clone().invert()).normalize();
  }
  if (gun) {
    const gp = gun.parent || root;
    gp.updateWorldMatrix(true, false);
    const parentQ = gp.getWorldQuaternion(new THREE.Quaternion());
    rig.gunRecoilAxis = rig.fwd.clone().applyQuaternion(parentQ.clone().invert()).normalize();
  }
  const turretBox = info.box;

  const eraInv = eraGroup.matrixWorld.clone().invert();
  const eraInvQ = eraGroup.getWorldQuaternion(new THREE.Quaternion()).invert();
  for (const mesh of [...eraGroup.children]) {
    if (!mesh.visible) continue;
    const p = S.placements.find(x => x.id === mesh.userData.placementId);
    if (p && p.consumed) continue;
    mesh.updateWorldMatrix(true, false);
    const restWorldPos = mesh.getWorldPosition(new THREE.Vector3());
    const restWorldQ = mesh.getWorldQuaternion(new THREE.Quaternion());
    const isTurret = simEraIsTurret(p, restWorldPos, turretBox);
    rig.eraList.push({
      mesh, p, isTurret, restLocalPos: mesh.position.clone(), restLocalQ: mesh.quaternion.clone(),
      restWorldPos, restWorldQ, invParent: eraInv.clone(), invParentQ: eraInvQ.clone(),
    });
  }

  const mInv = mountGroup.matrixWorld.clone().invert();
  const mInvQ = mountGroup.getWorldQuaternion(new THREE.Quaternion()).invert();
  for (const obj of [...mountGroup.children]) {
    const m = S.mounts.find(x => x.id === obj.userData.mountId);
    if (!m) continue;
    obj.updateWorldMatrix(true, false);
    const restWorldPos = obj.getWorldPosition(new THREE.Vector3());
    const restWorldQ = obj.getWorldQuaternion(new THREE.Quaternion());
    const b = new THREE.Box3().setFromObject(obj);
    const center = b.isEmpty() ? restWorldPos.clone() : b.getCenter(new THREE.Vector3());
    const isTurret = simPointOnTurret(center, turretBox);
    rig.mountList.push({
      mesh: obj, m, isTurret, restLocalPos: obj.position.clone(), restLocalQ: obj.quaternion.clone(),
      restWorldPos, restWorldQ, invParent: mInv.clone(), invParentQ: mInvQ.clone(),
    });
  }
  return rig;
}

// 统一设置姿态：dist=车体前进距离（米），yaw=炮塔相对转角（弧度，世界 Y 轴）
function simApplyPose(rig, dist, yaw) {
  if (!rig || !rig.root) return;
  const fwd = rig.fwd;
  rig.root.position.copy(rig.restRootPos).addScaledVector(fwd, dist);
  if (rig.turret && rig.turretBaseQ) {
    const qLocal = new THREE.Quaternion().setFromAxisAngle(rig.turretAxisLocal, yaw);
    rig.turret.quaternion.copy(qLocal).multiply(rig.turretBaseQ);
  }
  rig.root.updateMatrixWorld(true);
  const move = fwd.clone().multiplyScalar(dist);
  const qYawW = new THREE.Quaternion().setFromAxisAngle(SIM_UP, yaw);
  const all = [...rig.eraList, ...rig.mountList];
  for (const it of all) {
    let wp, wq;
    if (it.isTurret && rig.pivotWorld) {
      wp = it.restWorldPos.clone().sub(rig.pivotWorld).applyQuaternion(qYawW).add(rig.pivotWorld).add(move);
      wq = qYawW.clone().multiply(it.restWorldQ);
    } else {
      wp = it.restWorldPos.clone().add(move);
      wq = it.restWorldQ;
    }
    it.mesh.position.copy(wp.applyMatrix4(it.invParent));
    it.mesh.quaternion.copy(it.invParentQ.clone().multiply(wq));
  }
  scene.updateMatrixWorld(true);
  if (rig.simCamPos) {
    camera.position.copy(rig.simCamPos).addScaledVector(fwd, dist * 0.96);
    controls.target.copy(rig.simCamTarget).addScaledVector(fwd, dist * 0.96);
    camera.updateMatrixWorld(true);
    controls.update();
  }
}

function simRestoreVisibility(rig) {
  const v = rig && rig.savedVis;
  if (!v) return;
  if (v.labelGroup !== undefined) labelGroup.visible = v.labelGroup;
  if (v.donorRoot !== undefined && S.donor.root) S.donor.root.visible = v.donorRoot;
  if (v.donorLabel !== undefined && S.donorLabel) S.donorLabel.visible = v.donorLabel;
  if (v.mainLabel !== undefined && S.mainLabel) S.mainLabel.visible = v.mainLabel;
  if (v.mountHelper !== undefined && S.mountHelper) S.mountHelper.visible = v.mountHelper;
  if (v.gizmoHelper !== undefined) gizmoHelper.visible = v.gizmoHelper;
}

function simRestoreRig(rig) {
  if (!rig || !rig.root) return;
  rig.root.position.copy(rig.restRootPos);
  if (rig.turret && rig.turretBaseQ) rig.turret.quaternion.copy(rig.turretBaseQ);
  if (rig.gun && rig.gunBasePos) rig.gun.position.copy(rig.gunBasePos);
  for (const it of [...rig.eraList, ...rig.mountList]) {
    it.mesh.position.copy(it.restLocalPos);
    it.mesh.quaternion.copy(it.restLocalQ);
  }
  if (rig.camRestPos) {
    camera.position.copy(rig.camRestPos);
    controls.target.copy(rig.camRestTarget);
    camera.updateMatrixWorld(true);
    controls.update();
  }
  controls.autoRotate = rig.savedAutoRotate;
  controls.enabled = rig.savedControlsEnabled !== false;
  simRestoreVisibility(rig);
  rig.root.updateMatrixWorld(true);
  scene.updateMatrixWorld(true);
}

/* ---------- 火光、烟雾与音效 ---------- */
let _simTexCore = null, _simTexStar = null, _simTexSmoke = null;
function simMakeTex(kind) {
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const g = c.getContext('2d');
  if (kind === 'core') {
    const gr = g.createRadialGradient(64, 64, 2, 64, 64, 62);
    gr.addColorStop(0, 'rgba(255,255,245,1)'); gr.addColorStop(0.22, 'rgba(255,236,170,0.98)');
    gr.addColorStop(0.5, 'rgba(255,170,62,0.8)'); gr.addColorStop(0.82, 'rgba(255,90,18,0.25)');
    gr.addColorStop(1, 'rgba(255,60,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  } else if (kind === 'star') {
    g.translate(64, 64);
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2 + (i % 2) * 0.14;
      const len = 56 - (i % 2) * 20;
      const gr = g.createLinearGradient(0, 0, Math.cos(a) * len, Math.sin(a) * len);
      gr.addColorStop(0, 'rgba(255,244,196,0.95)'); gr.addColorStop(0.45, 'rgba(255,170,70,0.55)'); gr.addColorStop(1, 'rgba(255,90,10,0)');
      g.strokeStyle = gr; g.lineWidth = 7 - (i % 2) * 2.4; g.lineCap = 'round';
      g.beginPath(); g.moveTo(0, 0); g.lineTo(Math.cos(a) * len, Math.sin(a) * len); g.stroke();
    }
    const gr = g.createRadialGradient(0, 0, 1, 0, 0, 30);
    gr.addColorStop(0, 'rgba(255,255,240,0.9)'); gr.addColorStop(1, 'rgba(255,170,60,0)');
    g.fillStyle = gr; g.beginPath(); g.arc(0, 0, 30, 0, Math.PI * 2); g.fill();
  } else {
    const gr = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    gr.addColorStop(0, 'rgba(180,178,172,0.55)'); gr.addColorStop(0.55, 'rgba(150,148,144,0.28)'); gr.addColorStop(1, 'rgba(130,128,124,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  }
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.needsUpdate = true;
  return tex;
}

function simDisposeFxGroup(g) {
  if (!g) return;
  g.traverse(o => {
    if (o.isSprite && o.material) o.material.dispose();
  });
  if (g.parent) g.parent.remove(g);
}

function clearSimFx() {
  for (const g of [...simFxGroup.children]) simDisposeFxGroup(g);
}

function spawnMuzzleFlash(pos, dir, scale = 0.5, opts = {}) {
  if (!pos || !dir) return;
  if (!_simTexCore) _simTexCore = simMakeTex('core');
  if (!_simTexStar) _simTexStar = simMakeTex('star');
  const grp = new THREE.Group();
  const lead = 0.055 + 0.22 * scale;
  grp.position.copy(pos).addScaledVector(dir, lead);
  const coreMat = new THREE.SpriteMaterial({ map: _simTexCore, color: 0xfff0c8, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true, opacity: 0.95 });
  const core = new THREE.Sprite(coreMat); core.scale.setScalar(Math.max(0.12, scale * 0.95));
  grp.add(core);
  const starMat = new THREE.SpriteMaterial({ map: _simTexStar, color: 0xffb04a, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true, opacity: 0.9 });
  starMat.rotation = Math.random() * Math.PI * 2;
  const star = new THREE.Sprite(starMat); star.scale.set(Math.max(0.2, scale * 1.8), Math.max(0.14, scale * 1.05), 1);
  star.userData.kind = 'star';
  grp.add(star);
  const light = new THREE.PointLight(0xffb15c, 14 * Math.max(0.3, scale), 9 * Math.max(0.5, scale), 2);
  light.position.copy(dir).multiplyScalar(0.1);
  grp.add(light);
  grp.userData = { kind: 'flash', age: 0, life: 0.22 + 0.09 * scale, scale, lightI: light.intensity };
  simFxGroup.add(grp);

  if (opts.smoke || scale >= 0.75) {
    if (!_simTexSmoke) _simTexSmoke = simMakeTex('smoke');
    const sm = new THREE.Group();
    sm.position.copy(pos).addScaledVector(dir, lead + 0.25 + 0.25 * scale);
    sm.position.y += 0.06;
    const mat = new THREE.SpriteMaterial({ map: _simTexSmoke, color: 0xa6a39c, transparent: true, opacity: 0.46, depthWrite: false, depthTest: true });
    const sp = new THREE.Sprite(mat); sp.scale.setScalar(Math.max(0.4, scale * 1.15));
    sm.add(sp); sm.userData = { kind: 'smoke', age: 0, life: 1.15 + 0.35 * scale, scale, dir: dir.clone() };
    simFxGroup.add(sm);
  }
}

function simTickFx(t, dt) {
  if (!simFxGroup || simFxGroup.children.length === 0) return;
  const step = Math.min(0.05, dt || 0.016);
  for (const g of [...simFxGroup.children]) {
    const u = g.userData || {};
    u.age = (u.age || 0) + step;
    const k = Math.max(0, 1 - u.age / (u.life || 0.2));
    if (u.kind === 'flash') {
      if (k <= 0) { simDisposeFxGroup(g); continue; }
      for (const ch of g.children) {
        if (ch.isSprite) {
          ch.material.opacity = k * (ch.userData.kind === 'star' ? 0.9 : 0.95);
          if (ch.userData.kind === 'star') {
            const s = u.scale * (1.35 + 1.4 * (1 - k));
            ch.scale.set(s, s * 0.62, 1);
          } else {
            ch.scale.setScalar(Math.max(0.1, u.scale * (0.7 + 0.55 * k)));
          }
        } else if (ch.isPointLight) {
          ch.intensity = u.lightI * k;
        }
      }
    } else if (u.kind === 'smoke') {
      if (k <= 0) { simDisposeFxGroup(g); continue; }
      g.position.addScaledVector(u.dir || SIM_UP, step * 0.35);
      g.position.y += step * 0.22;
      const sp = g.children[0];
      if (sp) {
        sp.material.opacity = 0.46 * k;
        sp.scale.setScalar(Math.max(0.4, u.scale * (1.0 + 1.4 * (1 - k))));
      }
    }
  }
}

function simEnsureAudio() {
  if (S.sim.audioCtx) return S.sim.audioCtx;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) S.sim.audioCtx = new AC();
  } catch (e) { S.sim.audioCtx = null; }
  return S.sim.audioCtx;
}

async function simPreloadWeaponSound(w) {
  if (!w || !w.sound) return null;
  const key = [w.sound.name || '', w.sound.path || '', w.sound.kind || '', w.sound.sec || 2].join('|');
  if (S.sim.soundCache.has(key)) { w.soundInfo = S.sim.soundCache.get(key); return w.soundInfo; }
  try {
    const qs = new URLSearchParams({
      name: w.sound.name || '', path: w.sound.path || '', kind: w.sound.kind || '', sec: String(w.sound.sec || 2),
    });
    const r = await fetch('/api/sim_sound?' + qs.toString());
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    let audioBuf = null;
    const ctx = S.sim.audioCtx;
    if (ctx && S.sim.audioOn) {
      try { audioBuf = await ctx.decodeAudioData(buf.slice(0)); } catch (e) { audioBuf = null; }
    }
    const info = {
      buffer: audioBuf,
      source: r.headers.get('X-Sim-Sound-Source') || 'none',
      sample: decodeURIComponent(r.headers.get('X-Sim-Sound-Sample') || ''),
    };
    info.game = info.source === 'game';
    S.sim.soundCache.set(key, info);
    w.soundInfo = info;
    return info;
  } catch (e) {
    const info = { buffer: null, source: 'none', sample: '', error: String(e && e.message || e) };
    info.game = false;
    S.sim.soundCache.set(key, info);
    w.soundInfo = info;
    return info;
  }
}

function simSynthShot(kind, scale) {
  const ctx = S.sim.audioCtx;
  if (!ctx) return;
  try {
    const dur = kind === 'mg' ? 0.13 : kind === 'missile' ? 0.75 : 0.5;
    const sr = ctx.sampleRate;
    const buf = ctx.createBuffer(1, Math.floor(sr * dur), sr);
    const d = buf.getChannelData(0);
    let last = 0;
    const base = kind === 'mg' ? 190 : kind === 'missile' ? 58 : 72;
    for (let i = 0; i < d.length; i++) {
      const t = i / sr;
      const env = Math.exp(-t * (kind === 'mg' ? 36 : kind === 'missile' ? 3.6 : 6.5));
      const n = Math.random() * 2 - 1;
      last = last * 0.62 + n * 0.38;
      const tone = Math.sin(2 * Math.PI * (base * (1 - 0.5 * Math.min(1, t / dur))) * t) * 0.45;
      const g = Math.min(1.2, Math.max(0.35, scale || 0.6));
      d[i] = (n * 0.55 + last * 0.5 + tone) * env * g;
    }
    const src = ctx.createBufferSource(); src.buffer = buf;
    const gain = ctx.createGain(); gain.gain.value = 0.8;
    src.connect(gain).connect(ctx.destination); src.start();
  } catch (e) { /* 合成兜底失败不影响流程 */ }
}

function simPlayShot(w) {
  if (!S.sim.audioOn) return;
  const ctx = S.sim.audioCtx;
  if (!ctx) return;
  const info = w.soundInfo;
  if (info && info.buffer) {
    try {
      const src = ctx.createBufferSource(); src.buffer = info.buffer;
      const g = ctx.createGain(); g.gain.value = w.gain || 0.85;
      src.connect(g).connect(ctx.destination); src.start();
      return;
    } catch (e) { /* 走合成兜底 */ }
  }
  simSynthShot(w.kind, w.scale);
}

/* ---------- 武器收集与开火 ---------- */
function simWeaponKindForMount(m, meta) {
  const txt = ((m.weaponFile || '') + ' ' + (m.label || '') + ' ' + (m.weaponLabel || '')).toLowerCase();
  if (m.weaponType === 'missile' || /missile|atgm|导弹/.test(txt)) return 'missile';
  if (/2a42|2a72|30mm|autocannon|机炮|双联/.test(txt)) return 'auto';
  if (/machinegun|\bpkt\b|\bnsv|\bmg\b|机枪|7[._]62|12[._]7/.test(txt)) return 'mg';
  return 'primary';
}

function simCaliberFromText(txt, kind) {
  const m = String(txt || '').match(/(\d{2,3}(?:\.\d+)?)\s*mm/i);
  if (m) { const v = parseFloat(m[1]); if (v >= 5 && v <= 200) return v; }
  if (kind === 'missile') return 125;
  if (kind === 'auto') return 30;
  if (kind === 'mg') return 7.62;
  return 125;
}

function simScaleFor(kind, cal) {
  if (kind === 'missile') return 0.72;
  if (cal >= 100) return 1.12;
  if (cal >= 50) return 0.82;
  if (cal >= 20) return 0.42;
  if (cal >= 11) return 0.25;
  if (cal > 0) return 0.19;
  return kind === 'primary' ? 1.0 : 0.24;
}

function simCollectWeapons(rig) {
  const list = [];
  const sim = (S.schema && S.schema.sim) || {};
  const root = rig.root;

  // 1) 原车武器（来自游戏 commonWeapons）
  for (const w of (sim.weapons || [])) {
    const kindW = w.kind === 'missile' ? 'missile' : (w.kind === 'coax' || w.kind === 'aa' || w.kind === 'mg') ? 'mg' : w.kind === 'auto' ? 'auto' : 'primary';
    const cal = Number(w.caliberMm) || simCaliberFromText((w.label || '') + ' ' + (w.file || ''), kindW);
    const scale = simScaleFor(kindW, cal);
    const soundSec = kindW === 'primary' ? 2.3 : kindW === 'missile' ? 1.6 : 0.5;
    const shotFreq = Math.max(1.5, Math.min(25, parseFloat(w.shotFreq) || (kindW === 'auto' ? 9 : kindW === 'mg' ? 11 : 1.5)));
    list.push({
      source: 'native', label: w.label || w.file || '原车武器', kind: kindW, caliberMm: cal, scale,
      rounds: 1, shotFreq, gain: kindW === 'primary' ? 0.92 : kindW === 'mg' ? 0.68 : 0.8,
      sound: { name: w.sound || '', path: w.soundPath || '', kind: kindW, sec: soundSec },
      getMuzzle: () => {
        scene.updateMatrixWorld(true);
        const fn = simFindNode(root, w.flash);
        const en = simFindNode(root, w.emitter) || rig.barrel || rig.gun;
        const dir = new THREE.Vector3(1, 0, 0);
        if (rig.barrel) dir.transformDirection(rig.barrel.matrixWorld);
        else dir.transformDirection(root.matrixWorld);
        if (dir.lengthSq() < 1e-6) dir.copy(rig.fwd); else dir.normalize();
        let pos;
        if (fn) pos = fn.getWorldPosition(new THREE.Vector3());
        else if (en) pos = simBarrelTipWorld(en);
        else return null;
        return { pos, dir };
      },
      recoil: (kindW === 'primary' && rig.gun && rig.gunRecoilAxis && rig.gunBasePos) ? {
        node: rig.gun, basePos: rig.gunBasePos.clone(), axis: rig.gunRecoilAxis.clone(),
        dist: Math.min(0.16, Math.max(0.055, cal / 1000 * 1.15)),
      } : null,
    });
  }

  // 2) 外车挂载武器（供体主炮 / 机炮 / 导弹架等）
  for (const m of S.mounts) {
    const obj = findMountObject(m.id);
    if (!obj) continue;
    const meta = m.weaponMeta || {};
    const kindW = simWeaponKindForMount(m, meta);
    const cal = Number(meta.caliberMm) || simCaliberFromText((m.label || '') + ' ' + (m.weaponFile || ''), kindW);
    const scale = simScaleFor(kindW, cal);
    const soundSec = kindW === 'primary' ? 2.3 : kindW === 'missile' ? 1.6 : 0.5;
    const pathGuess = meta.soundPath || (kindW === 'mg' ? 'tanks/weapon_tanks/mguns' : kindW === 'missile' ? 'tanks/weapon_tanks/atgm' : 'tanks/weapon_tanks/cannons');
    const shotFreq = Math.max(1.5, Math.min(25, parseFloat(meta.shotFreq) || (kindW === 'auto' ? 9 : kindW === 'mg' ? 11 : 1.5)));
    const sides = [];
    if (m.pair) for (const ch of obj.children) { if (ch.userData && ch.userData.side) sides.push(ch); }
    const targets = sides.length ? sides : [obj];
    list.push({
      source: 'mounted', mountId: m.id, label: (m.label || '挂载武器') + (m.sourceName ? `（${m.sourceName}）` : ''),
      kind: kindW, caliberMm: cal, scale, rounds: 1, shotFreq,
      gain: kindW === 'primary' ? 0.9 : kindW === 'mg' ? 0.68 : 0.78,
      targets, isPair: targets.length > 1,
      sound: { name: meta.sound || '', path: pathGuess, kind: kindW, sec: soundSec },
      getMuzzle: (sub) => simMountedMuzzle(sub || obj),
      recoil: null,
    });
  }

  const compact = list.length > 6;
  for (const w of list) {
    if (w.kind === 'primary' || w.kind === 'missile') w.rounds = 1;
    else w.rounds = compact ? 2 : 3;
  }
  return list;
}

let _simAnimRunning = false;
function simAnimate(duration, token, fn) {
  return new Promise(resolve => {
    const t0 = performance.now();
    const step = (now) => {
      if (!S.sim || token !== S.sim.token) { resolve(false); return; }
      const raw = Math.min(1, Math.max(0, (now - t0) / Math.max(16, duration * 1000)));
      try { fn(raw, raw * duration); } catch (e) { console.warn('sim animate', e); }
      if (raw >= 1) resolve(true);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function simWait(sec, token) {
  return new Promise(resolve => setTimeout(() => resolve(!!S.sim && token === S.sim.token), Math.max(0, sec * 1000)));
}

function simRecoilKick(w, token) {
  const r = w.recoil;
  if (!r) return Promise.resolve(true);
  return simAnimate(0.34, token, (u) => {
    const k = u < 0.22 ? (u / 0.22) : 1 - (u - 0.22) / 0.78;
    const e = k <= 0 ? 0 : k * k * (3 - 2 * k);
    r.node.position.copy(r.basePos).addScaledVector(r.axis, -r.dist * e);
  }).then(ok => { r.node.position.copy(r.basePos); return ok; });
}

async function simFireWeapon(w, token, index, total) {
  const targets = w.targets || [null];
  const events = [];
  if (w.kind === 'primary' || w.kind === 'missile') {
    targets.forEach((t, ti) => events.push({ t: ti * (targets.length > 1 ? 0.28 : 0), target: t }));
  } else {
    const interval = 1 / w.shotFreq;
    const rounds = w.rounds || 2;
    targets.forEach((t, ti) => {
      for (let k = 0; k < rounds; k++) events.push({ t: ti * (rounds * interval + 0.1) + k * interval, target: t });
    });
  }
  events.sort((a, b) => a.t - b.t);
  let elapsed = 0;
  let recoilPromise = null;
  for (const ev of events) {
    const wait = Math.max(0, ev.t - elapsed);
    if (wait > 0) { if (!(await simWait(wait, token))) return false; elapsed += wait; }
    if (token !== S.sim.token) return false;
    const mz = w.getMuzzle(ev.target);
    if (mz) {
      spawnMuzzleFlash(mz.pos, mz.dir, w.scale, { smoke: w.scale >= 0.62 });
      simPlayShot(w);
    }
    if (w.recoil && !recoilPromise) recoilPromise = simRecoilKick(w, token);
    simHudFireText(`${w.label}${w.isPair && ev.target && ev.target.userData && ev.target.userData.side === 'right' ? ' · 右侧' : w.isPair && ev.target && ev.target.userData && ev.target.userData.side === 'left' ? ' · 左侧' : ''}  ·  ${index + 1}/${total}`);
  }
  const tail = w.kind === 'primary' ? 0.46 : w.kind === 'missile' ? 0.34 : 0.16;
  await simWait(tail, token);
  if (recoilPromise) await recoilPromise;
  return token === S.sim.token;
}

/* ---------- 提示条 / HUD / 报告 ---------- */
function simEnsureHud() {
  if (S.sim.hudEl && document.body.contains(S.sim.hudEl)) return S.sim.hudEl;
  const old = $('simHud'); if (old) old.remove();
  const wrap = $('viewport-wrap') || document.body;
  const el = document.createElement('div');
  el.id = 'simHud'; el.className = 'sim-hud hidden';
  el.innerHTML =
    '<div class="sim-hud-top"><span class="sim-hud-badge">模拟驾驶</span><span class="sim-hud-src" id="simHudSrc"></span></div>' +
    '<div class="sim-hud-title" id="simHudTitle">准备中</div>' +
    '<div class="sim-hud-detail" id="simHudDetail"></div>' +
    '<div class="sim-hud-bar"><i id="simHudBar"></i></div>' +
    '<div class="sim-hud-metrics">' +
      '<span>车速 <b id="simHudSpeed">0.0</b> km/h</span>' +
      '<span>里程 <b id="simHudDist">0.00</b> m</span>' +
      '<span>炮塔 <b id="simHudYaw">0°</b></span>' +
      '<span id="simHudFire" class="sim-hud-fire"></span>' +
    '</div>';
  wrap.append(el);
  S.sim.hudEl = el;
  return el;
}

function simSetHudVisible(on) {
  const el = simEnsureHud();
  el.classList.toggle('hidden', !on);
}

function simHudSet({ title, detail, pct, speed, dist, yaw, src, fire }) {
  const el = simEnsureHud();
  if (title !== undefined && $('simHudTitle')) $('simHudTitle').textContent = title;
  if (detail !== undefined && $('simHudDetail')) $('simHudDetail').textContent = detail;
  if (pct !== undefined && $('simHudBar')) $('simHudBar').style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%';
  if (speed !== undefined && $('simHudSpeed')) $('simHudSpeed').textContent = Number(speed).toFixed(1);
  if (dist !== undefined && $('simHudDist')) $('simHudDist').textContent = Number(dist).toFixed(2);
  if (yaw !== undefined && $('simHudYaw')) $('simHudYaw').textContent = Math.round(yaw) + '°';
  if (src !== undefined && $('simHudSrc')) $('simHudSrc').textContent = src;
  if (fire !== undefined && $('simHudFire')) $('simHudFire').textContent = fire;
  return el;
}

function simHudFireText(txt) {
  if ($('simHudFire')) $('simHudFire').textContent = txt || '';
}

function simMarkStage(stepKey) {
  const order = ['drive', 'turret', 'fire', 'reset'];
  let idx = order.indexOf(stepKey);
  if (stepKey === 'done') idx = order.length;
  order.forEach((k, i) => {
    const el = document.querySelector(`.sim-step[data-step="${k}"]`);
    if (!el) return;
    el.classList.toggle('done', idx >= 0 && i < idx);
    el.classList.toggle('active', i === idx);
    const ico = el.querySelector('.sim-ico');
    if (ico) ico.textContent = (idx >= 0 && i < idx) ? '✓' : String(i + 1);
  });
}

function simSetStage(key, detail, pct, titleOverride, extra = {}) {
  S.sim.stage = key;
  const title = titleOverride || SIM_STAGE_TITLE[key] || key;
  if (key === 'prep') simMarkStage('');
  else if (key === 'done') simMarkStage('done');
  else simMarkStage(key);
  const el = simHudSet(Object.assign({ title, detail, pct }, extra));
  el.classList.remove('hidden');
}

function simRenderReport(box, rep, finished) {
  if (!box) return;
  const lines = [];
  const weapons = ((S.schema && S.schema.sim) || {}).weapons || [];
  if (!S.modelRoot) {
    lines.push({ cls: 'warn', text: '模型尚未加载完成；加载后才能开始模拟驾驶。' });
  } else {
    if (!rep.hasTurret) lines.push({ cls: 'bad', text: '未找到炮塔节点（bone_turret），模拟时只能检查车体前进。' });
    else lines.push({ cls: 'ok', text: `炮塔节点：${rep.turretName || 'bone_turret'} · 炮管节点：${rep.hasBarrel ? '已识别（与炮闩/炮塔绑定）' : '未识别'}` });
    if (rep.eraTotal > 0) {
      lines.push({ cls: 'ok', text: `爆反贴片 ${rep.eraTotal} 块 → 炮塔随动 ${rep.eraTurret} 块 / 车体随动 ${rep.eraHull} 块（按贴片所在游戏节点判定）` });
    } else {
      lines.push({ cls: '', text: '爆反贴片：未放置（可先在「ERA 贴片」页贴到车体/炮塔再回来验证）' });
    }
    if (rep.mountTotal > 0) {
      lines.push({ cls: 'ok', text: `外车挂载 ${rep.mountTotal} 件 → 炮塔随动 ${rep.mountTurret} 件 / 车体随动 ${rep.mountHull} 件` });
    } else {
      lines.push({ cls: '', text: '外车挂载：暂无（可在「挂载」页从供体安装武器后再验证）' });
    }
    const nW = weapons.length + rep.mountTotal;
    lines.push({ cls: nW > 0 ? 'ok' : 'warn', text: nW > 0 ? `可开火武器 ${nW} 门：原车 ${weapons.length} 门 + 挂载 ${rep.mountTotal} 门，将按顺序开火。` : '没有识别到可开火武器，开火阶段会跳过。' });
    if (rep.floating > 0) lines.push({ cls: 'warn', text: `有 ${rep.floating} 件改装件位于车体包围盒之外：模拟时会随组移动，但可能悬浮/穿模，建议回对应页面重新贴紧。` });
    else lines.push({ cls: 'ok', text: '位置检查：所有改装件都在车体包围范围内，未发现明显悬浮。' });
  }
  const html = lines.map(x => `<div class="sim-report-line ${x.cls}">${esc(x.text)}</div>`).join('');
  const complete = finished
    ? '<div class="sim-complete"><b>模拟驾驶完成。</b>炮塔、炮管、爆反与挂载武器都已回正；如果刚才随车前进/随炮塔转动/随炮管开火表现一致，说明绑定正常，可以前往「导出」页生成模组。</div>'
    : '';
  box.innerHTML = `<div class="sim-report">${html}</div>${complete}`;
}

function buildSim(page, s, e) {
  const sim = (s.sim || {});
  const drive = sim.drive || {};
  const turret = sim.turret || {};
  const rep = simAnalyzeBindings();
  const weapons = sim.weapons || [];

  const head = document.createElement('div'); head.className = 'section-title';
  head.innerHTML = `模拟驾驶 <span class="chip">导出前绑定检查</span>`;
  page.append(head);
  const tip = document.createElement('div'); tip.className = 'section-note';
  tip.innerHTML = '在导出前先让坦克「动一遍」：前进一小段并停车 → 炮塔左右旋转再回正 → 武器依次开火（炮口火光 + 游戏内开火音效）→ 全部部件回正。' +
    '<br>只做检查，不会改写任何参数；播放时自动隐藏供体坦克、模型标签与坐标轴，避免遮挡和穿模。';
  page.append(tip);

  // 步骤
  const stepsBox = document.createElement('div'); stepsBox.className = 'sim-steps';
  SIM_STEPS.forEach((st, i) => {
    const row = document.createElement('div'); row.className = 'sim-step'; row.dataset.step = st.key;
    row.innerHTML = `<span class="sim-ico">${i + 1}</span><div><b>${esc(st.title)}</b><br><span>${esc(st.desc)}</span></div>`;
    stepsBox.append(row);
  });
  page.append(stepsBox);

  // 游戏参数
  const kv = document.createElement('div'); kv.className = 'sim-kv'; kv.style.marginTop = '10px';
  const fwdKph = Number.isFinite(Number(drive.maxFwdSpeedKph)) ? Number(drive.maxFwdSpeedKph) : '—';
  const acc = Number.isFinite(Number(drive.maxAccel)) ? Number(drive.maxAccel) : '—';
  const dec = Number.isFinite(Number(drive.maxDecel)) ? Number(drive.maxDecel) : '—';
  const ang = Number.isFinite(Number(drive.maxAngSpeed)) ? Number(drive.maxAngSpeed) : '—';
  const yawSpd = Number.isFinite(Number(turret.speedYaw)) ? Number(turret.speedYaw) : '—';
  const yawLim = Array.isArray(turret.yawLimits) && turret.yawLimits.length === 2 ? `${Math.round(turret.yawLimits[0])}° ~ ${Math.round(turret.yawLimits[1])}°` : '—';
  kv.innerHTML =
    `<div class="k">行为参数来源</div><div class="v"><b>游戏 BLK</b>（VehiclePhys / commonWeapons）</div>` +
    `<div class="k">最大前进速度</div><div class="v">${esc(String(fwdKph))} km/h</div>` +
    `<div class="k">加速度 / 减速度</div><div class="v">${esc(String(acc))} / ${esc(String(dec))} m/s²</div>` +
    `<div class="k">炮塔转速</div><div class="v">${esc(String(yawSpd))} °/s（yaw 限制 ${esc(yawLim)}）</div>` +
    `<div class="k">原车武器</div><div class="v">${esc(weapons.map(w => w.label || w.file).join('、') || '未识别')}</div>` +
    `<div class="k">开火音效</div><div class="v">游戏音效库（client/sound）解码，失败时程序合成兜底</div>`;
  page.append(kv);

  // 选项
  const chkRow = document.createElement('label'); chkRow.className = 'sim-check-row';
  const chk = document.createElement('input'); chk.type = 'checkbox'; chk.id = 'simAudioOn'; chk.checked = S.sim.audioOn !== false;
  chk.addEventListener('change', () => { S.sim.audioOn = chk.checked; });
  const chkTxt = document.createElement('span'); chkTxt.textContent = '播放开火音效（从游戏音效库读取）';
  chkRow.append(chk, chkTxt);
  page.append(chkRow);

  // 开始 / 停止
  const btnRow = document.createElement('div'); btnRow.className = 'btn-row'; btnRow.style.marginTop = '8px';
  const startBtn = document.createElement('button'); startBtn.id = 'simStart'; startBtn.className = 'btn primary'; startBtn.textContent = '开始模拟驾驶';
  const stopBtn = document.createElement('button'); stopBtn.id = 'simStop'; stopBtn.className = 'btn ghost'; stopBtn.textContent = '复位并结束'; stopBtn.disabled = true;
  startBtn.disabled = !S.modelRoot;
  startBtn.addEventListener('click', () => { startSimDrive(); });
  stopBtn.addEventListener('click', () => { stopSimDrive(false); });
  btnRow.append(startBtn, stopBtn);
  page.append(btnRow);

  const hint = document.createElement('div'); hint.className = 'section-note';
  hint.id = 'simHint';
  hint.textContent = S.modelRoot ? '点击开始后观察：新加的爆反、武器、其他改装件应随车体一起前进、随炮塔一起转动、随对应武器开火。' : '模型还在加载，加载完成后这里会自动变成可点击。';
  page.append(hint);

  // 绑定检查报告
  const repTitle = document.createElement('div'); repTitle.className = 'section-title'; repTitle.style.marginTop = '14px';
  repTitle.innerHTML = '绑定检查报告';
  page.append(repTitle);
  const repBox = document.createElement('div'); repBox.id = 'simResult';
  page.append(repBox);
  simRenderReport(repBox, rep, S.sim.finished);

  const foot = document.createElement('div'); foot.className = 'section-note'; foot.style.marginTop = '10px';
  foot.innerHTML = '检查完成后，切换到「导出」页正常生成模组即可。模拟时车体只前进一小段（约 3–5.5 米），不会进入其他物体。';
  page.append(foot);
}

/* ---------- 模拟主流程 ---------- */
async function startSimDrive() {
  if (!S.modelRoot || S.sim.running) return;
  // 若停留在上一次模拟结束的位置，先复位再重播
  if (S.sim.rig) {
    simRestoreRig(S.sim.rig);
    S.sim.rig = null;
    clearSimFx();
  }
  try { if (typeof exitModes === 'function') exitModes(true); } catch (e) { /* ignore */ }
  if (S.mod && S.mod.entered) { try { exitModuleView(); } catch (e) { /* ignore */ } }

  const token = ++S.sim.token;
  S.sim.running = true;
  S.sim.finished = false;
  S.sim.stage = 'prep';
  S.sim.lastReport = null;
  const startBtn = $('simStart'), stopBtn = $('simStop'), hint = $('simHint');
  if (startBtn) { startBtn.disabled = true; startBtn.textContent = '模拟进行中…'; }
  if (stopBtn) stopBtn.disabled = false;
  if (hint) hint.textContent = '模拟进行中：可随时点击「复位并结束」中止并恢复原位。';
  const resultBox = $('simResult');
  if (resultBox) simRenderReport(resultBox, simAnalyzeBindings(), false);

  simEnsureHud();
  // 必须在关闭镜头控制之前记录用户的原始状态，否则模拟结束后会把 controls.enabled 恢复成 false，导致无法旋转视角
  const savedAutoRotate = controls.autoRotate;
  const savedControlsEnabled = controls.enabled;
  controls.autoRotate = false;
  controls.enabled = false;

  const rig = simBuildRig();
  rig.savedAutoRotate = savedAutoRotate;
  rig.savedControlsEnabled = savedControlsEnabled;
  S.sim.rig = rig;
  // 切到固定的模拟视角（结束后「复位并结束」会恢复用户原来的视角）
  simApplyPose(rig, 0, 0);
  rig.savedVis = {
    labelGroup: labelGroup.visible,
    donorRoot: S.donor.root ? S.donor.root.visible : undefined,
    donorLabel: S.donorLabel ? S.donorLabel.visible : undefined,
    mainLabel: S.mainLabel ? S.mainLabel.visible : undefined,
    mountHelper: S.mountHelper ? S.mountHelper.visible : undefined,
    gizmoHelper: gizmoHelper.visible,
  };
  labelGroup.visible = false;
  if (S.donor.root) S.donor.root.visible = false;
  if (S.donorLabel) S.donorLabel.visible = false;
  if (S.mainLabel) S.mainLabel.visible = false;
  if (S.mountHelper) S.mountHelper.visible = false;
  gizmoHelper.visible = false;

  const rep = simAnalyzeBindings();
  S.sim.lastReport = rep;

  // 音频上下文（点击事件里创建，避免浏览器自动播放限制）
  if (S.sim.audioOn) {
    const ctx = simEnsureAudio();
    if (ctx) {
      try { await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 400))]); } catch (e) { /* ignore */ }
    }
  }

  const weapons = simCollectWeapons(rig);
  simSetStage('prep', '正在读取游戏音效库（首次约 1–2 秒）并准备模拟…', 3);
  simHudSet({ speed: 0, dist: 0, yaw: 0, fire: '' });
  if (S.sim.audioOn) {
    await Promise.all(weapons.map(w => simPreloadWeaponSound(w)));
    if (token !== S.sim.token) return;
    const gameN = weapons.filter(w => w.soundInfo && w.soundInfo.game).length;
    const synthN = weapons.length - gameN;
    simHudSet({ src: `音效：游戏音效库 ×${gameN}${synthN > 0 ? ` · 合成兜底 ×${synthN}` : ''}` });
  } else {
    simHudSet({ src: '音效：已关闭（仅显示火光）' });
  }

  const simCfg = (S.schema && S.schema.sim) || {};
  const d = simCfg.drive || {};
  const tc = simCfg.turret || {};
  const size = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox.getSize(new THREE.Vector3()) : new THREE.Vector3(6, 2.5, 3);
  const tankLen = Math.max(2.5, size.x || 6);

  try {
    /* ===== 1. 前进一小段并停车 ===== */
    simSetStage('drive', '按游戏加速度前进，随后按减速度停在目标距离。', 6);
    const a = Math.max(0.8, Number(d.maxAccel) || 5);
    const dec = Math.max(0.8, Number(d.maxDecel) || 8);
    const fwdMax = Math.max(1.5, (Number(d.maxFwdSpeedKph) || 50) / 3.6);
    const distTarget = Math.min(5.6, Math.max(3.0, tankLen * 0.85));
    const vPeak = Math.min(fwdMax, Math.sqrt((2 * distTarget * a * dec) / Math.max(0.01, a + dec)));
    const tAcc = vPeak / a;
    const dAcc = 0.5 * a * tAcc * tAcc;
    const tDec = vPeak / dec;
    const dDec = 0.5 * dec * tDec * tDec;
    const tCru = Math.max(0, (distTarget - dAcc - dDec) / Math.max(0.01, vPeak));
    const totalT = tAcc + tCru + tDec;
    await simAnimate(totalT, token, (u, tSec) => {
      let dist, spd;
      if (tSec < tAcc) { dist = 0.5 * a * tSec * tSec; spd = a * tSec; }
      else if (tSec < tAcc + tCru) { dist = dAcc + vPeak * (tSec - tAcc); spd = vPeak; }
      else {
        const tt = Math.min(tDec, tSec - tAcc - tCru);
        dist = dAcc + vPeak * tCru + vPeak * tt - 0.5 * dec * tt * tt;
        spd = Math.max(0, vPeak - dec * tt);
      }
      dist = Math.min(distTarget, Math.max(0, dist));
      simApplyPose(rig, dist, 0);
      simHudSet({
        pct: 6 + 20 * u, speed: spd * 3.6, dist, yaw: 0,
        detail: `前进 ${dist.toFixed(2)} / ${distTarget.toFixed(2)} m · ${(spd * 3.6).toFixed(1)} km/h（游戏上限 ${d.maxFwdSpeedKph ?? '—'} km/h，加速 ${a} / 减速 ${dec} m/s²）`,
      });
    });
    if (token !== S.sim.token) return;
    simApplyPose(rig, distTarget, 0);
    simHudSet({ speed: 0, dist: distTarget, yaw: 0, detail: `已停车：前进 ${distTarget.toFixed(2)} m，检查 ERA、挂载武器与其他改装件是否全部随车体移动。` });
    if (!(await simWait(0.45, token))) return;

    /* ===== 2. 炮塔左右旋转并回正 ===== */
    let yawTarget = 30;
    const lim = Array.isArray(tc.yawLimits) && tc.yawLimits.length === 2 ? tc.yawLimits.map(Number) : [-180, 180];
    const limMin = Number.isFinite(lim[0]) ? lim[0] : -180, limMax = Number.isFinite(lim[1]) ? lim[1] : 180;
    if (!(limMax >= 6)) yawTarget = Math.max(0, limMax - 2);
    if (limMax < 30) yawTarget = Math.max(0, Math.min(30, limMax - 2));
    if (-yawTarget < limMin) yawTarget = Math.max(0, -limMin - 2);
    yawTarget = Math.max(4, Math.min(30, yawTarget));
    const yawSpeed = Math.max(8, Number(tc.speedYaw) || (Number(d.maxAngSpeed) || 30));
    const tTurn = Math.max(0.55, yawTarget / yawSpeed);
    const yawRad = THREE.MathUtils.degToRad(yawTarget);
    if (rig.turret) {
      simSetStage('turret', `炮塔左转 +${Math.round(yawTarget)}°（游戏转速 ${yawSpeed} °/s）…`, 30, '炮塔左转');
      await simAnimate(tTurn + 0.15, token, (u) => {
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        const yaw = yawRad * e;
        simApplyPose(rig, distTarget, yaw);
        simHudSet({ pct: 27 + 9 * u, yaw: THREE.MathUtils.radToDeg(yaw), detail: `炮塔左转 +${(THREE.MathUtils.radToDeg(yaw)).toFixed(1)}°：ERA 爆反与挂载武器应随炮塔一起转动。` });
      });
      if (token !== S.sim.token) return;
      if (!(await simWait(0.35, token))) return;

      simSetStage('turret', `炮塔右转 −${Math.round(yawTarget)}°…`, 40, '炮塔右转');
      await simAnimate(tTurn * 2 + 0.15, token, (u) => {
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        const yaw = yawRad * (1 - 2 * e);
        simApplyPose(rig, distTarget, yaw);
        simHudSet({ pct: 36 + 15 * u, yaw: THREE.MathUtils.radToDeg(yaw), detail: `炮塔右转中：${(THREE.MathUtils.radToDeg(yaw)).toFixed(1)}°，车体保持停稳。` });
      });
      if (token !== S.sim.token) return;
      if (!(await simWait(0.35, token))) return;

      simSetStage('turret', '炮塔回正到 0°，检查所有随动件是否回到原位。', 53, '炮塔回正');
      await simAnimate(tTurn + 0.15, token, (u) => {
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        const yaw = -yawRad * (1 - e);
        simApplyPose(rig, distTarget, yaw);
        simHudSet({ pct: 51 + 7 * u, yaw: THREE.MathUtils.radToDeg(yaw), detail: `炮塔回正中：${(THREE.MathUtils.radToDeg(yaw)).toFixed(1)}°。` });
      });
      if (token !== S.sim.token) return;
      simApplyPose(rig, distTarget, 0);
      simHudSet({ yaw: 0 });
    } else {
      simHudSet({ detail: '未识别到炮塔节点，跳过炮塔旋转阶段。', yaw: 0 });
      if (!(await simWait(0.5, token))) return;
    }
    if (!(await simWait(0.3, token))) return;

    /* ===== 3. 武器依次开火 ===== */
    if (weapons.length > 0) {
      simSetStage('fire', '按游戏武器顺序依次开火：先原车武器，再外车挂载武器；注意火光、音效与后坐是否正常。', 62);
      for (let i = 0; i < weapons.length; i++) {
        const w = weapons[i];
        if (token !== S.sim.token) return;
        const kindTxt = w.kind === 'primary' ? '主炮' : w.kind === 'missile' ? '导弹' : w.kind === 'auto' ? '机炮' : '机枪';
        simHudSet({ detail: `开火 ${i + 1}/${weapons.length}：${w.label}（${kindTxt}，${w.caliberMm} mm）` });
        simMarkStage('fire');
        await simFireWeapon(w, token, i, weapons.length);
        if (token !== S.sim.token) return;
        if (i < weapons.length - 1) { if (!(await simWait(0.26, token))) return; }
      }
      // 开火结束，确保炮管回位
      if (rig.gun && rig.gunBasePos) rig.gun.position.copy(rig.gunBasePos);
      simHudFireText('');
      simHudSet({ pct: 92, detail: `已完成 ${weapons.length} 门武器开火，等待全部部件回正。` });
      if (!(await simWait(0.42, token))) return;
    } else {
      simSetStage('fire', '没有识别到可开火武器，跳过开火阶段。', 90);
      simHudSet({ detail: '没有识别到可开火武器，跳过开火阶段。' });
      if (!(await simWait(0.5, token))) return;
    }

    /* ===== 4. 全部回正 ===== */
    simSetStage('reset', '炮塔、炮管与所有改装件回到静止姿态…', 95);
    simApplyPose(rig, distTarget, 0);
    if (rig.gun && rig.gunBasePos) rig.gun.position.copy(rig.gunBasePos);
    if (!(await simWait(0.5, token))) return;
    clearSimFx();
    simSetStage('done', '全部部件已回正；绑定检查完成。点击「复位并结束」恢复初始位置与视角，或「重新播放」再看一遍。', 100, '模拟完成');
    S.sim.running = false;
    S.sim.finished = true;
    if (startBtn) { startBtn.disabled = false; startBtn.textContent = '重新播放'; }
    if (stopBtn) stopBtn.disabled = false;
    if (hint) hint.textContent = '模拟完成：部件保持回正状态。点击「复位并结束」恢复初始位置与视角；或先切到「导出」页生成模组。';
    const rb = $('simResult');
    if (rb) simRenderReport(rb, rep, true);
  } catch (err) {
    console.error('sim drive error', err);
    S.sim.running = false;
    if (S.sim.rig) { simRestoreRig(S.sim.rig); S.sim.rig = null; }
    clearSimFx();
    simHudSet({ title: '模拟出错', detail: String(err && err.message || err) });
    if (startBtn) { startBtn.disabled = false; startBtn.textContent = '重新播放'; }
  }
}

function stopSimDrive(silent = false) {
  if (!S.sim) return;
  const wasRunning = S.sim.running;
  const hadRig = !!S.sim.rig;
  S.sim.token++;
  if (S.sim.rig) {
    simRestoreRig(S.sim.rig);
    S.sim.rig = null;
  }
  clearSimFx();
  S.sim.running = false;
  S.sim.finished = false;
  S.sim.stage = '';
  S.sim.lastReport = null;
  const hud = $('simHud'); if (hud) hud.remove();
  S.sim.hudEl = null;
  if (S.sim.audioCtx) {
    try { S.sim.audioCtx.close(); } catch (e) { /* ignore */ }
    S.sim.audioCtx = null;
  }
  if (!silent && S.activeTab === 'sim' && S.schema) {
    renderTab();
  } else if (!silent) {
    const startBtn = $('simStart'), stopBtn = $('simStop'), hint = $('simHint');
    if (startBtn) { startBtn.disabled = !S.modelRoot; startBtn.textContent = '开始模拟驾驶'; }
    if (stopBtn) stopBtn.disabled = true;
    if (hint) hint.textContent = '已复位到初始位置与视角。';
  }
  if (!wasRunning && !hadRig) return;
}

/* ================= 外车武器挂载 ================= */
const RE_WEAPON_BARREL = /^gun_barrel(_\d+)?$/i;
const RE_WEAPON_GUN = /^bone_gun$/i;
const RE_WEAPON_MG = /^(bone_mg|mg_)/i;
const RE_WEAPON_ANY = /(gun_barrel|bone_gun|bone_mg|(^|_)mg(_|$)|machine_?gun|cannon|launcher|mortar|autocannon)/i;
const MOUNT_DEG = Math.PI / 180;

function collectObjectTextures(root) {
  const set = new Set();
  if (!root) return set;
  root.traverse(o => {
    if (!o.material) return;
    (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => {
      if (!m) return;
      for (const k of Object.keys(m)) { const v = m[k]; if (v && v.isTexture) set.add(v); }
    });
  });
  return set;
}
function disposeObjTree(root, freeTextures, keepTextures = null) {
  if (!root) return;
  root.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => {
        if (!m) return;
        if (freeTextures) {
          for (const k of Object.keys(m)) {
            const v = m[k];
            if (v && v.isTexture && !(keepTextures && keepTextures.has(v))) v.dispose();
          }
        }
        m.dispose();
      });
    }
  });
}

function makeLabelSprite(text, accent = '#f2b33d') {
  const canvas = document.createElement('canvas');
  const fs = 42, padX = 26, hgt = 74;
  let ctx = canvas.getContext('2d');
  const font = `700 ${fs}px "Microsoft YaHei UI","Microsoft YaHei",sans-serif`;
  ctx.font = font;
  const tw = Math.ceil(ctx.measureText(text).width);
  canvas.width = tw + padX * 2; canvas.height = hgt;
  ctx = canvas.getContext('2d');
  ctx.font = font; ctx.textBaseline = 'middle';
  const r = 16, w = canvas.width, h = canvas.height;
  const rr = (x, y, ww, hh, rad) => {
    ctx.beginPath();
    ctx.moveTo(x + rad, y); ctx.lineTo(x + ww - rad, y); ctx.quadraticCurveTo(x + ww, y, x + ww, y + rad);
    ctx.lineTo(x + ww, y + hh - rad); ctx.quadraticCurveTo(x + ww, y + hh, x + ww - rad, y + hh);
    ctx.lineTo(x + rad, y + hh); ctx.quadraticCurveTo(x, y + hh, x, y + hh - rad);
    ctx.lineTo(x, y + rad); ctx.quadraticCurveTo(x, y, x + rad, y); ctx.closePath();
  };
  rr(2, 2, w - 4, h - 4, r);
  ctx.fillStyle = 'rgba(13,17,23,0.88)'; ctx.fill();
  ctx.strokeStyle = accent; ctx.lineWidth = 3; ctx.stroke();
  ctx.fillStyle = '#f4efe4'; ctx.fillText(text, padX, h / 2 + 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace; tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
  const sp = new THREE.Sprite(mat);
  const worldH = 0.56;
  sp.scale.set(worldH * w / h, worldH, 1);
  sp.renderOrder = 30;
  return sp;
}
function disposeLabelSprite(sp) {
  if (!sp) return;
  labelGroup.remove(sp);
  if (sp.material) {
    if (sp.material.map) sp.material.map.dispose();
    sp.material.dispose();
  }
}
function setMainLabel() {
  disposeLabelSprite(S.mainLabel); S.mainLabel = null;
  if (!S.mainBox || S.mainBox.isEmpty()) return;
  S.mainLabel = makeLabelSprite('主坦克', '#f2b33d');
  labelGroup.add(S.mainLabel);
  updateLabelPositions();
}
function setDonorLabel() {
  disposeLabelSprite(S.donorLabel); S.donorLabel = null;
  if (!S.donor.root || !S.donor.box) return;
  S.donorLabel = makeLabelSprite(`供体：${S.donor.name}`, '#4ea1ff');
  labelGroup.add(S.donorLabel);
  updateLabelPositions();
}
function updateLabelPositions() {
  if (S.mainLabel && S.mainBox && !S.mainBox.isEmpty()) {
    const c = S.mainBox.getCenter(new THREE.Vector3());
    S.mainLabel.position.set(c.x, S.mainBox.max.y + 0.55, c.z);
  }
  if (S.donorLabel && S.donor.box && !S.donor.box.isEmpty()) {
    const c = S.donor.box.getCenter(new THREE.Vector3());
    S.donorLabel.position.set(c.x, S.donor.box.max.y + 0.55, c.z);
  }
}
function positionDonorBesideMain() {
  const root = S.donor.root;
  if (!root || !S.donor.baseBox) return;
  root.position.copy(S.donor.basePos || root.position);
  root.updateMatrixWorld(true);
  const mainMaxX = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox.max.x : 4.5;
  const gap = 0.8;
  const shift = (mainMaxX + gap) - S.donor.baseBox.min.x;
  root.position.x += shift;
  root.updateMatrixWorld(true);
  S.donor.box = S.donor.baseBox.clone().translate(new THREE.Vector3(shift, 0, 0));
  updateLabelPositions();
}
function frameMainAndDonor() {
  const box = new THREE.Box3();
  if (S.mainBox && !S.mainBox.isEmpty()) box.union(S.mainBox);
  if (S.donor.root && S.donor.box && !S.donor.box.isEmpty()) box.union(S.donor.box);
  if (box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dist = maxDim * 1.38;
  camera.position.set(center.x + dist * 0.62, center.y + maxDim * 0.44, center.z + dist * 0.80);
  camera.near = Math.max(maxDim / 2000, 0.01); camera.far = maxDim * 40; camera.updateProjectionMatrix();
  controls.target.set(center.x, center.y * 0.92, center.z);
  controls.minDistance = maxDim * 0.2; controls.maxDistance = maxDim * 8; controls.update();
  keyLight.position.set(center.x + maxDim * 1.0, maxDim * 2.0, center.z + maxDim * 1.3);
  keyLight.target.position.set(center.x, 0, center.z);
  Object.assign(keyLight.shadow.camera, { left: -maxDim, right: maxDim, top: maxDim, bottom: -maxDim });
  keyLight.shadow.camera.updateProjectionMatrix();
}

function triCountOfObject(o) {
  const g = o.geometry;
  if (!g) return 0;
  return g.index ? g.index.count / 3 : ((g.attributes.position?.count || 0) / 3);
}
function weaponPartLabel(name, kind, allNames) {
  const low = (name || '').toLowerCase();
  if (kind === 'main_gun') return '主炮炮管';
  if (kind === 'gun_mount') return '炮盾 / 炮闩组件';
  if (kind === 'mg') {
    const joined = (allNames || []).join(' ').toLowerCase();
    if (/(^|_)aa($|_)|aa_/.test(joined)) return '高射机枪组件';
    if (joined.includes('twin') || joined.includes('coax')) return '并列 / 同轴机枪';
    return '机枪组件';
  }
  if (low.includes('barrel')) return low.includes('net') ? '主炮炮管（伪装网）' : '炮管 / 枪管';
  return '武器组件';
}
function isWeaponPrimitiveChild(o, root) {
  // GLTFLoader 会把多材质节点拆成 Group + 名为 "<节点名>_1/_2" 的子网格；这些子网格不单独作为组件
  const nm = o.name || '', p = o.parent;
  if (!p || p === root) return false;
  const pn = p.name || '';
  if (!pn) return false;
  if (nm === pn && o.isMesh) return true;
  if (nm.startsWith(pn + '_')) return /^\d+$/.test(nm.slice(pn.length + 1));
  return false;
}
function ownPrimitiveMeshes(node) {
  if (node.isMesh) return [node];
  const base = node.name || '', out = [];
  node.traverse(m => {
    if (!m.isMesh) return;
    const nm = m.name || '';
    if (nm === base || (nm.startsWith(base + '_') && /^\d+$/.test(nm.slice(base.length + 1)))) out.push(m);
  });
  return out;
}
function collectDonorWeaponParts(root) {
  const parts = [];
  const used = new Set();
  const candidates = [];
  root.traverse(o => {
    if (o === root || o.isSprite || !(o.isMesh || o.isGroup)) return;
    if (isWeaponPrimitiveChild(o, root)) return;
    if (o.name) candidates.push(o);
  });
  const pivotOfMeshes = (ms) => {
    const b = new THREE.Box3();
    ms.forEach(m => { m.updateWorldMatrix(true, false); b.expandByObject(m); });
    return b.isEmpty() ? null : b.getCenter(new THREE.Vector3());
  };
  const addMeshes = (arr, ms) => ms.forEach(m => { if (m && !used.has(m) && !arr.includes(m)) arr.push(m); });

  // 1) 导弹发射架：模型里带 bone_rocket* 发射点的武器组（BMPT 的 bone_gun_01、BMP-2M 的 bone_gun_02 等）
  // 注意：bone_rocket_* 在 GLB 里通常是没有网格的普通 Object3D，不能只从 mesh/group 候选里找
  const rocketNodes = [];
  root.traverse(o => { if (/^bone_rocket(_\d+)?$/i.test(o.name || '')) rocketNodes.push(o); });
  const missileRoots = [];
  for (const rn of rocketNodes) {
    let node = rn.parent, best = null;
    while (node && node !== root) {
      const nm = node.name || '';
      if (/^bone_gun_\d+$/i.test(nm) || /^bone_(launcher|missile|rocket)/i.test(nm) || /(?:^|_)(launcher|missile_rack|atgm)(?:_|$)/i.test(nm)) { best = node; break; }
      node = node.parent;
    }
    if (!best) best = rn.parent;
    if (best && best !== root && !missileRoots.some(x => x === best || isDescendantOf(best, x))) missileRoots.push(best);
  }
  for (const o of missileRoots) {
    const groupMeshes = [];
    const gatherMissile = (node, depth) => {
      if (node !== o) {
        const nn = node.name || '';
        if (/emtr|bone_rocket|hatch|commander|spotlight|sight|ex_decor/i.test(nn)) return;
        if (depth === 1 && /bone_mg|(^|_)mg(_|$)|gun_barrel/i.test(nn)) return;
      }
      if (node.isMesh && !used.has(node)) {
        const bb = new THREE.Box3().setFromObject(node), sz = bb.getSize(new THREE.Vector3());
        if (Math.max(sz.x, sz.y, sz.z) <= 4.5) groupMeshes.push(node);
      }
      for (const ch of node.children) gatherMissile(ch, depth + 1);
    };
    gatherMissile(o, 0);
    if (!groupMeshes.length) continue;
    groupMeshes.forEach(x => used.add(x));
    const names = groupMeshes.map(x => x.name || '');
    const centers = groupMeshes.map(x => new THREE.Box3().setFromObject(x).getCenter(new THREE.Vector3()));
    const zs = centers.map(c => c.z);
    const isPair = zs.some(z => z < -0.25) && zs.some(z => z > 0.25) && (Math.max(...zs) - Math.min(...zs) > 0.8);
    parts.push({
      id: 'p' + (parts.length + 1), nodeName: o.name || 'missile_rack',
      label: isPair ? '导弹发射架（左右一对）' : '导弹发射架', kind: 'missile',
      pair: isPair, pairKind: isPair ? 'missile' : '',
      meshes: groupMeshes, tris: groupMeshes.reduce((s, x) => s + triCountOfObject(x), 0),
      pivotWorld: pivotOfMeshes(groupMeshes), meshNames: names,
    });
  }

  // 2) 机枪组：取最上层 bone_mg_* 节点，把它下面的枪架/枪身/枪管一起打包
  for (const o of candidates) {
    const nm = o.name || '';
    if (!RE_WEAPON_MG.test(nm)) continue;
    let insideOther = false, p = o.parent;
    while (p && p !== root) {
      if (RE_WEAPON_MG.test(p.name || '')) { insideOther = true; break; }
      p = p.parent;
    }
    if (insideOther) continue;
    const groupMeshes = [];
    // 机枪根节点在游戏层级里常挂着舱盖/车长镜/探照灯等无关子节点；只收枪架、枪身、枪管子树
    const gatherMg = (node, depth) => {
      if (depth > 0) {
        const nn = node.name || '';
        if (depth === 1 && !/bone_mg|(^|_)mg(_|$)|gun_barrel|barrel/i.test(nn)) return;
        if (/hatch|commander|spotlight|sight|ex_decor|emtr/i.test(nn)) return;
      }
      if (node.isMesh && !used.has(node)) {
        // 过滤个别顶点放错空间、包围盒异常巨大的杂项网格
        const bb = new THREE.Box3().setFromObject(node), sz = bb.getSize(new THREE.Vector3());
        if (Math.max(sz.x, sz.y, sz.z) <= 3.5) groupMeshes.push(node);
      }
      for (const ch of node.children) gatherMg(ch, depth + 1);
    };
    gatherMg(o, 0);
    if (!groupMeshes.length) continue;
    groupMeshes.forEach(x => used.add(x));
    const names = groupMeshes.map(x => x.name || '');
    parts.push({
      id: 'p' + (parts.length + 1), nodeName: nm, label: weaponPartLabel(nm, 'mg', names), kind: 'mg',
      meshes: groupMeshes, tris: groupMeshes.reduce((s, x) => s + triCountOfObject(x), 0),
    });
  }

  // 3) 主炮组件：炮管与炮闩/炮盾绑定为一个整体（一起提取、一起移动/旋转）
  const barrelMs = [], mountMs = [], barrelCenters = [];
  let barrelNode = null, mountNode = null;
  for (const o of candidates) {
    const nm = o.name || '';
    if (!RE_WEAPON_BARREL.test(nm)) continue;
    const ms = ownPrimitiveMeshes(o).filter(x => !used.has(x));
    if (!ms.length) continue;
    addMeshes(barrelMs, ms);
    const bc = pivotOfMeshes(ms);
    if (bc) barrelCenters.push(bc);
    if (!barrelNode) barrelNode = o;
  }
  for (const o of candidates) {
    const nm = o.name || '';
    if (!RE_WEAPON_GUN.test(nm)) continue;
    if (!mountNode) mountNode = o;
    addMeshes(mountMs, ownPrimitiveMeshes(o).filter(x => !used.has(x)));
    for (const ch of o.children) {
      if (/^gun_mask(_\d+)?$/i.test(ch.name || '')) addMeshes(mountMs, ownPrimitiveMeshes(ch).filter(x => !used.has(x)));
    }
  }
  if (!mountMs.length) {
    for (const o of candidates) {
      if (!/^gun_mask(_\d+)?$/i.test(o.name || '')) continue;
      const ms = ownPrimitiveMeshes(o).filter(x => !used.has(x));
      if (ms.length) { addMeshes(mountMs, ms); if (!mountNode) mountNode = o; }
    }
  }
  const allMainMs = [...barrelMs, ...mountMs];
  if (allMainMs.length) {
    allMainMs.forEach(x => used.add(x));
    const hasBarrel = barrelMs.length > 0, hasMount = mountMs.length > 0;
    const bzs = barrelCenters.map(c => c.z);
    const twinBarrels = barrelCenters.length >= 2 && bzs.some(z => z < -0.04) && bzs.some(z => z > 0.04)
      && (Math.max(...bzs) - Math.min(...bzs) > 0.08);
    const label = twinBarrels ? '双联机炮（左右一对）'
      : (hasBarrel && hasMount ? '主炮组件（炮管 + 炮闩/炮盾）' : hasBarrel ? '主炮炮管' : '炮闩 / 炮盾组件');
    parts.push({
      id: 'p' + (parts.length + 1), nodeName: mountNode?.name || barrelNode?.name || 'gun_barrel', label, kind: 'main_gun',
      pair: twinBarrels, pairKind: twinBarrels ? 'twin_gun' : '',
      meshes: allMainMs, tris: allMainMs.reduce((s, x) => s + triCountOfObject(x), 0),
      pivotWorld: pivotOfMeshes(hasMount ? mountMs : allMainMs),
    });
  }

  // 4) 兜底：其它武器命名的节点（跳过已被导弹/机枪/主炮吸收的子网格）
  for (const o of candidates) {
    const nm = o.name || '';
    if (!RE_WEAPON_ANY.test(nm)) continue;
    if (/^bone_rocket/i.test(nm)) continue;
    const ms = ownPrimitiveMeshes(o).filter(x => !used.has(x));
    if (!ms.length) continue;
    ms.forEach(x => used.add(x));
    parts.push({ id: 'p' + (parts.length + 1), nodeName: nm, label: weaponPartLabel(nm, 'other', [nm]), kind: 'other', meshes: ms, tris: ms.reduce((s, x) => s + triCountOfObject(x), 0) });
  }
  const order = { main_gun: 0, missile: 1, mg: 2, other: 3 };
  parts.sort((a, b) => (order[a.kind] - order[b.kind]) || (b.tris - a.tris));
  parts.forEach((p, i) => { p.id = 'p' + (i + 1); });
  return parts;
}
function isDescendantOf(node, ancestor) {
  let cur = node;
  while (cur) { if (cur === ancestor) return true; cur = cur.parent; }
  return false;
}

function removeDonor(force = false, bumpToken = true) {
  if (bumpToken) S.donor.token++;
  if (S.donor.root) {
    // 如果还有挂载武器在用供体贴图，先保留贴图，等挂载清空时再释放
    const keepTextures = S.mounts.length > 0;
    scene.remove(S.donor.root);
    disposeObjTree(S.donor.root, !keepTextures);
  }
  disposeLabelSprite(S.donorLabel); S.donorLabel = null;
  S.donor.root = null; S.donor.box = null; S.donor.baseBox = null; S.donor.basePos = null; S.donor.parts = []; S.donor.weapons = [];
  S.donor.unit = null; S.donor.name = ''; S.donor.meta = null; S.donor.error = null; S.donor.loading = false;
  S.donor.pick = '';
  if (!force && S.modelRoot && S.mainBox) frameMainAndDonor();
  updateMountHelper();
}

async function loadDonor(unit) {
  const info = S.byId[unit];
  if (!info) return;
  const mainUnit = S.activeUnit;
  const token = ++S.donor.token;
  S.donor.loading = true; S.donor.error = null; S.donor.pick = unit;
  if (S.activeTab === 'mount' && S.schema) renderTab();
  showLoading('正在加载供体坦克…', '导出供体模型并扫描可用武器组件');
  try {
    const res = await apiPost('/api/export', { unit, force: false });
    if (!res.ok) throw new Error(res.error || '导出失败');
    let weaponIntel = { weapons: [] };
    try { weaponIntel = await apiGet('/api/unit_weapons?unit=' + encodeURIComponent(unit)); } catch (_) {}
    const gltf = await new GLTFLoader().loadAsync(res.url + '?t=' + Date.now());
    if (token !== S.donor.token || S.activeUnit !== mainUnit) return;
    removeDonor(true, false);
    const root = gltf.scene;
    root.traverse(o => {
      if (o.isMesh) {
        o.castShadow = true; o.receiveShadow = true;
        (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => { if (m && 'envMapIntensity' in m) m.envMapIntensity = 1.0; });
      }
    });
    scene.add(root);
    root.updateMatrixWorld(true);
    const b0 = computeRobustBox(root);
    const c = b0.getCenter(new THREE.Vector3());
    root.position.x -= c.x; root.position.z -= c.z; root.position.y -= b0.min.y;
    root.updateMatrixWorld(true);
    S.donor.unit = unit; S.donor.name = info.name; S.donor.meta = info; S.donor.root = root;
    S.donor.basePos = root.position.clone();
    S.donor.baseBox = b0.clone().translate(root.position);
    positionDonorBesideMain();
    S.donor.weapons = (weaponIntel && weaponIntel.weapons) || [];
    S.donor.parts = collectDonorWeaponParts(root);
    const mw = S.donor.weapons.filter(w => w.isMissile && (w.shells || []).length);
    const normalW = S.donor.weapons.filter(w => !w.isMissile && w.meta);
    const pickForPart = (p) => {
      if (!normalW.length) return null;
      const lowFile = (w) => String((w && w.file) || '').toLowerCase();
      const grp = (w) => String((w && w.triggerGroup) || '').toLowerCase();
      if (p.kind === 'mg') {
        return normalW.find(w => grp(w) === 'coaxial') || normalW.find(w => /machinegun|mg|pkt|nsv|ds/.test(lowFile(w)))
          || normalW.find(w => grp(w) === 'machinegun') || normalW[0];
      }
      if (p.kind === 'main_gun') {
        return normalW.find(w => !grp(w) || grp(w) === 'primary')
          || normalW.find(w => /cannon|gun|autocannon/.test(lowFile(w))) || normalW[0];
      }
      return normalW[0];
    };
    for (const p of S.donor.parts) {
      if (p.kind === 'missile') {
        if (mw.length) {
          const w = mw[0];
          p.weaponFile = w.file; p.weaponLabel = missileWeaponLabel(w);
          p.weaponBullets = Number(w.bullets) || (w.shells || []).length || 0;
          p.missileShells = w.shells || [];
          p.label = p.pair ? `导弹发射架（左右一对，${p.weaponLabel}）` : `导弹发射架（${p.weaponLabel}）`;
        }
        continue;
      }
      const w = pickForPart(p);
      if (w) {
        p.weaponFile = w.file;
        p.weaponLabel = String(w.file || '').replace(/\.blk$/i, '').replace(/_user_(cannon|machinegun|launcher)$/i, '').replace(/_/g, ' ');
        p.weaponMeta = { ...(w.meta || {}) };
      }
    }
    setDonorLabel();
    frameMainAndDonor();
    S.donor.loading = false;
    $('loading').classList.add('hidden');
    if (S.activeTab === 'mount' && S.schema) renderTab();
  } catch (e) {
    if (token === S.donor.token) {
      S.donor.error = String(e.message || e);
      S.donor.loading = false;
      $('loading').classList.add('hidden');
      if (S.activeTab === 'mount' && S.schema) renderTab();
    }
  }
}

function flipGeometryWinding(geom) {
  const idx = geom.index;
  if (idx) {
    const a = idx.array;
    for (let i = 0; i + 2 < a.length; i += 3) { const t = a[i + 1]; a[i + 1] = a[i + 2]; a[i + 2] = t; }
    idx.needsUpdate = true;
  } else {
    for (const key of Object.keys(geom.attributes)) {
      const attr = geom.attributes[key], a = attr.array, isz = attr.itemSize;
      for (let i = 0; i + 2 < attr.count; i += 3) {
        for (let k = 0; k < isz; k++) {
          const i1 = (i + 1) * isz + k, i2 = (i + 2) * isz + k;
          const t = a[i1]; a[i1] = a[i2]; a[i2] = t;
        }
      }
      attr.needsUpdate = true;
    }
  }
}
function cloneMountMaterial(m) {
  if (!m) return m;
  const c = m.clone();
  if ('envMapIntensity' in c) c.envMapIntensity = 1.0;
  return c;
}
function splitGeometryByPlaneZ(geomWorld) {
  const src = geomWorld;
  const pos = src.attributes.position;
  const index = src.index;
  const vertAt = (t, v) => index ? index.getX(t * 3 + v) : t * 3 + v;
  const triCount = Math.floor((index ? index.count : pos.count) / 3);
  const leftTris = [], rightTris = [];
  for (let t = 0; t < triCount; t++) {
    const z = (pos.getZ(vertAt(t, 0)) + pos.getZ(vertAt(t, 1)) + pos.getZ(vertAt(t, 2))) / 3;
    (z < 0 ? leftTris : rightTris).push(t);
  }
  if (!leftTris.length || !rightTris.length) return null;
  const getComp = (attr, vi, k) => k === 0 ? attr.getX(vi) : k === 1 ? attr.getY(vi) : k === 2 ? attr.getZ(vi) : attr.getW(vi);
  const build = (tris) => {
    const g = new THREE.BufferGeometry();
    for (const [name, attr] of Object.entries(src.attributes)) {
      const isz = attr.itemSize;
      const arr = new attr.array.constructor(tris.length * 3 * isz);
      let o = 0;
      for (const t of tris) {
        for (let v = 0; v < 3; v++) {
          const vi = vertAt(t, v);
          for (let k = 0; k < isz; k++) arr[o++] = getComp(attr, vi, k);
        }
      }
      g.setAttribute(name, new THREE.BufferAttribute(arr, isz, attr.normalized));
    }
    g.computeBoundingBox(); g.computeBoundingSphere();
    return g;
  };
  return { left: build(leftTris), right: build(rightTris) };
}
function extractPairedPart(part) {
  const leftEntries = [], rightEntries = [], centerEntries = [];
  const isTwin = part.pairKind === 'twin_gun';
  for (const src of part.meshes) {
    src.updateWorldMatrix(true, false);
    const M = src.matrixWorld.clone();
    const geom = src.geometry.clone();
    geom.applyMatrix4(M);
    if (M.determinant() < 0) flipGeometryWinding(geom);
    geom.computeBoundingBox();
    const bb = geom.boundingBox;
    const mat = Array.isArray(src.material) ? src.material.map(cloneMountMaterial) : cloneMountMaterial(src.material);
    const name = (src.name || 'weapon') + '_mounted';
    const push = (arr, g) => arr.push({ geom: g, mat, name });
    if (isTwin) {
      // 双联机炮：中央炮架/炮盾保持在中心，只把左右两根炮管拆成可调间距的两件
      if (!/gun_barrel/i.test(src.name || '')) { push(centerEntries, geom); continue; }
      const cz = bb.getCenter(new THREE.Vector3()).z;
      push(cz < 0 ? leftEntries : rightEntries, geom);
      continue;
    }
    if (bb.max.z <= 0.06) push(leftEntries, geom);
    else if (bb.min.z >= -0.06) push(rightEntries, geom);
    else {
      const sp = splitGeometryByPlaneZ(geom);
      if (sp) {
        push(leftEntries, sp.left);
        push(rightEntries, sp.right);
      } else {
        push(bb.getCenter(new THREE.Vector3()).z < 0 ? leftEntries : rightEntries, geom);
      }
    }
  }
  if (!leftEntries.length || !rightEntries.length) return null;
  const boxOf = (entries) => {
    const b = new THREE.Box3();
    entries.forEach(e => { e.geom.computeBoundingBox(); b.union(e.geom.boundingBox); });
    return b;
  };
  const lb = boxOf(leftEntries), rb = boxOf(rightEntries);
  if (lb.isEmpty() || rb.isEmpty()) return null;
  const lc = lb.getCenter(new THREE.Vector3()), rc = rb.getCenter(new THREE.Vector3());
  const allBox = new THREE.Box3().copy(lb).union(rb);
  if (centerEntries.length) allBox.union(boxOf(centerEntries));
  const c = (part.pivotWorld && part.pivotWorld.isVector3) ? part.pivotWorld.clone() : allBox.getCenter(new THREE.Vector3());
  const makeGroup = (entries, origin, side) => {
    const grp = new THREE.Group();
    grp.name = side ? 'mount_side_' + side : 'mount_center';
    if (side) {
      grp.userData.side = side;
      grp.userData.basePos = origin.clone().sub(c);
    }
    for (const e of entries) {
      e.geom.translate(-origin.x, -origin.y, -origin.z);
      e.geom.computeBoundingBox(); e.geom.computeBoundingSphere();
      const mesh = new THREE.Mesh(e.geom, e.mat);
      mesh.castShadow = true; mesh.receiveShadow = true;
      mesh.name = e.name;
      grp.add(mesh);
    }
    return grp;
  };
  const root = new THREE.Group();
  if (centerEntries.length) root.add(makeGroup(centerEntries, c, null));
  const left = makeGroup(leftEntries, lc, 'left');
  const right = makeGroup(rightEntries, rc, 'right');
  root.add(left, right);
  root.updateMatrixWorld(true);
  return {
    obj: root, worldCenter: c,
    pair: { initialSpacing: Math.max(0.05, Math.abs(rc.z - lc.z)), left, right },
  };
}
function extractDonorPart(part) {
  if (part && part.pair) {
    const paired = extractPairedPart(part);
    if (paired) return paired;
  }
  const vis = new THREE.Group();
  for (const src of part.meshes) {
    src.updateWorldMatrix(true, false);
    const geom = src.geometry.clone();
    const M = src.matrixWorld.clone();
    geom.applyMatrix4(M);
    if (M.determinant() < 0) flipGeometryWinding(geom);
    geom.computeBoundingBox(); geom.computeBoundingSphere();
    const mat = Array.isArray(src.material) ? src.material.map(cloneMountMaterial) : cloneMountMaterial(src.material);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.name = (src.name || 'weapon') + '_mounted';
    vis.add(mesh);
  }
  vis.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(vis);
  const c = (part.pivotWorld && part.pivotWorld.isVector3) ? part.pivotWorld.clone() : box.getCenter(new THREE.Vector3());
  for (const ch of [...vis.children]) ch.position.sub(c);
  vis.updateMatrixWorld(true);
  return { obj: vis, worldCenter: c };
}
function mainAnchorForPart(part) {
  const root = S.modelRoot;
  const centerOf = (o) => {
    if (!o) return null;
    const b = new THREE.Box3().setFromObject(o);
    return b.isEmpty() ? null : b.getCenter(new THREE.Vector3());
  };
  if (root) {
    if (part.kind === 'main_gun') {
      // 主炮组件以炮闩/炮盾中心为安装基准点，炮管与炮闩一起对到主坦克炮根
      const g = root.getObjectByName('bone_gun');
      const ms = [];
      if (g) {
        ownPrimitiveMeshes(g).forEach(m => ms.push(m));
        for (const ch of g.children) if (/^gun_mask(_\d+)?$/i.test(ch.name || '')) ownPrimitiveMeshes(ch).forEach(m => ms.push(m));
      }
      if (ms.length) {
        const b = new THREE.Box3(); ms.forEach(m => b.expandByObject(m));
        if (!b.isEmpty()) return b.getCenter(new THREE.Vector3());
      }
      let bm = null; root.traverse(o => { if (!bm && o.isMesh && RE_WEAPON_BARREL.test(o.name || '')) bm = o; });
      const c = centerOf(bm) || centerOf(g);
      if (c) return c;
    }
    if (part.kind === 'missile') {
      let turret = null;
      root.traverse(o => { if (!turret && /^bone_turret$/i.test(o.name || '')) turret = o; });
      if (turret) {
        // 炮塔节点下常挂着天线/旗杆等离群网格，且 GLTF 会把炮塔本体拆成 turret_1 / turret_2；只取炮塔本体网格算顶面，避免导弹架被放到半空
        let tms = [];
        turret.traverse(m => { if (m.isMesh && /^turret(_\d+)?$/i.test(m.name || '')) tms.push(m); });
        if (!tms.length) tms = ownPrimitiveMeshes(turret);
        let b = new THREE.Box3();
        if (tms.length) tms.forEach(m => b.expandByObject(m));
        if (b.isEmpty()) b.setFromObject(turret);
        if (!b.isEmpty()) {
          const capY = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox.max.y : b.max.y;
          const c = b.getCenter(new THREE.Vector3());
          c.y = Math.min(b.max.y, capY) + 0.08;
          return c;
        }
      }
    } else if (part.kind === 'mg') {
      const joined = part.meshes.map(m => m.name || '').join(' ').toLowerCase();
      const keys = [];
      if (joined.includes('twin') || joined.includes('coax')) keys.push('twin', 'coax');
      if (joined.includes('aa')) keys.push('mg_aa');
      keys.push('mg');
      let found = null;
      for (const k of keys) {
        root.traverse(o => { if (!found && o.isMesh && (o.name || '').toLowerCase().includes(k)) found = o; });
        if (found) break;
      }
      const c = centerOf(found);
      if (c) { c.y += 0.12; return c; }
    } else {
      for (const nm of [part.nodeName, ...part.meshes.map(m => m.name || '')]) {
        if (!nm) continue;
        const c = centerOf(root.getObjectByName(nm));
        if (c) return c;
      }
    }
  }
  const b = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox : (root ? new THREE.Box3().setFromObject(root) : null);
  if (b && !b.isEmpty()) {
    const c = b.getCenter(new THREE.Vector3());
    return new THREE.Vector3(c.x, b.min.y + (b.max.y - b.min.y) * 0.78, c.z);
  }
  return new THREE.Vector3(0, 1.5, 0);
}
function findMount(id) { return S.mounts.find(m => m.id === id) || null; }
function findMountObject(id) { return mountGroup.children.find(o => (o.userData.mountId || 0) === id) || null; }
function updateMountHelper() {
  const obj = findMountObject(S.selectedMountId);
  if (!obj) {
    if (S.mountHelper) {
      scene.remove(S.mountHelper);
      if (S.mountHelper.geometry) S.mountHelper.geometry.dispose();
      if (S.mountHelper.material) S.mountHelper.material.dispose();
      S.mountHelper = null;
    }
    return;
  }
  if (!S.mountHelper) {
    S.mountHelper = new THREE.Box3Helper(new THREE.Box3(), 0xf2b33d);
    S.mountHelper.material.depthTest = false; S.mountHelper.material.transparent = true; S.mountHelper.material.opacity = 0.95;
    S.mountHelper.renderOrder = 12;
    scene.add(S.mountHelper);
  }
  S.mountHelper.box.copy(new THREE.Box3().setFromObject(obj)).expandByScalar(0.05);
}
function syncGizmoAttachment() {
  let target = null, obj = null, mode = 'translate';
  const blockedByMode = S.eraPlaceMode;
  const inModules = !!(S.mod && S.mod.entered);
  if (!blockedByMode && !inModules && S.activeTab === 'mount' && S.selectedMountId) {
    obj = findMountObject(S.selectedMountId);
    if (obj) { target = { kind: 'mount', id: S.selectedMountId }; mode = S.mountGizmoMode || 'translate'; }
  }
  if (!blockedByMode && !inModules && S.activeTab === 'era' && S.eraRotateId) {
    const p = S.placements.find(x => x.id === S.eraRotateId && !x.consumed);
    const mesh = p ? findPlacementMesh(S.eraRotateId) : null;
    if (mesh) { obj = mesh; target = { kind: 'era', id: S.eraRotateId }; mode = 'rotate'; }
  }
  if (!blockedByMode && inModules && S.activeTab === 'modules' && getModSelectedIds().length) {
    syncModMoveRoot();
    if (modMoveRoot.visible) {
      obj = modMoveRoot; target = { kind: 'module' }; mode = S.mod.gizmoMode || 'translate';
      if (mode === 'rotate' && !S.gizmoDragging) S.mod.rotateLastQ = modMoveRoot.quaternion.clone();
    }
  }
  if (!obj) {
    if (S.gizmoTarget || gizmo.object) { gizmo.detach(); S.gizmoTarget = null; }
    gizmoHelper.visible = false;
    updateAimHint();
    return;
  }
  S.gizmoTarget = target;
  gizmo.setMode(mode);
  gizmo.setSpace(mode === 'rotate' ? 'local' : 'world');
  gizmo.attach(obj);
  gizmoHelper.visible = true;
  updateAimHint();
}
function syncMountControlInputs(m) {
  if (!m) return;
  const setPair = (key, val, decimals, isRot) => {
    document.querySelectorAll(`.mount-ctl input[data-mk="${key}"]`).forEach(inp => {
      if (inp.type === 'range') inp.value = String(Math.max(Number(inp.min), Math.min(Number(inp.max), val)));
      else inp.value = isRot ? String(Math.round(val)) : val.toFixed(decimals);
    });
  };
  for (let i = 0; i < 3; i++) {
    setPair('pos-' + i, m.pos[i], 2, false);
    setPair('rot-' + i, m.rot[i], 1, true);
  }
  if (m.pair) setPair('spacing', Number(m.spacing ?? m.initSpacing ?? 0), 2, false);
}
function applyMountTransform(m) {
  const obj = findMountObject(m.id);
  if (!obj) return;
  if (m.pair) {
    const cur = Number(m.spacing ?? m.initSpacing ?? 0);
    const init = Number(m.initSpacing ?? cur);
    const delta = (Number.isFinite(cur) && Number.isFinite(init)) ? (cur - init) / 2 : 0;
    obj.children.forEach(ch => {
      const base = ch.userData && ch.userData.basePos;
      if (!base) return;
      const sign = ch.userData.side === 'left' ? -1 : 1;
      ch.position.set(base.x, base.y, base.z + sign * delta);
    });
  }
  obj.position.set(m.pos[0], m.pos[1], m.pos[2]);
  obj.rotation.set((m.rot[0] || 0) * MOUNT_DEG, (m.rot[1] || 0) * MOUNT_DEG, (m.rot[2] || 0) * MOUNT_DEG, 'XYZ');
  obj.scale.setScalar(m.scale || 1);
  obj.updateMatrixWorld(true);
  updateMountHelper();
}
function deleteMount(id, rerender = true) {
  const obj = findMountObject(id);
  if (obj) {
    mountGroup.remove(obj);
    // 供体已移除时，其他挂载仍可能共用同一批贴图，只释放不再被引用的贴图
    let keepTex = null;
    if (!S.donor.root) {
      keepTex = new Set();
      for (const other of mountGroup.children) {
        if (other === obj) continue;
        collectObjectTextures(other).forEach(t => keepTex.add(t));
      }
    }
    disposeObjTree(obj, !S.donor.root, keepTex);
  }
  S.mounts = S.mounts.filter(m => m.id !== id);
  if (S.selectedMountId === id) S.selectedMountId = S.mounts.length ? S.mounts[S.mounts.length - 1].id : null;
  updateMountHelper();
  if (!rerender) syncGizmoAttachment();
  if (rerender && S.activeTab === 'mount' && S.schema) renderTab();
}
function clearMountedWeapons() {
  const freeTextures = !S.donor.root;
  const allTex = new Set();
  if (freeTextures) {
    for (const obj of [...mountGroup.children]) collectObjectTextures(obj).forEach(t => allTex.add(t));
    allTex.forEach(t => t.dispose());
  }
  for (const obj of [...mountGroup.children]) {
    mountGroup.remove(obj);
    disposeObjTree(obj, false);
  }
  S.mounts = []; S.selectedMountId = null;
  if (S.gizmoTarget && S.gizmoTarget.kind === 'mount') { gizmo.detach(); S.gizmoTarget = null; }
  updateMountHelper();
  syncGizmoAttachment();
}
function addMountedWeapon(part, dropPoint = null) {
  if (!S.donor.root || !part) return;
  let extracted;
  try { extracted = extractDonorPart(part); }
  catch (e) { S.donor.error = '提取武器模型失败：' + String(e.message || e); if (S.activeTab === 'mount') renderTab(); return; }
  const anchor = dropPoint && dropPoint.isVector3 ? dropPoint.clone() : mainAnchorForPart(part);
  const sameCount = S.mounts.filter(m => m.sourceUnit === S.donor.unit && m.nodeName === part.nodeName).length;
  const pos = [Number(anchor.x.toFixed(3)), Number((anchor.y + sameCount * 0.12 + (dropPoint ? 0.04 : 0)).toFixed(3)), Number(anchor.z.toFixed(3))];
  const m = {
    id: S.nextMountId++, sourceUnit: S.donor.unit, sourceName: S.donor.name, nodeName: part.nodeName, label: part.label,
    pos, rot: [0, 0, 0], scale: 1, initPos: [...pos], initRot: [0, 0, 0],
    pair: !!extracted.pair, pairKind: extracted.pair ? (part.pairKind || '') : '',
    spacing: extracted.pair ? extracted.pair.initialSpacing : null,
    initSpacing: extracted.pair ? extracted.pair.initialSpacing : null,
    weaponType: part.kind === 'missile' ? 'missile' : '',
    weaponFile: part.weaponFile || '', weaponLabel: part.weaponLabel || '',
    weaponMeta: part.weaponMeta ? { ...part.weaponMeta } : null,
    weaponBullets: part.weaponBullets || 0,
    weaponShells: part.missileShells ? part.missileShells.map(s => ({ ...s })) : [],
  };
  extracted.obj.userData.mountId = m.id;
  extracted.obj.name = 'mounted_weapon_' + m.id;
  mountGroup.add(extracted.obj);
  S.mounts.push(m); S.selectedMountId = m.id;
  applyMountTransform(m);
  if (S.activeTab === 'mount' && S.schema) renderTab();
  else syncGizmoAttachment();
}

function buildMount(page, s, e) {
  const d = S.donor;
  // 1) 选择供体坦克
  const secDonor = document.createElement('div'); secDonor.className = 'section';
  secDonor.innerHTML = '<div class="section-title">供体坦克（在旁边加入另一辆） <span class="chip">真实模型</span></div>';
  if (d.root) {
    const info = document.createElement('div'); info.className = 'mount-info';
    info.innerHTML = `当前供体：<b>${esc(d.name)}</b> <span class="chip">${esc(d.meta?.countryLabel || '')} · ${esc(d.meta?.groupLabel || '')} · BR ${esc(d.meta?.br ?? '')}</span>`;
    secDonor.append(info);
    const rmRow = document.createElement('div'); rmRow.className = 'btn-row'; rmRow.style.marginBottom = '6px';
    const rmBtn = document.createElement('button'); rmBtn.className = 'btn ghost small'; rmBtn.textContent = '移除供体坦克';
    rmBtn.addEventListener('click', () => { removeDonor(); renderTab(); });
    rmRow.append(rmBtn); secDonor.append(rmRow);
  }
  const pickHint = document.createElement('div'); pickHint.className = 'section-note';
  pickHint.textContent = d.root ? '要换一辆供体，在下面搜索并重新加载即可；已安装的武器不会丢。' : '搜索并选一辆坦克，它会显示在主坦克旁边；再挑它的武器安装到主坦克上并调整 XYZ。';
  secDonor.append(pickHint);

  const searchInp = document.createElement('input'); searchInp.type = 'text'; searchInp.id = 'donorSearch'; searchInp.className = 'mount-search';
  searchInp.placeholder = '搜索供体坦克：如 T-72B3 / 豹 2 / M1A2'; searchInp.value = d.search || '';
  const sel = document.createElement('select'); sel.id = 'donorSelect'; sel.className = 'donor-list'; sel.size = 5;
  const fillDonorList = () => {
    const kw = (searchInp.value || '').trim().toLowerCase();
    const list = sortByBr(S.vehicles.filter(v => !v.isMod && v.id !== S.activeUnit && (!kw || v.name.toLowerCase().includes(kw) || v.id.toLowerCase().includes(kw))));
    const shown = list.slice(0, 100);
    sel.innerHTML = shown.length
      ? shown.map(v => `<option value="${esc(v.id)}">${esc(v.name)} · ${esc(v.countryLabel)} · ${esc(v.groupLabel)} · BR ${esc(v.br)}</option>`).join('')
      : '<option value="">没有匹配的载具</option>';
    const preferred = d.pick || d.unit;
    if (preferred && shown.some(v => v.id === preferred)) sel.value = preferred;
    else if (shown.length) sel.value = shown[0].id;
  };
  searchInp.addEventListener('input', () => { d.search = searchInp.value; fillDonorList(); });
  sel.addEventListener('change', () => { d.pick = sel.value; });
  fillDonorList();
  const loadRow = document.createElement('div'); loadRow.className = 'btn-row'; loadRow.style.marginTop = '6px';
  const loadBtn = document.createElement('button'); loadBtn.className = 'btn primary';
  loadBtn.textContent = d.loading ? '正在加载供体…' : (d.root ? '更换为所选供体' : '加载为供体（并排显示）');
  loadBtn.disabled = d.loading;
  loadBtn.addEventListener('click', () => { const u = sel.value; if (!u) return; d.pick = u; loadDonor(u); });
  loadRow.append(loadBtn);
  secDonor.append(searchInp, sel, loadRow);
  if (d.error) {
    const err = document.createElement('div'); err.className = 'section-note'; err.style.color = '#ff9b9b';
    err.textContent = '加载失败：' + d.error; secDonor.append(err);
  }
  page.append(secDonor);

  // 2) 供体武器组件
  const secParts = document.createElement('div'); secParts.className = 'section';
  secParts.innerHTML = '<div class="section-title">供体武器组件 <span class="chip">取自真实模型</span></div>';
  if (!d.root) {
    const n = document.createElement('div'); n.className = 'section-note';
    n.textContent = '先在上方加载一辆供体坦克，这里会列出它的主炮炮管、炮盾、机枪等可安装组件。';
    secParts.append(n);
  } else if (d.loading) {
    const n = document.createElement('div'); n.className = 'section-note'; n.textContent = '正在读取供体模型…'; secParts.append(n);
  } else if (!d.parts.length) {
    const n = document.createElement('div'); n.className = 'section-note';
    n.textContent = '未在这个供体模型中识别到武器网格（当前支持 gun_barrel / bone_gun / bone_mg_* / bone_rocket 导弹架等游戏节点命名）。';
    secParts.append(n);
  } else {
    const hint = document.createElement('div'); hint.className = 'section-note';
    hint.textContent = `从 ${d.name} 选中武器组件：点击“安装”或在视口里把它直接拖到主坦克表面；安装后用 3D 视口的红(X)/绿(Y)/蓝(Z) 三轴手柄鼠标拖动调整位置或旋转，也可继续用下方滑杆微调。BMPT / BMPT-72 这类左右成对的导弹发射架与双联机炮会按左右两件拆分，并额外提供「左右间距」滑杆。`;
    const list = document.createElement('div'); list.className = 'part-list';
    list.innerHTML = d.parts.map(p => `<div class="part-item" draggable="true" data-part="${p.id}" title="拖到视口里的主坦克上，或点击安装"><div><div class="pn">${esc(p.label)}${p.kind === 'missile' ? ` <span class="chip">导弹 ×${esc(p.weaponBullets || (p.missileShells || []).length || '?')}</span>` : ''}</div><div class="ps">${esc(p.nodeName)} · ${Math.round(p.tris).toLocaleString()} 三角面${p.weaponFile ? ' · ' + esc(p.weaponFile) : ''}</div></div><button class="btn small primary" data-install="${p.id}">安装</button></div>`).join('');
    list.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-install]');
      if (!btn) return;
      const part = d.parts.find(x => x.id === btn.dataset.install);
      if (part) addMountedWeapon(part);
    });
    list.addEventListener('dragstart', ev => {
      const row = ev.target.closest('.part-item[data-part]');
      if (!row) return;
      ev.dataTransfer.effectAllowed = 'copy';
      ev.dataTransfer.setData('application/x-wt-part', row.dataset.part);
      ev.dataTransfer.setData('text/plain', row.dataset.part);
    });
    secParts.append(hint, list);
  }
  page.append(secParts);

  // 3) 已安装武器 + XYZ 调整
  const secMounts = document.createElement('div'); secMounts.className = 'section';
  secMounts.innerHTML = `<div class="section-title">已安装到主坦克 <span class="chip">${S.mounts.length} 件</span></div>`;
  if (!S.mounts.length) {
    const n = document.createElement('div'); n.className = 'section-note';
    n.textContent = '还没有安装武器。安装后这里会出现列表和 X/Y/Z 位置、旋转滑杆。';
    secMounts.append(n);
  } else {
    const list = document.createElement('div'); list.className = 'mount-list';
    list.innerHTML = S.mounts.map(m => `<div class="mount-item ${m.id === S.selectedMountId ? 'active' : ''}" data-mount="${m.id}">
      <div><div class="pn">${esc(m.label)}${m.pair ? ` <span class="chip">左右成对 · 间距 ${Number(m.spacing ?? m.initSpacing ?? 0).toFixed(2)}m</span>` : ''}${m.weaponType === 'missile' ? ' <span class="chip">导弹</span>' : ''}</div><div class="ps">来自 ${esc(m.sourceName)} · ${esc(m.nodeName)}${m.weaponType === 'missile' && m.weaponFile ? ` · 发射器 ${esc(m.weaponFile)}` : ''}</div></div>
      <button class="rm" data-del="${m.id}" title="删除">×</button></div>`).join('');
    list.addEventListener('click', ev => {
      const del = ev.target.closest('[data-del]');
      if (del) { ev.stopPropagation(); deleteMount(Number(del.dataset.del)); return; }
      const row = ev.target.closest('[data-mount]');
      if (!row) return;
      S.selectedMountId = Number(row.dataset.mount);
      updateMountHelper();
      renderTab();
    });
    secMounts.append(list);

    const selected = findMount(S.selectedMountId);
    if (selected) {
      const ctl = document.createElement('div'); ctl.className = 'mount-ctl';
      ctl.innerHTML = `<div class="mount-ctl-title">3D 三轴鼠标拖动 <span class="chip">红 X · 绿 Y · 蓝 Z</span></div>`;
      const modeRow = document.createElement('div'); modeRow.className = 'btn-row gizmo-mode-row';
      const bMove = document.createElement('button'); bMove.className = 'btn small' + (S.mountGizmoMode === 'translate' ? ' active-mode' : ' ghost');
      bMove.textContent = '移动（三轴箭头）';
      bMove.addEventListener('click', () => { S.mountGizmoMode = 'translate'; renderTab(); });
      const bRot = document.createElement('button'); bRot.className = 'btn small' + (S.mountGizmoMode === 'rotate' ? ' active-mode' : ' ghost');
      bRot.textContent = '旋转（三轴圆环）';
      bRot.addEventListener('click', () => { S.mountGizmoMode = 'rotate'; renderTab(); });
      modeRow.append(bMove, bRot); ctl.append(modeRow);
      const mkXyzRow = (label, value, min, max, step, mk, onChange) => {
        const row = document.createElement('div'); row.className = 'mount-xyz';
        const lb = document.createElement('label'); lb.textContent = label;
        const rng = document.createElement('input'); rng.type = 'range'; rng.min = min; rng.max = max; rng.step = step;
        rng.dataset.mk = mk;
        rng.value = Math.max(min, Math.min(max, Number(value) || 0));
        const num = document.createElement('input'); num.type = 'number'; num.step = step;
        num.dataset.mk = mk;
        num.value = step >= 1 ? String(Math.round(Number(value) || 0)) : Number(value || 0).toFixed(2);
        rng.addEventListener('input', () => {
          const v = Number(rng.value);
          num.value = step >= 1 ? String(Math.round(v)) : v.toFixed(2);
          onChange(v);
        });
        num.addEventListener('input', () => {
          const v = Number(num.value);
          if (!Number.isFinite(v)) return;
          rng.value = Math.max(min, Math.min(max, v));
          onChange(v);
        });
        row.append(lb, rng, num);
        return row;
      };
      ['X（前后）', 'Y（上下）', 'Z（左右）'].forEach((lab, i) => {
        ctl.append(mkXyzRow('位置 ' + lab, selected.pos[i], -12, 12, 0.02, 'pos-' + i, v => { selected.pos[i] = v; applyMountTransform(selected); }));
      });
      ['X（俯仰）', 'Y（偏航）', 'Z（滚转）'].forEach((lab, i) => {
        ctl.append(mkXyzRow('旋转 ' + lab, selected.rot[i], -180, 180, 1, 'rot-' + i, v => { selected.rot[i] = v; applyMountTransform(selected); }));
      });
      if (selected.pair) {
        const spMax = Math.max(4, Math.ceil((Number(selected.initSpacing) || 1) * 2));
        ctl.append(mkXyzRow('左右间距（米）', Number(selected.spacing ?? selected.initSpacing ?? 0), 0, spMax, 0.01, 'spacing', v => {
          selected.spacing = Math.max(0, v);
          applyMountTransform(selected);
          const chip = document.querySelector(`.mount-item[data-mount="${selected.id}"] .pn .chip`);
          if (chip) chip.textContent = `左右成对 · 间距 ${selected.spacing.toFixed(2)}m`;
        }));
      }
      const btnRow = document.createElement('div'); btnRow.className = 'btn-row'; btnRow.style.marginTop = '8px';
      const resetBtn = document.createElement('button'); resetBtn.className = 'btn ghost small'; resetBtn.textContent = '回到初始位姿';
      resetBtn.addEventListener('click', () => { selected.pos = [...selected.initPos]; selected.rot = [...selected.initRot]; if (selected.pair) selected.spacing = selected.initSpacing; applyMountTransform(selected); renderTab(); });
      const zeroBtn = document.createElement('button'); zeroBtn.className = 'btn ghost small'; zeroBtn.textContent = '旋转归零';
      zeroBtn.addEventListener('click', () => { selected.rot = [0, 0, 0]; applyMountTransform(selected); renderTab(); });
      const delBtn = document.createElement('button'); delBtn.className = 'btn small danger'; delBtn.textContent = '删除此挂载';
      delBtn.addEventListener('click', () => deleteMount(selected.id));
      btnRow.append(resetBtn, zeroBtn, delBtn); ctl.append(btnRow);
      const tip = document.createElement('div'); tip.className = 'section-note';
      tip.textContent = '在 3D 视口里直接按住红(X 前后)/绿(Y 上下)/蓝(Z 左右) 箭头拖动即可移动；切到「旋转」后按住三色圆环拖动即可旋转。坐标以主坦克中心底面为原点；下方滑杆用于精确微调，会与拖动实时同步。成对的导弹发射架 / 双联机炮可用「左右间距」滑杆同步推开或收拢左右两件。';
      ctl.append(tip);
      secMounts.append(ctl);
    }
    const clearRow = document.createElement('div'); clearRow.className = 'btn-row'; clearRow.style.marginTop = '8px';
    const clearBtn = document.createElement('button'); clearBtn.className = 'btn ghost small'; clearBtn.textContent = '清空全部挂载';
    clearBtn.addEventListener('click', () => { clearMountedWeapons(); renderTab(); });
    clearRow.append(clearBtn); secMounts.append(clearRow);
  }
  page.append(secMounts);

  const note = document.createElement('div'); note.className = 'section-note';
  note.textContent = '说明：供体坦克只是并排显示用于提取真实武器网格与贴图，不会改动供体原文件。主炮的炮管与炮闩/炮盾作为绑定组件一起提取；导弹发射架挂载后会写入 mounted_weapons.json，并尝试在主坦克 BLK 中追加特殊武器槽以便发射导弹（沿用主炮发射点，实验性，需离线试驾验证）。游戏内实体模型/挂点仍不自动注入。';
  page.append(note);
}

/* ================= ERA 真实模块装配 ================= */
const ERA_DEFAULT_STATS = {
  ERA_K_I: { kinetic: 5, cumulative: 370, hp: 250 },
  ERA_K_V: { kinetic: 120, cumulative: 450, hp: 250 },
  ERA_Relict: { kinetic: 250, cumulative: 600, hp: 250 },
  ERA_K_I_modern: { kinetic: 5, cumulative: 370, hp: 250 },
};
const ZONE_CN = {
  hull_front: '车体正面', hull_side: '车体侧面', hull_top: '车体顶部', hull_back: '车体后部',
  turret_front: '炮塔正面', turret_side: '炮塔侧面', turret_top: '炮塔顶部', turret_back: '炮塔后部',
  gun: '火炮 / 炮管', other: '其他部位',
};

function eraCatalogTemplates() {
  const cat = S.eraCatalog;
  return (cat && Array.isArray(cat.templates)) ? cat.templates : [];
}
function eraTemplateInfo(idOrClass) {
  const list = eraCatalogTemplates();
  return list.find(t => t.id === idOrClass) || list.find(t => t.class === idOrClass) || null;
}
function eraTemplateTitle(tpl) {
  if (!tpl) return '';
  return `${tpl.classLabel || tpl.class || ''}${tpl.variant ? ' · ' + tpl.variant : ''}`;
}
function eraPresetsForUI() {
  const tpls = eraCatalogTemplates();
  if (tpls.length) {
    const seen = new Set();
    const out = [];
    for (const t of tpls) {
      if (!t.class || seen.has(t.class)) continue;
      seen.add(t.class);
      out.push({ class: t.class, label: t.classLabel || t.label || t.class, source: t.source || '' });
    }
    return out;
  }
  const list = (S.schema && S.schema.eraPresets) || [];
  const seen = new Set();
  const out = [];
  for (const p of [...list, ...ERA_FALLBACK_CLASSES]) {
    if (!p || !p.class || seen.has(p.class)) continue;
    seen.add(p.class);
    out.push({ class: p.class, label: p.label || p.class });
  }
  return out;
}
function eraClassLabel(cls) {
  const tpl = eraCatalogTemplates().find(t => t.class === cls);
  if (tpl) return tpl.classLabel || tpl.label || cls;
  const hit = eraPresetsForUI().find(x => x.class === cls);
  return hit ? hit.label : cls;
}
function eraProfileSummary(cls, zone, segment) {
  const cat = S.eraCatalog || {};
  const tpl = eraCatalogTemplates().find(t => t.class === cls);
  const segs = (cat.unitProfiles && cat.unitProfiles[cls]) || [];
  let primary = segs[0] || null;
  const segKey = String(segment || '').trim().toLowerCase();
  if (segs.length && segKey) {
    // 已知实物模块对应的 DamageParts 段（如 Relict 侧裙软包 → relict_era_hull_side_bag）
    const exact = segs.find(s => String(s.path || '').toLowerCase().endsWith('/' + segKey) || String(s.name || '').toLowerCase() === segKey);
    if (exact) primary = exact;
  }
  if (segs.length && zone && !(segKey && primary && (String(primary.path || '').toLowerCase().endsWith('/' + segKey) || String(primary.name || '').toLowerCase() === segKey))) {
    const wantT = String(zone).startsWith('turret_');
    const part = String(zone).includes('_') ? String(zone).split('_').slice(1).join('_') : '';
    const score = s => {
      const p = String(s.path || '').toLowerCase();
      let sc = 0;
      if (wantT && p.includes('turret')) sc += 6;
      if (!wantT && (p.includes('hull') || p.includes('body'))) sc += 6;
      if (part && p.includes(part)) sc += 3;
      if (p.endsWith('/era_hull_front') || p.endsWith('/era_hull') || p.endsWith('/era_turret_front') || p.endsWith('/era_turret')) sc += 2;
      if (p.includes('side_bag') || p.includes('side_box')) sc -= 1;
      return [sc, s.cumulative || 0, s.kinetic || 0];
    };
    primary = [...segs].sort((a, b) => {
      const sa = score(a), sb = score(b);
      for (let i = 0; i < 3; i++) if (sa[i] !== sb[i]) return sb[i] - sa[i];
      return 0;
    })[0];
  }
  if (primary) {
    return {
      kinetic: primary.kinetic ?? 0, cumulative: primary.cumulative ?? 0, hp: primary.hp ?? 250,
      source: 'unit', path: primary.path, label: primary.label || (tpl && tpl.classLabel) || cls, segments: segs.length,
    };
  }
  const d = ERA_DEFAULT_STATS[cls] || { kinetic: 0, cumulative: 0, hp: 250 };
  return { kinetic: d.kinetic, cumulative: d.cumulative, hp: d.hp, source: 'donor', path: null, label: (tpl && tpl.classLabel) || cls, segments: 0 };
}
function loadEraCatalog() {
  const unit = S.activeUnit;
  if (!unit) return Promise.resolve(null);
  if (S.eraCatalogLoading) return S.eraCatalogLoading;
  if (S.eraCatalog && S.eraCatalog.unit === unit && S.eraCatalog.templates && S.eraCatalog.templates.length) return Promise.resolve(S.eraCatalog);
  const token = ++S.eraCatalogToken;
  S.eraCatalog = { unit, loading: true, templates: [], unitProfiles: {} };
  const req = apiGet('/api/era_templates?unit=' + encodeURIComponent(unit)).then(r => {
    if (!r || !r.ok) throw new Error((r && r.error) || '读取真实 ERA 模块失败');
    if (token !== S.eraCatalogToken || S.activeUnit !== unit) return null;
    const all = r.templates || [];
    const tpls = all.filter(t => !t.error && t.url);
    S.eraCatalog = {
      unit, templates: tpls, failed: all.filter(t => t.error), unitProfiles: r.unitProfiles || {}, error: null,
    };
    if (!tpls.length) S.eraCatalog.error = (all[0] && all[0].error) || '没有提取到真实 ERA 模块';
    if (tpls.length) {
      // 默认优先选中当前载具本车真实装备的 ERA 型号（该型默认变体为车体标准砖，软包等可手动切换）
      const own = Object.keys(S.eraCatalog.unitProfiles || {}).filter(c => tpls.some(t => t.class === c));
      const cur = tpls.find(t => t.id === S.eraNewId);
      if (own.length && (!cur || !own.includes(cur.class))) {
        const pick = tpls.find(t => own.includes(t.class) && t.default)
          || tpls.find(t => own.includes(t.class)) || tpls[0];
        S.eraNewId = pick.id;
      } else if (!cur) {
        const pick = tpls.find(t => t.default) || tpls[0];
        S.eraNewId = pick.id;
      }
    }
    return S.eraCatalog;
  }).catch(e => {
    if (token !== S.eraCatalogToken || S.activeUnit !== unit) return null;
    S.eraCatalog = { unit, templates: [], unitProfiles: {}, error: e.message || String(e) };
    return S.eraCatalog;
  }).finally(() => {
    if (token === S.eraCatalogToken) {
      S.eraCatalogLoading = null;
      if (S.activeTab === 'era') renderTab();
    }
  });
  S.eraCatalogLoading = req;
  if (S.activeTab === 'era') renderTab();
  return req;
}

function normalizeEraTemplateScene(scene) {
  // 把模板旋转成：厚度方向 = +Y，长边 = X，底面中心在原点，便于按表面法线贴附
  scene.updateMatrixWorld(true);
  const wrap = new THREE.Group();
  wrap.add(scene);
  wrap.updateMatrixWorld(true);
  const measure = () => {
    const b = new THREE.Box3().setFromObject(wrap);
    return { b, s: b.getSize(new THREE.Vector3()) };
  };
  let m = measure();
  let q = new THREE.Quaternion();
  if (m.s.z <= m.s.x && m.s.z <= m.s.y) q.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  else if (m.s.x <= m.s.y && m.s.x <= m.s.z) q.setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  wrap.quaternion.copy(q);
  wrap.updateMatrixWorld(true);
  m = measure();
  if (m.s.z > m.s.x) {
    wrap.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2));
    wrap.updateMatrixWorld(true);
    m = measure();
  }
  const center = m.b.getCenter(new THREE.Vector3());
  wrap.position.set(-center.x, -m.b.min.y, -center.z);
  wrap.updateMatrixWorld(true);
  const pivot = new THREE.Group();
  pivot.add(wrap);
  pivot.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(pivot);
  const size = box.getSize(new THREE.Vector3());
  return { root: pivot, boxSize: size };
}

function ensureEraTemplate(tid) {
  if (S.eraTemplates[tid]) return Promise.resolve(S.eraTemplates[tid]);
  if (S.eraTemplateLoading[tid]) return S.eraTemplateLoading[tid];
  const info = eraTemplateInfo(tid);
  if (!info || !info.url) return Promise.reject(new Error(`没有找到「${tid}」对应的真实 ERA 模型`));
  const p = (async () => {
    const gltf = await new GLTFLoader().loadAsync(info.url + '?v=' + Date.now());
    const norm = normalizeEraTemplateScene(gltf.scene);
    norm.root.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const rec = { info, root: norm.root, boxSize: norm.boxSize };
    S.eraTemplates[tid] = rec;
    return rec;
  })().finally(() => { delete S.eraTemplateLoading[tid]; });
  S.eraTemplateLoading[tid] = p;
  return p;
}

function makeBrick(templateId, opts = {}) {
  const tpl = S.eraTemplates[templateId];
  if (!tpl) return null;
  const ghost = !!opts.ghost;
  const base = tpl.root.clone(true);
  base.traverse(o => {
    if (!o.isMesh) return;
    o.castShadow = !ghost; o.receiveShadow = !ghost;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const cloned = mats.map(m => {
      const c = m.clone();
      if (ghost) {
        c.transparent = true; c.opacity = 0.52; c.depthWrite = false;
        if (c.color) c.color = new THREE.Color(c.map ? 0x8fc8ff : 0x62b6ff);
        if (c.emissive) { c.emissive = new THREE.Color(0x12385c); c.emissiveIntensity = 0.6; }
      } else if (c.color) {
        c.color = new THREE.Color(0xffffff);
      }
      c.needsUpdate = true;
      return c;
    });
    o.material = Array.isArray(o.material) ? cloned : cloned[0];
  });
  const pivot = new THREE.Group();
  pivot.add(base);
  if (!ghost) {
    const size = tpl.boxSize;
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x * 1.015, size.y * 1.02, size.z * 1.015)),
      new THREE.LineBasicMaterial({ color: 0xf2b33d, transparent: true, opacity: 0.45, depthWrite: false })
    );
    edges.position.set(0, size.y / 2, 0);
    pivot.add(edges);
  }
  pivot.scale.setScalar(opts.scale || S.eraScale || 1);
  pivot.userData.isGhost = ghost;
  pivot.userData.templateId = templateId;
  pivot.userData.eraClass = (tpl.info && tpl.info.class) || '';
  return pivot;
}
function disposeCloneMaterials(obj) {
  obj.traverse(o => {
    if (o.isLineSegments || o.isLine) {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    } else if (o.isMesh && o.material) {
      (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && m.dispose && m.dispose());
    }
  });
}
function clearEraGroup() {
  S.eraRotateId = null;
  if (S.gizmoTarget && S.gizmoTarget.kind === 'era') { gizmo.detach(); S.gizmoTarget = null; }
  while (eraGroup.children.length) {
    const c = eraGroup.children[0];
    eraGroup.remove(c);
    disposeCloneMaterials(c);
  }
}
function findPlacementMesh(id) {
  return eraGroup.children.find(c => c.userData && c.userData.placementId === id) || null;
}
function spawnPlacement(p) {
  const tid = p.templateId || p.eraClass;
  if (!S.eraTemplates[tid] || p.consumed) return null;
  const mesh = makeBrick(tid, { scale: p.scale || S.eraScale || 1 });
  if (!mesh) return null;
  mesh.position.set(...(p.p || [0, 0, 0]));
  mesh.quaternion.set(...(p.q || [0, 0, 0, 1]));
  mesh.userData.placementId = p.id;
  mesh.userData.templateId = tid;
  mesh.userData.eraClass = p.eraClass;
  mesh.userData.baseNode = p.baseNode || '';
  eraGroup.add(mesh);
  return mesh;
}
function syncPlacementsToScene() {
  clearEraGroup();
  if (!S.modelRoot) return;
  eraGroup.position.copy(S.modelRoot.position);
  eraGroup.quaternion.copy(S.modelRoot.quaternion);
  const missing = new Set();
  for (const p of S.placements) {
    if (p.consumed) continue;
    const tid = p.templateId || p.eraClass;
    if (!S.eraTemplates[tid]) { missing.add(tid); continue; }
    spawnPlacement(p);
  }
  // 列表里可能同时存在不同变体（如软包 + 主砖）；模型重建后按需补载并重挂
  if (missing.size && !syncPlacementsToScene._retry) {
    Promise.all([...missing].map(id => ensureEraTemplate(id).then(() => true).catch(() => false))).then(rs => {
      if (!rs.some(Boolean) || !S.modelRoot) return;
      syncPlacementsToScene._retry = true;
      try { syncPlacementsToScene(); } finally { syncPlacementsToScene._retry = false; }
    });
  }
}
function removePlacementMesh(id) {
  const m = findPlacementMesh(id);
  if (!m) return;
  if (S.eraRotateId === id) {
    S.eraRotateId = null;
    if (S.gizmoTarget && S.gizmoTarget.kind === 'era') { gizmo.detach(); S.gizmoTarget = null; }
  }
  eraGroup.remove(m);
  disposeCloneMaterials(m);
}
function deletePlacement(id) {
  const idx = S.placements.findIndex(p => p.id === id);
  if (idx < 0) return;
  S.placements.splice(idx, 1);
  removePlacementMesh(id);
  if (S.activeTab === 'era') renderTab();
}
function clearAllPlacements(rebuild = true) {
  S.placements = [];
  S.nextPlacementId = 1;
  clearEraGroup();
  if (rebuild && S.activeTab === 'era') renderTab();
}
function nodeNameOf(obj) {
  let cur = obj;
  for (let i = 0; i < 12 && cur; i++) {
    if (cur.name) return cur.name;
    cur = cur.parent;
  }
  return '';
}
function findPlacementOwner(obj) {
  let cur = obj;
  for (let i = 0; i < 12 && cur; i++) {
    if (cur.userData && cur.userData.placementId !== undefined) return cur;
    cur = cur.parent;
  }
  return null;
}
function orientationForNormal(n, spinRad = 0) {
  const y = n.clone().normalize();
  let ref = new THREE.Vector3(1, 0, 0);
  if (Math.abs(y.dot(ref)) > 0.92) ref.set(0, 0, 1);
  let x = ref.clone().addScaledVector(y, -ref.dot(y)).normalize();
  let z = new THREE.Vector3().crossVectors(x, y).normalize();
  x = new THREE.Vector3().crossVectors(y, z).normalize();
  const m = new THREE.Matrix4().makeBasis(x, y, z);
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  if (spinRad) q.premultiply(new THREE.Quaternion().setFromAxisAngle(y, spinRad));
  return q;
}
function setRayFromEvent(ev) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
}
function raycastModel() {
  if (!S.modelRoot) return [];
  return raycaster.intersectObject(S.modelRoot, true).filter(h => h.object && h.object.isMesh && h.object.visible && h.distance > 0);
}
function raycastPlacements() {
  return raycaster.intersectObject(eraGroup, true).filter(h => h.object && h.object.isMesh && h.object.visible);
}
function surfaceNormalAt(hit) {
  let n = new THREE.Vector3(0, 1, 0);
  if (hit.face && hit.face.normal) {
    n.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
  }
  if (n.dot(raycaster.ray.direction) > 0) n.negate();
  return n.normalize();
}
function angleFromNormal(nWorld) {
  const c = Math.min(1, Math.max(0, Math.abs(nWorld.dot(raycaster.ray.direction))));
  return Math.acos(c) * 180 / Math.PI;
}
function placementZone(nodeName, localN) {
  const n = String(nodeName || '').toLowerCase();
  if (/(^|_)(gun|barrel|cannon|breech)/.test(n) && !/mask/.test(n)) return 'gun';
  const isTurret = /(turret|mask)/.test(n) && !/(hull|body)/.test(n);
  const ax = Math.abs(localN[0]), ay = Math.abs(localN[1]), az = Math.abs(localN[2]);
  let part;
  if (ay >= ax && ay >= az) part = localN[1] >= 0 ? 'top' : 'front';
  else if (ax >= az) part = localN[0] >= 0 ? 'front' : 'back';
  else part = 'side';
  return (isTurret ? 'turret_' : 'hull_') + part;
}
function computePlacementPose(hit) {
  const nWorld = surfaceNormalAt(hit);
  const localP = S.modelRoot.worldToLocal(hit.point.clone());
  const invQ = S.modelRoot.getWorldQuaternion(new THREE.Quaternion()).invert();
  const localN = nWorld.clone().applyQuaternion(invQ).normalize();
  const q = orientationForNormal(localN, S.eraSpin * Math.PI / 180);
  const node = nodeNameOf(hit.object);
  return {
    p: [localP.x, localP.y, localP.z],
    q: [q.x, q.y, q.z, q.w],
    n: [localN.x, localN.y, localN.z],
    node,
    zone: placementZone(node, localN),
  };
}
function hideGhost() {
  if (ghostBrick) {
    scene.remove(ghostBrick);
    disposeCloneMaterials(ghostBrick);
    ghostBrick = null;
  }
}
function updateGhost(ev) {
  if (!S.eraPlaceMode || !S.modelRoot) { hideGhost(); return; }
  if (!S.eraTemplates[S.eraNewId]) return;
  setRayFromEvent(ev);
  const hits = raycastModel();
  if (!hits.length) { hideGhost(); return; }
  const pose = computePlacementPose(hits[0]);
  if (!ghostBrick || ghostBrick.userData.templateId !== S.eraNewId || Math.abs(ghostBrick.scale.x - S.eraScale) > 1e-4) {
    hideGhost();
    ghostBrick = makeBrick(S.eraNewId, { ghost: true, scale: S.eraScale });
    if (!ghostBrick) return;
    scene.add(ghostBrick);
  }
  const wp = S.modelRoot.localToWorld(new THREE.Vector3(...pose.p));
  const wq = S.modelRoot.getWorldQuaternion(new THREE.Quaternion()).multiply(new THREE.Quaternion(...pose.q));
  ghostBrick.position.copy(wp); ghostBrick.quaternion.copy(wq);
}
async function handlePlaceClick(ev) {
  if (!S.modelRoot) return;
  try { await ensureEraTemplate(S.eraNewId); } catch (e) { showToast(e.message || String(e)); return; }
  setRayFromEvent(ev);
  const hits = raycastModel();
  if (!hits.length) { showToast('请点击坦克表面放置 ERA 砖'); return; }
  if (S.placements.length >= 300) { showToast('最多放置 300 块 ERA 砖'); return; }
  const pose = computePlacementPose(hits[0]);
  const tpl = eraTemplateInfo(S.eraNewId);
  const p = {
    id: S.nextPlacementId++, eraClass: tpl ? tpl.class : 'ERA_K_V',
    templateId: tpl ? tpl.id : S.eraNewId, variant: tpl ? tpl.variant : '',
    segment: tpl ? (tpl.segment || '') : '', scale: S.eraScale,
    p: pose.p, q: pose.q, n: pose.n, baseNode: pose.node, zone: pose.zone, consumed: false,
    modelSource: tpl ? tpl.source : '', modelNode: tpl ? tpl.node : '',
  };
  S.placements.push(p);
  spawnPlacement(p);
  if (S.activeTab === 'era') renderTab();
}

function friendlyBaseNode(n) {
  const s = String(n || '').toLowerCase();
  if (!s || s === 'root') return '车体表面';
  if (s.includes('gun') || s.includes('barrel') || s.includes('cannon')) return '火炮 / 炮管';
  if (s.includes('era')) return s.includes('turret') ? '炮塔原车 ERA' : '车体原车 ERA';
  if (s.includes('turret') || s.includes('mask')) {
    if (s.includes('side')) return '炮塔侧面';
    if (s.includes('back') || s.includes('rear')) return '炮塔后部';
    if (s.includes('top')) return '炮塔顶部';
    return '炮塔正面';
  }
  if (s.includes('wheel') || s.includes('track') || s.includes('chassis')) return '行走装置';
  if (s.includes('body') || s.includes('hull') || s.includes('armor') || s.includes('decor')) {
    if (s.includes('side') || s.includes('_l_') || s.includes('_r_')) return '车体侧面';
    if (s.includes('back') || s.includes('rear')) return '车体后部';
    if (s.includes('top')) return '车体顶部';
    return '车体正面 / 上装甲';
  }
  return '车体表面';
}

function buildEra(page, s, e) {
  const sec = document.createElement('div'); sec.className = 'section';
  page.append(sec);

  if (!S.eraCatalog || S.eraCatalog.unit !== S.activeUnit || S.eraCatalog.loading) {
    if (!S.eraCatalogLoading && (!S.eraCatalog || S.eraCatalog.unit !== S.activeUnit || !S.eraCatalog.error)) loadEraCatalog();
    const loading = !S.eraCatalog || S.eraCatalog.loading;
    sec.innerHTML = `<div class="section-title">爆炸反应装甲 ERA 装配 <span class="chip era">${loading ? '加载中' : '未加载'}</span></div>`;
    const note = document.createElement('div'); note.className = 'section-note';
    note.innerHTML = loading
      ? '正在从游戏内真实载具模型提取多种 ERA 实物模块（接触-1 / 接触-5 / 化石的主砖、软包、侧裙、炮塔楔形等，共 14 种；首次需导出供体并逐个提取，约 1–2 分钟，之后走缓存）……'
      : `读取真实 ERA 模块失败：${esc((S.eraCatalog && S.eraCatalog.error) || '未知错误')}`;
    sec.append(note);
    if (!loading && !S.eraCatalogLoading) {
      const retry = document.createElement('button'); retry.className = 'btn ghost'; retry.textContent = '重新读取';
      retry.addEventListener('click', () => { S.eraCatalog = null; loadEraCatalog(); });
      sec.append(retry);
    }
    return;
  }
  const tpls = eraCatalogTemplates();
  if (!tpls.length) {
    sec.innerHTML = `<div class="section-title">爆炸反应装甲 ERA 装配</div>`;
    const err = document.createElement('div'); err.className = 'section-note';
    err.textContent = '没有可用的真实 ERA 模型：' + ((S.eraCatalog.failed && S.eraCatalog.failed[0] && S.eraCatalog.failed[0].error) || (S.eraCatalog.error || '未知错误'));
    const retry = document.createElement('button'); retry.className = 'btn ghost'; retry.textContent = '重新读取';
    retry.addEventListener('click', () => { S.eraCatalog = null; loadEraCatalog(); });
    sec.append(err, retry);
    return;
  }
  if (!tpls.some(p => p.id === S.eraNewId)) {
    const own = Object.keys(S.eraCatalog.unitProfiles || {});
    const pick = tpls.find(t => own.includes(t.class) && t.default)
      || tpls.find(t => own.includes(t.class)) || tpls.find(t => t.default) || tpls[0];
    S.eraNewId = pick.id;
  }

  const activeCount = S.placements.filter(p => !p.consumed).length;
  const selTpl = eraTemplateInfo(S.eraNewId);
  const prof = eraProfileSummary(selTpl.class, '', selTpl.segment || '');
  sec.innerHTML = `<div class="section-title">爆炸反应装甲 ERA 装配 <span class="chip era">${S.placements.length} 块 · ${activeCount} 有效</span></div>`;
  const noteTop = document.createElement('div'); noteTop.className = 'section-note';
  noteTop.textContent = '把游戏里的真实 ERA 砖贴到坦克表面：进入贴片模式后左键单击坦克表面放置；砖块保留原车 ERA 的实体形状与迷彩贴图，防护数值读取自本车 DamageParts 的真实 ERA 参数。贴好后在 3D 视口右键任意一块 ERA，可拖动红/绿/蓝三轴圆环自由旋转（再次右键或按 Esc 退出）。';
  sec.append(noteTop);

  const bar = document.createElement('div'); bar.className = 'era-toolbar';
  const toggle = document.createElement('button');
  toggle.className = 'btn' + (S.eraPlaceMode ? ' active-mode' : '');
  toggle.textContent = S.eraPlaceMode ? '● 贴片中（点击退出）' : '进入贴片模式';
  toggle.addEventListener('click', () => setEraPlaceMode(!S.eraPlaceMode));
  const undo = document.createElement('button'); undo.className = 'btn ghost'; undo.textContent = '撤销上一块';
  undo.addEventListener('click', () => {
    const last = [...S.placements].reverse().find(p => !p.consumed);
    if (last) deletePlacement(last.id);
  });
  const clear = document.createElement('button'); clear.className = 'btn ghost danger'; clear.textContent = '清空全部';
  clear.addEventListener('click', () => { if (S.placements.length) clearAllPlacements(); });
  bar.append(toggle, undo, clear);
  sec.append(bar);

  // ERA 型号 + 实物模型（按家族分组，覆盖主砖 / 软包 / 侧裙 / 炮塔楔形等）
  const row1 = document.createElement('div'); row1.className = 'field field-wide';
  const lab1 = document.createElement('label');
  lab1.textContent = `ERA 型号与实物模型（共 ${tpls.length} 种，全部取自游戏载具 ex_era_* 节点）`;
  const sel = document.createElement('select');
  let optHtml = '', openCls = null;
  for (const t of tpls) {
    const clsKey = t.class || '';
    if (clsKey !== openCls) {
      if (openCls !== null) optHtml += '</optgroup>';
      optHtml += `<optgroup label="${esc(t.classLabel || clsKey)}">`;
      openCls = clsKey;
    }
    const sz = (t.sizeCm || []).slice(0, 3).map(v => Number(v).toFixed(0)).join('×');
    optHtml += `<option value="${esc(t.id)}">${esc(t.variant || t.label)} · ${esc(t.source)}${sz ? `（${sz} cm）` : ''}</option>`;
  }
  if (openCls !== null) optHtml += '</optgroup>';
  sel.innerHTML = optHtml;
  sel.value = S.eraNewId;
  sel.addEventListener('change', () => {
    S.eraNewId = sel.value; hideGhost();
    ensureEraTemplate(S.eraNewId).catch(err => showToast(err.message || String(err)));
    if (S.eraPlaceMode) updateAimHint();
    renderTab();
  });
  row1.append(lab1, sel);
  sec.append(row1);

  // 真实防护数据卡
  const stat = document.createElement('div'); stat.className = 'section-note era-stat';
  const segKey = String(selTpl.segment || '').toLowerCase();
  const exactHit = !!segKey && prof.source === 'unit'
    && String(prof.path || '').toLowerCase().endsWith('/' + segKey);
  const srcTxt = prof.source === 'unit'
    ? (exactHit
      ? `该实物模块对应本车真实防护（<code>${esc(prof.path)}</code>）`
      : `本车真实防护（<code>${esc(prof.path || 'DamageParts')}</code>${prof.segments > 1 ? `，共 ${prof.segments} 个分段` : ''}）`)
    : `本车未装备该型 ERA，回退为同型载具真实数据`;
  stat.innerHTML = `${srcTxt}：<b>动能 +${prof.kinetic} mm · 化学 +${prof.cumulative} mm · 耐久 ${prof.hp}</b><br>实物模型：<b>${esc(eraTemplateTitle(selTpl))}</b>（${esc(selTpl.source)} · 节点 <code>${esc(selTpl.node)}</code>，原尺寸 ${(selTpl.sizeCm || []).join(' × ')} cm，${Math.round((selTpl.bytes || 0) / 1024)} KB）`;
  sec.append(stat);

  // 尺寸 & 朝向
  const row2 = document.createElement('div'); row2.className = 'field';
  const lab2 = document.createElement('label'); lab2.textContent = '贴片尺寸倍率';
  const selSize = document.createElement('select');
  const cm = selTpl.sizeCm || [64, 44, 11];
  selSize.innerHTML = [0.75, 1, 1.25].map(v => `<option value="${v}">${v}×（约 ${(cm[0] * v).toFixed(0)}×${(cm[1] * v).toFixed(0)}×${(cm[2] * v).toFixed(1)} cm）</option>`).join('');
  if (![0.75, 1, 1.25].includes(S.eraScale)) S.eraScale = 1;
  selSize.value = String(S.eraScale);
  selSize.addEventListener('change', () => {
    S.eraScale = Number(selSize.value); hideGhost();
    if (S.eraPlaceMode) updateAimHint();
  });
  row2.append(lab2, selSize); sec.append(row2);

  const row3 = document.createElement('div'); row3.className = 'field';
  const lab3 = document.createElement('label'); lab3.textContent = '绕表面法线旋转';
  const selSpin = document.createElement('select');
  selSpin.innerHTML = [0, 90, 180, 270].map(v => `<option value="${v}">${v}°</option>`).join('');
  selSpin.value = String(S.eraSpin);
  selSpin.addEventListener('change', () => { S.eraSpin = Number(selSpin.value); hideGhost(); });
  row3.append(lab3, selSpin); sec.append(row3);

  // 贴片列表
  if (S.placements.length) {
    const list = document.createElement('div'); list.className = 'era-list';
    [...S.placements].reverse().forEach(p => {
      const item = document.createElement('div'); item.className = 'era-item' + (p.consumed ? ' consumed' : '') + (p.id === S.eraRotateId ? ' active' : '');
      const tpl = eraTemplateInfo(p.templateId || p.eraClass);
      const pp = eraProfileSummary(p.eraClass, p.zone, p.segment || (tpl && tpl.segment) || '');
      const zoneTxt = ZONE_CN[p.zone] || friendlyBaseNode(p.baseNode);
      const variantTxt = p.variant || (tpl && tpl.variant) || '';
      const titleTxt = eraClassLabel(p.eraClass) + (variantTxt ? ' · ' + variantTxt : '');
      item.innerHTML = `<div><b>#${p.id} · ${esc(titleTxt)}</b>${p.id === S.eraRotateId ? ' <span class="chip">旋转中 · 拖动三轴圆环</span>' : ''}<div class="meta">贴点：${esc(zoneTxt)} · 模型：${esc((tpl && tpl.source) || p.modelSource || '真实 ERA 砖')} · 防护 ${pp.source === 'unit' ? '本车' : '同型'} 动能 +${pp.kinetic} / 化学 +${pp.cumulative} mm</div></div>`;
      const rm = document.createElement('button'); rm.className = 'rm'; rm.textContent = '删除';
      rm.addEventListener('click', () => deletePlacement(p.id));
      item.append(rm); list.append(item);
    });
    sec.append(list);
  } else {
    const empty = document.createElement('div'); empty.className = 'section-note';
    empty.textContent = '还没有贴片。选好型号后点击「进入贴片模式」，再到中间 3D 视口点击坦克表面；挪动鼠标可预览真实 ERA 砖的贴合位置。';
    sec.append(empty);
  }

  const boundary = document.createElement('div'); boundary.className = 'section-note';
  boundary.innerHTML = '<b>防护说明：</b>贴片防护读取自本车 <code>DamageParts</code> 的 ERA 段（本车没有该型时分段回退到同型载具真实数据），用于记录该 ERA 砖的动能 / 化学防护数值。<br><b>导出边界：</b>模组会写入 <code>era_placements.json</code>（型号、贴点方位、姿态、真实防护值）并用于工坊预览；当前离线版仍不向游戏 DM 注入新增实体砖块，游戏内新增装甲需后续 DM 注入接口。';
  sec.append(boundary);
}

function missileWeaponLabel(w) {
  const file = String((w && w.file) || '').replace(/\.blk$/i, '').replace(/^\d+(?:_\d+)?mm_/i, '');
  const stop = /^(launcher|user|cannon|machinegun|rocket|mod|bmpt|bmp|t|90|72|80)$/i;
  const fromFile = file.split('_').filter(x => x && !/^\d+$/.test(x) && !stop.test(x)).slice(0, 1).join(' ');
  const raw = fromFile || (w && (w.label || (w.shells && w.shells[0] && w.shells[0].name))) || '导弹';
  let s = String(raw).replace(/^\d+(?:_\d+)?mm_/i, '').replace(/_/g, ' ').replace(/\b9m(\d+)/gi, '9M$1').trim();
  return s || '导弹';
}
function setEraPlaceMode(on) {
  if (on) {
    exitModes(true);
    S.eraPlaceMode = true;
    controls.autoRotate = false; $('autoRotate').checked = false;
    ensureEraTemplate(S.eraNewId).then(() => { if (S.eraPlaceMode) updateAimHint(); })
      .catch(e => showToast(e.message || String(e)));
  } else {
    S.eraPlaceMode = false;
    hideGhost();
  }
  updateAimHint();
  if (S.activeTab === 'era') renderTab();
}
function exitModes(silent = false) {
  const had = S.eraPlaceMode;
  S.eraPlaceMode = false;
  hideGhost();
  updateAimHint();
  syncGizmoAttachment();
  if (had && !silent && S.activeTab === 'era') renderTab();
}
function updateAimHint() {
  document.body.classList.toggle('placing', S.eraPlaceMode);
  const el = $('aimHint');
  if (S.eraPlaceMode) {
    const tpl = eraTemplateInfo(S.eraNewId);
    el.textContent = `贴片模式：左键点击坦克表面放置真实「${eraTemplateTitle(tpl) || 'ERA'}」模块，拖动旋转视角`;
    el.classList.remove('hidden');
  } else if (S.activeTab === 'era' && S.eraRotateId) {
    el.textContent = 'ERA 旋转模式：拖动红(X) / 绿(Y) / 蓝(Z) 三轴圆环自由旋转，再次右键该砖块或按 Esc 退出';
    el.classList.remove('hidden');
  } else if (S.activeTab === 'modules' && S.mod.entered) {
    const n = getModSelectedIds().length;
    if (S.mod.aHeld) {
      el.textContent = '框选模式：按住 A 并按住鼠标左键拖拽，框选多个组件；松开 A 后可用 XYZ 三轴手柄移动或旋转';
      el.classList.remove('hidden');
    } else if (n) {
      el.textContent = S.mod.gizmoMode === 'rotate'
        ? `已选 ${n} 个组件：拖动红(X) / 绿(Y) / 蓝(Z) 圆环整体旋转；按住 A 拖拽可继续加选`
        : `已选 ${n} 个组件：拖动红(X) / 绿(Y) / 蓝(Z) 箭头整体移动；切到「旋转」可拖动三轴圆环；按住 A 拖拽可继续加选`;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  } else if (S.activeTab === 'mount' && S.selectedMountId) {
    el.textContent = S.mountGizmoMode === 'rotate'
      ? '挂载旋转：拖动红(X) / 绿(Y) / 蓝(Z) 圆环旋转，右侧滑杆实时同步'
      : '挂载移动：拖动红(X) / 绿(Y) / 蓝(Z) 箭头移动，右侧滑杆实时同步';
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}
function showToast(msg) {
  const el = $('uiToast');
  if (!el) return;
  const text = (typeof msg === 'string') ? msg : (msg && (msg.verdict ? `${msg.verdict} · ${msg.summary || ''}` : (msg.summary || '')));
  el.className = 'ui-toast';
  el.textContent = text || '';
  el.classList.remove('hidden'); el.style.opacity = '1';
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.classList.add('hidden'), 360);
  }, 2600);
}
function hideToast() { const el = $('uiToast'); if (el) el.classList.add('hidden'); }

/* ================= 模块化组件视图（学习 WTModTool / 游戏 DamageParts 与 _xray） ================= */
const MOD_CATS = {
  hull: { label: '车体主装甲', color: 0x8fa8c8 },
  turret: { label: '炮塔 / 炮盾', color: 0x6d9fe0 },
  weapon: { label: '火炮与武器', color: 0xff9f43 },
  addon: { label: '附加装甲', color: 0x55c98b },
  era: { label: '爆炸反应装甲', color: 0xa6d64b },
  running: { label: '行走装置', color: 0x9b8cff },
  optics: { label: '观瞄 / 舱盖', color: 0xf2c94c },
  accessory: { label: '外部附件', color: 0xa8b7c6 },
  inner: { label: '内部模块（X 光）', color: 0x2dd4bf },
  other: { label: '其它', color: 0x7c8ea3 },
  stray: { label: '离群 / 备用件', color: 0xa1606e },
};
const MOD_CAT_ORDER = ['hull', 'turret', 'weapon', 'addon', 'era', 'running', 'optics', 'accessory', 'inner', 'other', 'stray'];
const MOD_INNER_COLORS = { engine: 0xff7a1a, ammo: 0xf45b8a, crew: 0x4ea1ff, composite: 0xa78bfa, era: 0xa6d64b, mech: 0x2dd4bf, other: 0x8b9bb4 };
const MOD_CN_RULES = [
  [/^ex_era_hull/, '车体爆炸反应装甲'], [/^ex_era_turret/, '炮塔爆炸反应装甲'], [/^ex_era/, '爆炸反应装甲'], [/^era_/, '爆炸反应装甲'],
  [/^ex_armor_turret/, '炮塔附加装甲'], [/^ex_armor_body|^ex_armor_l|^ex_armor_r/, '车体附加装甲'], [/^ex_armor/, '附加装甲'],
  [/^skin_/, '附加装甲蒙皮'], [/^ex_decor/, '外部装饰件'], [/^ex_lantern/, '车灯'], [/^ex_/, '外部挂件'],
  [/^composite_armor_hull/, '复合装甲层（车体）'], [/^composite_armor_turret/, '复合装甲层（炮塔）'], [/^composite_armor/, '复合装甲层'],
  [/^inner_armor/, '内部装甲'], [/^nbc_liner/, '三防内衬'], [/^submodule/, '内部结构件'],
  [/^ammo_body/, '车体弹药架'], [/^ammo_turret/, '炮塔弹药架'], [/^ammo/, '弹药架'],
  [/^autoloader/, '自动装弹机'], [/^cannon_breech|breech/, '炮闩'], [/^driver_controls/, '驾驶操控装置'],
  [/^driver/, '驾驶员'], [/^gunner/, '炮手'], [/^loader/, '装填手'], [/^machine_gunner/, '机枪手'], [/^commander/, '车长 / 指挥设备'], [/^crew/, '乘员'],
  [/^engine/, '发动机'], [/^transmission/, '传动装置'], [/^radiator/, '散热器'], [/^power_system/, '供电系统'],
  [/^electronic_equipment/, '电子设备'], [/^radio_station/, '电台'], [/^fire_control_system/, '火控系统'], [/^sensor/, '传感器'],
  [/^fuel_tank/, '油箱'], [/^drive_turret/, '炮塔驱动'], [/^turret_hydraulics/, '炮塔液压'],
  [/^body_front/, '车体首下'], [/^superstructure_front/, '车体首上'], [/^superstructure_side/, '车体上段侧面'], [/^superstructure_back/, '车体上段后面'], [/^superstructure_top/, '车体上段顶部'],
  [/^body_side/, '车体侧面'], [/^body_back/, '车体后面'], [/^body_top/, '车体顶部'], [/^body_bottom/, '车体底部'], [/^body_shield/, '车体侧裙板'],
  [/^body_/, '车体装甲板'], [/^@?root|^hull|^upper_hull|^lower_hull|^case_/, '车体主结构'],
  [/^bone_turret/, '炮塔主结构'], [/^bone_gun/, '炮盾 / 炮闩组件'],
  [/^bone_mg_aa|^mg_aa/, '高射机枪'], [/^bone_mg.*(twin|coax)|coax/, '并列机枪'], [/^bone_mg/, '车载机枪'],
  [/^bone_commander_ir_spotlight/, '车长红外探照灯'], [/^bone_commander_sight/, '车长观瞄镜'], [/^bone_commander/, '车长设备'],
  [/^t_[a-z0-9]+(_mod)?(_\d+)?$/, '炮塔外壳'], [/^bone_/, '车身结构'],
  [/^turret_0*1_front/, '炮塔正面 I'], [/^turret_0*2_front/, '炮塔正面 II'], [/^turret_0*1_back/, '炮塔后面 I'], [/^turret_0*2_back/, '炮塔后面 II'],
  [/^turret_0*2_side/, '炮塔侧面 II'], [/^turret_side/, '炮塔侧面'], [/^turret_back/, '炮塔后面'], [/^turret_top|^turret_03_top/, '炮塔顶部'], [/^turret_bottom/, '炮塔底部'],
  [/^turret_commander/, '车长指挥塔'], [/^turret_/, '炮塔装甲板'],
  [/^gun_mask/, '炮盾（脸）'], [/^gun_barrel_armor/, '炮管护套'], [/^gun_trunnion/, '炮耳轴'],
  [/^gun_barrel_net/, '主炮炮管（伪装网）'], [/^gun_barrel/, '主炮炮管'], [/^gun_/, '火炮部件'],
  [/^mg_|machinegun/, '机枪'],
  [/^track_l/, '左履带'], [/^track_r/, '右履带'], [/^track/, '履带'],
  [/^wheel_l_drive/, '左主动轮'], [/^wheel_r_drive/, '右主动轮'], [/^wheel_l_back/, '左诱导轮'], [/^wheel_r_back/, '右诱导轮'],
  [/^wheel_l/, '左负重轮'], [/^wheel_r/, '右负重轮'], [/^wheel/, '负重轮'], [/^suspension|^spring/, '悬挂'],
  [/^hatch/, '舱盖'], [/^optic/, '观瞄设备'],
  [/^antenna/, '天线'], [/^roll_/, '附挂件 / 软管'], [/^emtr_/, '发射器 / 杂项'], [/^decor/, '装饰件'], [/^ex_decor/, '外部装饰件'],
];
function modHex(n) { return '#' + Number(n || 0).toString(16).padStart(6, '0'); }
function stripModSuffix(n) { return String(n || '').replace(/_(dstr|destroyed|burn|burned|dead|wreck|dmg|dm|xray)$/i, ''); }
function modPartCn(name) {
  const low = stripModSuffix(name).replace(/_mesh$/i, '').toLowerCase();
  for (const [re, label] of MOD_CN_RULES) if (re.test(low)) return label;
  return low || '未命名部件';
}
function modInnerSub(name) {
  const n = stripModSuffix(name).toLowerCase();
  if (/^engine/.test(n)) return { key: 'engine', label: '发动机' };
  if (/^ammo/.test(n)) return { key: 'ammo', label: '弹药架' };
  if (/^(crew|driver|gunner|loader|commander|machine_gunner)/.test(n)) return { key: 'crew', label: '乘员' };
  if (/^composite_armor|^inner_armor|^nbc_liner|^submodule/.test(n)) return { key: 'composite', label: '复合 / 内层装甲' };
  if (/^ex_era|^ex_armor|^era/.test(n)) return { key: 'era', label: '爆反 / 外挂装甲' };
  if (/^transmission|^radiator|^power_system|^driver_controls|^fuel|^autoloader|^cannon_breech|^radio|^electronic|^fire_control|^sensor|^optic|^turret_hydraulics|^drive_turret/.test(n)) return { key: 'mech', label: '传动 / 设备' };
  return { key: 'other', label: '内部结构' };
}
function modClassifyAppearance(name) {
  const n = stripModSuffix(name).toLowerCase();
  if (/^ammo$/.test(n) || /^roll_0[2-9]$/.test(n) || /^roll_1\d$/.test(n)) return 'stray';
  if (/^ex_era|^era_/.test(n)) return 'era';
  if (/^ex_armor|^skin_|^armor_/.test(n)) return 'addon';
  if (/^track|^wheel|^suspension|^spring/.test(n)) return 'running';
  if (/^gun_|^bone_gun|^cannon|^mask|machinegun|^mg_|^bone_mg/.test(n)) return 'weapon';
  if (/^hatch|^optic|^commander|^sight|^bone_commander|^bone_optic/.test(n)) return 'optics';
  if (/^turret|^bone_turret|^gun_mask/.test(n)) return 'turret';
  if (/^body|^hull|^superstructure|^case_|^upper_hull|^lower_hull|^bone_body|^@?root|^bone_/.test(n)) return 'hull';
  if (/^ex_decor|^ex_lantern|^decor|^antenna|^ex_|^roll_|^emtr_|^exhaust/.test(n)) return 'accessory';
  return 'other';
}
function modLogicalName(mesh) {
  const n = mesh.name || '';
  const p = mesh.parent;
  if (p && p.name && n.startsWith(p.name + '_') && /^\d+$/.test(n.slice(p.name.length + 1))) return p.name;
  return n || '(未命名)';
}
function modTriCount(mesh) {
  const g = mesh.geometry; if (!g) return 0;
  return g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
}
function modUnionBox(meshes) {
  const box = new THREE.Box3();
  let any = false;
  for (const m of meshes) {
    if (!m || !m.geometry) continue;
    m.updateWorldMatrix(true, false);
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    const gb = m.geometry.boundingBox;
    if (!gb || gb.isEmpty()) continue;
    const b = gb.clone().applyMatrix4(m.matrixWorld);
    if (!b.isEmpty()) { box.union(b); any = true; }
  }
  return any ? box : new THREE.Box3();
}
function modCatColor(part) {
  const hex = part.cat === 'inner' ? (MOD_INNER_COLORS[part.sub] || MOD_INNER_COLORS.other) : (MOD_CATS[part.cat] ? MOD_CATS[part.cat].color : 0x7c8ea3);
  return new THREE.Color(hex);
}
function modCatColorCss(part) { return modHex(part.cat === 'inner' ? (MOD_INNER_COLORS[part.sub] || MOD_INNER_COLORS.other) : (MOD_CATS[part.cat] ? MOD_CATS[part.cat].color : 0x7c8ea3)); }
function modIsPartVisible(part) {
  if (!part || part.visible === false) return false;
  if (S.mod.hiddenCats[part.cat]) return false;
  if (part.cat === 'inner' && !S.mod.xrayOn) return false;
  return true;
}
function findModPart(id) {
  if (!id) return null;
  return (S.mod.parts || []).find(p => p.id === id) || null;
}
function buildAppearanceModuleParts() {
  const root = S.modelRoot;
  const map = new Map(), parts = [];
  if (!root) { S.mod.appParts = []; return; }
  root.updateMatrixWorld(true);
  root.traverse(o => {
    if (!o.isMesh) return;
    const nm = modLogicalName(o);
    const key = 'ap:' + nm;
    let part = map.get(key);
    if (!part) {
      part = { id: key, name: nm, cn: modPartCn(nm), cat: modClassifyAppearance(nm), source: 'appearance', meshes: [], visible: true, tris: 0 };
      map.set(key, part); parts.push(part);
    }
    part.meshes.push(o); part.tris += modTriCount(o);
  });
  for (const p of parts) p.box = modUnionBox(p.meshes);
  S.mod.appParts = parts;
}
function buildXrayModuleParts(root) {
  const map = new Map(), parts = [];
  root.updateMatrixWorld(true);
  root.traverse(o => {
    if (!o.isMesh) return;
    const nm = modLogicalName(o);
    const key = 'xr:' + nm;
    let part = map.get(key);
    if (!part) {
      const sub = modInnerSub(nm);
      part = { id: key, name: nm, cn: modPartCn(nm), cat: 'inner', sub: sub.key, subLabel: sub.label, source: 'xray', meshes: [], visible: true, tris: 0 };
      map.set(key, part); parts.push(part);
    }
    part.meshes.push(o); part.tris += modTriCount(o);
  });
  for (const p of parts) p.box = modUnionBox(p.meshes);
  return parts;
}
function buildExtraModuleParts() {
  const parts = [];
  const info = (typeof simTurretInfo === 'function') ? simTurretInfo() : { box: new THREE.Box3() };
  const tbox = info.box || new THREE.Box3();
  for (const pl of (S.placements || [])) {
    if (pl.consumed) continue;
    const root = findPlacementMesh(pl.id);
    if (!root) continue;
    const meshes = [];
    root.updateMatrixWorld(true);
    root.traverse(o => { if (o.isMesh) meshes.push(o); });
    if (!meshes.length) continue;
    const tid = pl.templateId || pl.eraClass;
    const tpl = (S.eraTemplates[tid] && S.eraTemplates[tid].info) || eraTemplateInfo(tid);
    const title = eraTemplateTitle(tpl) || tid || 'ERA';
    const b = new THREE.Box3().setFromObject(root);
    const c = b.isEmpty() ? root.getWorldPosition(new THREE.Vector3()) : b.getCenter(new THREE.Vector3());
    const onTurret = simEraIsTurret(pl, c, tbox);
    let tris = 0; for (const m of meshes) tris += modTriCount(m);
    parts.push({
      id: 'era:' + pl.id, name: 'era_placement_' + pl.id,
      cn: '爆反贴片 #' + pl.id + ' · ' + title,
      cat: 'era', source: 'era', meshes, root, placementId: pl.id,
      visible: true, tris, _group: onTurret ? 'turret' : 'hull', _startWorldPos: c.clone(), _zone0: pl.zone || '',
    });
  }
  for (const m of (S.mounts || [])) {
    const root = findMountObject(m.id);
    if (!root) continue;
    const meshes = [];
    root.updateMatrixWorld(true);
    root.traverse(o => { if (o.isMesh) meshes.push(o); });
    if (!meshes.length) continue;
    const b = new THREE.Box3().setFromObject(root);
    const c = b.isEmpty() ? root.getWorldPosition(new THREE.Vector3()) : b.getCenter(new THREE.Vector3());
    const onTurret = !b.isEmpty() && simPointOnTurret(c, tbox);
    let tris = 0; for (const mesh of meshes) tris += modTriCount(mesh);
    parts.push({
      id: 'mount:' + m.id, name: 'mounted_weapon_' + m.id,
      cn: '外车挂载 · ' + (m.label || '武器') + (m.sourceName ? '（' + m.sourceName + '）' : ''),
      cat: 'weapon', source: 'mount', meshes, root, mountId: m.id,
      visible: true, tris, _group: onTurret ? 'turret' : 'hull', _startWorldPos: c.clone(),
    });
  }
  S.mod.extraParts = parts;
}
function modSyncParts() {
  S.mod.parts = [...(S.mod.appParts || []), ...(S.mod.extraParts || []), ...(S.mod.xrayParts || [])];
  S.mod.meshPart = new Map();
  for (const p of S.mod.parts) for (const m of p.meshes) S.mod.meshPart.set(m, p);
}
function modRemoveHelper() {
  if (S.mod.helper) {
    scene.remove(S.mod.helper);
    S.mod.helper.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && m.dispose && m.dispose());
    });
    S.mod.helper = null;
  }
}
function modPartBox(part) {
  if (!part) return new THREE.Box3();
  return modUnionBox(part.meshes);
}
function getModSelectedIds() {
  const ids = Array.isArray(S.mod.selectedIds) ? S.mod.selectedIds : [];
  return ids.filter(id => !!findModPart(id));
}
function modMeshUnderTurret(mesh) {
  let p = mesh;
  while (p) {
    const n = String(p.name || '').toLowerCase();
    if (n === 'bone_turret' || /^bone_turret(_|$)/.test(n)) return true;
    p = p.parent;
  }
  // 兼容 _xray 扁平模型 / 没有 bone_turret 祖先的模型：按部件名判断
  const nm = stripModSuffix(String(mesh.name || '')).toLowerCase();
  return /(^|_)turret(_|$)/.test(nm)
    || /^(gun_barrel|gun_mask|bone_gun|cannon|breech)/.test(nm)
    || /^(ammo_turret|ex_era_turret|ex_armor_turret|composite_armor_turret)/.test(nm)
    || /^(gunner|loader|commander|machine_gunner|optic_gun)/.test(nm);
}
function modPartGroup(part) {
  if (part && (part._group === 'turret' || part._group === 'hull')) return part._group;
  if (!part || !part.meshes || !part.meshes.length) return 'hull';
  let turret = 0;
  for (const m of part.meshes) if (modMeshUnderTurret(m)) turret++;
  return turret > 0 ? 'turret' : 'hull';
}
function modGroupPartIds(group) {
  const out = [];
  for (const p of (S.mod.parts || [])) {
    if (!modIsPartVisible(p)) continue;
    if (modPartGroup(p) === group) out.push(p.id);
  }
  return out;
}
function modPartIsGroupAnchor(part) {
  if (!part) return false;
  if (part.source === 'xray' || part.source === 'era' || part.source === 'mount') return false;
  const nm = stripModSuffix(part.name || '').toLowerCase();
  const grp = modPartGroup(part);
  if (grp === 'turret') {
    if (/^bone_turret(_\d+)?$/.test(nm)) return true;
    // T 系列主炮塔外壳（如 t_80u / t_80u_mod）
    if (/^t_[a-z0-9]+(_mod)?(_\d+)?$/.test(nm) && part.cat !== 'addon' && part.cat !== 'era') return true;
    return part.cat === 'turret' && !/^(gun_|mg_|machinegun|bone_mg)/.test(nm);
  }
  if (/^@?root(_\d+)?$/.test(nm)) return true;
  if (/^(hull|bone_body|body|superstructure)(_\d+)?$/.test(nm)) return true;
  return part.cat === 'hull' && !/^bone_/.test(nm);
}
function modExpandGroupIds(ids) {
  const out = [];
  const add = (id) => { if (id && !out.includes(id)) out.push(id); };
  for (const id of (ids || [])) {
    add(id);
    const p = findModPart(id);
    if (p && modPartIsGroupAnchor(p)) {
      for (const gid of modGroupPartIds(modPartGroup(p))) add(gid);
    }
  }
  return out;
}
function modUpdateSelectionHelper() {
  modRemoveHelper();
  const ids = getModSelectedIds();
  if (!ids.length) { syncModMoveRoot(); return; }
  const grp = new THREE.Group(); grp.name = 'mod_selection_helpers';
  for (const id of ids) {
    const p = findModPart(id);
    if (!p || !modIsPartVisible(p)) continue;
    const box = modPartBox(p);
    if (box.isEmpty()) continue;
    const helper = new THREE.Box3Helper(box, 0xffa53a);
    helper.material.depthTest = false; helper.material.transparent = true; helper.material.opacity = 0.95; helper.renderOrder = 999;
    grp.add(helper);
  }
  if (grp.children.length) { scene.add(grp); S.mod.helper = grp; }
  syncModMoveRoot();
}
function applyModMaterials() {
  const op = Math.max(0.05, Math.min(1, Number(S.mod.opacity) || 1));
  const wire = !!($('wireframe') && $('wireframe').checked);
  for (const p of [...(S.mod.appParts || []), ...(S.mod.extraParts || [])]) {
    const tint = modCatColor(p);
    for (const m of p.meshes) {
      if (!m.userData._modOrigMat) m.userData._modOrigMat = m.material;
      const rawOrig = m.userData._modOrigMat;
      const orig = Array.isArray(rawOrig) ? rawOrig[0] : rawOrig;
      if (!orig) continue;
      if (!m.userData._modMat) {
        const mm = orig.clone();
        m.userData._modMat = mm; m.material = mm;
      }
      const mm = m.userData._modMat;
      if (S.mod.colored) mm.color.copy(tint); else mm.color.copy(orig.color || new THREE.Color(0xffffff));
      const transparent = !!orig.transparent || op < 0.995;
      if (mm.transparent !== transparent) { mm.transparent = transparent; mm.needsUpdate = true; }
      const baseOp = Number.isFinite(orig.opacity) ? orig.opacity : 1;
      mm.opacity = Math.min(baseOp, op);
      mm.depthWrite = orig.depthWrite === false ? false : (!transparent || op > 0.78);
      if ('wireframe' in mm) mm.wireframe = wire;
      if (mm.emissive) {
        if (S.mod.selectedIds && S.mod.selectedIds.includes(p.id)) { mm.emissive.setHex(0xff8c1a); mm.emissiveIntensity = 0.62; }
        else if (orig.emissive) { mm.emissive.copy(orig.emissive); mm.emissiveIntensity = orig.emissiveIntensity ?? 1; }
        else { mm.emissive.setHex(0x000000); mm.emissiveIntensity = 1; }
      }
    }
  }
  for (const p of (S.mod.xrayParts || [])) {
    const col = modCatColor(p);
    for (const m of p.meshes) {
      const mm = m.userData._modMat;
      if (!mm) continue;
      if (S.mod.selectedIds && S.mod.selectedIds.includes(p.id)) { mm.emissive.setHex(0xffb347); mm.emissiveIntensity = 1.0; }
      else { mm.emissive.copy(col).multiplyScalar(0.28); mm.emissiveIntensity = 1; }
      if ('wireframe' in mm) mm.wireframe = wire;
    }
  }
}
function applyModVisibility() {
  for (const p of (S.mod.parts || [])) {
    const vis = modIsPartVisible(p);
    for (const m of p.meshes) m.visible = vis;
  }
  if (S.mod.xrayRoot) S.mod.xrayRoot.visible = !!S.mod.xrayOn;
}
function frameModuleView() {
  if (!S.modelRoot) return;
  const box = (S.mainBox && !S.mainBox.isEmpty()) ? S.mainBox.clone() : computeRobustBox(S.modelRoot);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const dist = maxDim * 1.4;
  camera.position.set(center.x + dist * 0.62, center.y + maxDim * 0.42, center.z + dist * 0.78);
  controls.target.set(center.x, center.y, center.z);
  controls.minDistance = maxDim * 0.22; controls.maxDistance = maxDim * 7;
  controls.update();
}
function enterModuleView() {
  if (S.mod.entered) return !!S.modelRoot;
  if (!S.modelRoot) { S.mod.error = '主模型还在加载，请稍候…'; return false; }
  if (S.eraPlaceMode) exitModes(true);
  S.mod.error = null;
  S.mod.entered = true;
  document.body.classList.add('modules-mode');
  // 挂载武器与贴上的 ERA 都属于主坦克绑定模型，进入组件页一并显示、上色并参与选中
  mountGroup.visible = true; eraGroup.visible = true; labelGroup.visible = false;
  if (S.mountHelper) S.mountHelper.visible = false;
  if (S.donor.root) S.donor.root.visible = false;
  S.mod.savedCamera = { pos: camera.position.clone(), target: controls.target.clone() };
  buildAppearanceModuleParts();
  buildExtraModuleParts();
  modSyncParts();
  modReclassifyWithInfo();
  if (S.mod.xrayRoot) {
    S.mod.xrayRoot.position.copy(S.modelRoot.position);
    S.mod.xrayRoot.visible = !!S.mod.xrayOn;
  }
  applyModMaterials();
  applyModVisibility();
  frameModuleView();
  modUpdateSelectionHelper();
  loadModuleInfo(S.activeUnit);
  return true;
}
function exitModuleView() {
  if (!S.mod.entered) return;
  S.mod.entered = false;
  controls.enabled = true;
  document.body.classList.remove('modules-mode', 'mod-a-held');
  S.mod.aHeld = false;
  S.mod.boxDrag = null;
  if (S.gizmoTarget && S.gizmoTarget.kind === 'module') {
    try { gizmo.detach(); } catch (_) {}
    gizmoHelper.visible = false;
    S.gizmoTarget = null;
  }
  modMoveRoot.visible = false; S.mod.moveLastPos = null;
  S.mod.rotateLastQ = null; S.mod.gizmoMode = 'translate';
  S.mod.selectedIds = []; S.mod.selectedId = null;
  hideModSelectBox(); renderModSelectionBar();
  if (S.modelRoot) {
    S.modelRoot.traverse(o => {
      if (!o.isMesh) return;
      if (o.userData._modMat) {
        if (o.userData._modOrigMat) o.material = o.userData._modOrigMat;
        o.userData._modMat.dispose();
        delete o.userData._modMat;
      }
      o.visible = true;
    });
  }
  if (S.mod.xrayRoot) {
    S.mod.xrayRoot.visible = false;
    for (const p of (S.mod.xrayParts || [])) {
      const col = modCatColor(p);
      for (const m of p.meshes) { const mm = m.userData._modMat; if (mm && mm.emissive) { mm.emissive.copy(col).multiplyScalar(0.28); mm.emissiveIntensity = 1; } }
    }
  }
  // 还原组件页里给 ERA 贴片 / 外车挂载武器临时套上的分色材质与显隐状态
  for (const p of (S.mod.extraParts || [])) {
    for (const m of p.meshes) {
      if (m.userData._modMat) {
        if (m.userData._modOrigMat) m.material = m.userData._modOrigMat;
        m.userData._modMat.dispose();
        delete m.userData._modMat;
      }
      m.visible = true;
    }
  }
  eraGroup.traverse(o => { if (o.isMesh) o.visible = true; });
  mountGroup.traverse(o => { if (o.isMesh) o.visible = true; });
  modRemoveHelper();
  mountGroup.visible = true; eraGroup.visible = true; labelGroup.visible = true;
  if (S.donor.root) S.donor.root.visible = true;
  if (S.mod.savedCamera) {
    camera.position.copy(S.mod.savedCamera.pos); controls.target.copy(S.mod.savedCamera.target); S.mod.savedCamera = null; controls.update();
  }
  applyWireframe(!!($('wireframe') && $('wireframe').checked));
}
function resetModuleState() {
  if (S.mod.xrayRoot) {
    scene.remove(S.mod.xrayRoot);
    S.mod.xrayRoot.traverse(o => {
      if (o.isMesh) {
        if (o.geometry) o.geometry.dispose();
        if (o.userData._modMat) o.userData._modMat.dispose();
        else if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && m.dispose && m.dispose());
      }
    });
  }
  modRemoveHelper();
  modMoveRoot.visible = false;
  controls.enabled = true;
  hideModSelectBox(); renderModSelectionBar();
  document.body.classList.remove('modules-mode', 'mod-a-held');
  Object.assign(S.mod, {
    entered: false, colored: true, opacity: 1, xrayOn: false, xrayLoading: false, xrayError: null,
    xrayRoot: null, xrayUnit: null, xrayModel: '', xrayToken: (S.mod.xrayToken || 0) + 1,
    hiddenCats: { stray: true }, search: '', parts: [], appParts: [], extraParts: [], xrayParts: [], meshPart: new Map(),
    selectedId: null, selectedIds: [], aHeld: false, boxDrag: null, moveLastPos: null,
    gizmoMode: 'translate', rotateLastQ: null, helper: null,
    infoMap: null, infoList: null, infoUnit: null,
    infoLoading: false, infoError: null, infoToken: (S.mod.infoToken || 0) + 1,
    savedCamera: null, error: null,
  });
}
function modReclassifyWithInfo() {
  if (!S.mod.infoMap) return;
  for (const p of (S.mod.appParts || [])) {
    if (p.cat !== 'addon' || p._reclassDone) continue;
    p._reclassDone = true;
    const info = lookupPartInfo(p.name);
    const grp = info ? `${info.group || ''} ${info.path || ''}` : '';
    if (info && /era/i.test(grp)) {
      p.cat = 'era';
      p.cn = p.cn.replace('附加装甲', '反应装甲');
    }
  }
}
async function loadModuleInfo(unit) {
  if (!unit) return;
  if (S.mod.infoUnit === unit && S.mod.infoMap) { modReclassifyWithInfo(); return; }
  const token = ++S.mod.infoToken;
  S.mod.infoLoading = true; S.mod.infoError = null;
  try {
    const res = await apiGet('/api/module_info?unit=' + encodeURIComponent(unit));
    if (token !== S.mod.infoToken || S.activeUnit !== unit) return;
    if (!res.ok) throw new Error(res.error || '读取失败');
    const map = new Map(); const list = res.parts || [];
    for (const p of list) {
      const nm = String(p.name || '').toLowerCase();
      const leaf = String(p.leaf || '').toLowerCase();
      if (nm && !map.has(nm)) map.set(nm, p);
      if (leaf && !map.has(leaf)) map.set(leaf, p);
    }
    S.mod.infoMap = map; S.mod.infoList = list; S.mod.infoUnit = unit;
    // 用游戏 DamageParts 校准名字带 ex_armor 但实际属于 ERA 总成的组件
    modReclassifyWithInfo();
  } catch (e) {
    if (token === S.mod.infoToken) S.mod.infoError = e.message || String(e);
  } finally {
    if (token === S.mod.infoToken) {
      S.mod.infoLoading = false;
      if (S.activeTab === 'modules' && S.mod.entered) {
        applyModMaterials();
        renderTab();
      }
    }
  }
}
function lookupPartInfo(name) {
  const map = S.mod.infoMap; if (!map) return null;
  const raw = String(name || '').toLowerCase();
  const base = stripModSuffix(raw).replace(/_mesh$/, '');
  const exactKeys = [base + '_dm', base, base + '_dmg', base + '_xray', raw];
  for (let i = 0; i < exactKeys.length; i++) {
    const k = exactKeys[i];
    if (map.has(k)) return Object.assign({}, map.get(k), { _match: i <= 1 ? 'exact' : 'alias' });
  }
  const b2 = base.replace(/_\d+$/, '');
  if (b2 !== base) {
    for (const k of [b2 + '_dm', b2, b2 + '_xray']) {
      if (map.has(k)) return Object.assign({}, map.get(k), { _match: 'prefix' });
    }
  }
  const list = S.mod.infoList || []; let best = null;
  for (const p of list) {
    const pn = stripModSuffix(String(p.name || '').toLowerCase());
    if (!pn) continue;
    if (pn === base || base.startsWith(pn + '_') || pn.startsWith(base + '_')) {
      const d = Math.abs(pn.length - base.length);
      if (!best || d < best.d) best = { p, d };
    }
  }
  return best ? Object.assign({}, best.p, { _match: 'prefix' }) : null;
}
function modFmtMm(v) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return String(v);
  if (Math.abs(n) < 1) return `${n} mm`;
  return `${Math.round(n * 10) / 10} mm`;
}
async function ensureXrayModel() {
  if (S.mod.xrayLoading) return;
  const unit = S.activeUnit; if (!unit) return;
  const token = ++S.mod.xrayToken;
  S.mod.xrayLoading = true; S.mod.xrayError = null; S.mod.xrayOn = true;
  if (S.activeTab === 'modules') renderTab();
  try {
    const res = await apiGet('/api/module_model?unit=' + encodeURIComponent(unit) + '&kind=xray');
    if (token !== S.mod.xrayToken || S.activeUnit !== unit) return;
    if (!res.ok) throw new Error(res.error || 'X 光内部模型加载失败');
    const gltf = await new GLTFLoader().loadAsync(res.url + '?t=' + Date.now());
    if (token !== S.mod.xrayToken || S.activeUnit !== unit) {
      gltf.scene.traverse(o => { if (o.isMesh) { if (o.geometry) o.geometry.dispose(); (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m && m.dispose && m.dispose()); } });
      return;
    }
    const root = gltf.scene;
    root.traverse(o => {
      if (!o.isMesh) return;
      o.castShadow = false; o.receiveShadow = false;
      const old = o.material;
      const nm = modLogicalName(o); const sub = modInnerSub(nm);
      const col = new THREE.Color(MOD_INNER_COLORS[sub.key] || MOD_INNER_COLORS.other);
      const mm = new THREE.MeshStandardMaterial({ color: col, roughness: 0.55, metalness: 0.12, emissive: col.clone().multiplyScalar(0.28), emissiveIntensity: 1 });
      o.userData._modMat = mm; o.material = mm;
      if (old) (Array.isArray(old) ? old : [old]).forEach(m => m && m.dispose && m.dispose());
    });
    if (S.modelRoot) root.position.copy(S.modelRoot.position);
    root.visible = true;
    scene.add(root);
    S.mod.xrayRoot = root; S.mod.xrayUnit = unit; S.mod.xrayModel = res.model || '';
    S.mod.xrayParts = buildXrayModuleParts(root);
    modSyncParts();
    if (S.mod.opacity > 0.9) S.mod.opacity = 0.42;
    S.mod.xrayOn = true;
    applyModMaterials(); applyModVisibility();
    if (S.mod.selectedId) modUpdateSelectionHelper();
  } catch (e) {
    if (token === S.mod.xrayToken) { S.mod.xrayError = e.message || String(e); S.mod.xrayOn = false; }
  } finally {
    if (token === S.mod.xrayToken) {
      S.mod.xrayLoading = false;
      if (S.activeUnit === unit && S.activeTab === 'modules' && S.mod.entered) {
        if (S.mod.selectedId) modUpdateSelectionHelper();
        renderTab();
      }
    }
  }
}
function renderModInfo() {
  const box = $('modInfo'); if (!box) return;
  const p = findModPart(S.mod.selectedId);
  if (!p) {
    box.innerHTML = `<div class="mi-hint">点击 3D 中的部件，或在下方列表选择组件；<b>按住 A + 鼠标左键拖拽</b>可框选多个组件（可多次框选加选），拖红/绿/蓝三轴箭头一起移动。<br>双击 3D 部件 / 点击列表项可聚焦。勾选「X 光内部模块」可叠加游戏 _xray 里的发动机、弹药架、乘员、复合装甲层。</div>`;
    return;
  }
  const selIds = getModSelectedIds();
  const isExtra = p.source === 'era' || p.source === 'mount';
  const pinfo = isExtra ? null : lookupPartInfo(p.name);
  const catLabel = MOD_CATS[p.cat] ? MOD_CATS[p.cat].label : p.cat;
  const rows = [];
  rows.push(['分类', p.source === 'xray' ? `内部模块 · ${p.subLabel}` : catLabel]);
  rows.push(['来源', p.source === 'xray' ? '游戏 _xray 内部模块模型'
    : p.source === 'era' ? '你贴到坦克上的 ERA 贴片（已绑定主模型）'
    : p.source === 'mount' ? '从供体坦克挂载到主坦克的武器（已绑定主模型）'
    : '外观模型节点（游戏 GLB 节点名）']);
  rows.push(['三角面', Math.round(p.tris || 0).toLocaleString()]);
  if (p.source === 'era') {
    const pl = (S.placements || []).find(x => x.id === p.placementId);
    const tpl = pl ? ((S.eraTemplates[pl.templateId || pl.eraClass] && S.eraTemplates[pl.templateId || pl.eraClass].info) || eraTemplateInfo(pl.templateId || pl.eraClass)) : null;
    if (tpl) rows.push(['ERA 型号', eraTemplateTitle(tpl)]);
    if (pl && pl.baseNode) rows.push(['原贴附节点', pl.baseNode]);
    rows.push(['绑定位置', p._group === 'turret' ? '随炮塔运动' : '随车体运动']);
  } else if (p.source === 'mount') {
    const m = findMount(p.mountId);
    if (m) {
      rows.push(['挂载武器', m.label || '武器']);
      rows.push(['供体坦克', m.sourceName || m.sourceUnit || '—']);
      if (m.weaponType === 'missile' && m.weaponLabel) rows.push(['发射弹药', m.weaponLabel]);
      rows.push(['绑定位置', p._group === 'turret' ? '随炮塔运动' : '随车体运动']);
    }
  }
  if (pinfo) {
    const f = pinfo.fields || {};
    if (f.armorThickness != null && f.armorThickness !== '') rows.push(['装甲厚度', modFmtMm(f.armorThickness)]);
    if (f.armorClass) rows.push(['装甲材质', String(f.armorClass)]);
    const q = f.genericArmorQuality ?? f.armorQuality ?? f.cumulativeArmorQuality;
    if (q != null && q !== '') rows.push(['质量系数', String(q)]);
    const maxT = f.armorEffectiveThicknessMax ?? f.genericEffectiveThicknessMax;
    if (maxT != null && maxT !== '') rows.push(['等效上限', modFmtMm(maxT)]);
    if (f.hp != null && f.hp !== '' && String(f.hp) !== '10000') rows.push(['部件 HP', String(f.hp)]);
    rows.push(['DamageParts', pinfo.path + (pinfo._match === 'prefix' ? '（近似匹配）' : '')]);
  }
  let html = `<div class="mi-title"><span class="dot" style="width:9px;height:9px;border-radius:50%;display:inline-block;background:${modCatColorCss(p)}"></span>${esc(p.cn)}</div>
    <div class="mi-node">${esc(p.name)}</div>
    ${selIds.length > 1 ? `<div class="mi-hint" style="margin-top:4px;color:#ffc46b">已同时选中 ${selIds.length} 个组件：拖动红(X)/绿(Y)/蓝(Z) 箭头可整体移动，切到「旋转」可绕整体中心三轴旋转，按住 A 框选可继续加选。</div>` : ''}
    ${isExtra ? `<div class="mi-hint" style="margin-top:4px;color:#ffc46b">这是绑定在主坦克上的${p.source === 'era' ? 'ERA 贴片' : '外车挂载武器'}：用三轴手柄移动，切到「旋转」后拖圆环自由旋转；改动会同步写回${p.source === 'era' ? 'ERA 贴片' : '挂载武器'}数据。</div>` : ''}
    <div class="mi-grid">${rows.map(([k, v]) => `<div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>`).join('')}</div>`;
  if (S.mod.infoLoading) html += `<div class="mi-hint" style="margin-top:5px">正在读取游戏 DamageParts 部件表…</div>`;
  else if (S.mod.infoError) html += `<div class="mi-hint" style="margin-top:5px">部件表读取失败：${esc(S.mod.infoError)}</div>`;
  else if (!pinfo && !isExtra) html += `<div class="mi-hint" style="margin-top:5px">未在 DamageParts 中直接匹配到同名装甲段（外观节点名与受击板名并非一一对应）。</div>`;
  box.innerHTML = html;
}
function renderModList() {
  const el = $('modList'); if (!el) return;
  const q = (S.mod.search || '').trim().toLowerCase();
  const parts = (S.mod.parts || []).filter(p => {
    if (!q) return true;
    const catLabel = p.cat === 'inner' ? `内部 ${p.subLabel || ''}` : (MOD_CATS[p.cat] ? MOD_CATS[p.cat].label : p.cat);
    return (p.cn || '').toLowerCase().includes(q) || (p.name || '').toLowerCase().includes(q) || catLabel.toLowerCase().includes(q);
  });
  if (!parts.length) { el.innerHTML = '<div class="mod-empty">没有匹配的组件</div>'; return; }
  let html = '';
  for (const cat of MOD_CAT_ORDER) {
    const list = parts.filter(p => p.cat === cat);
    if (!list.length) continue;
    list.sort((a, b) => a.cn.localeCompare(b.cn, 'zh') || a.name.localeCompare(b.name));
    const hidden = !!S.mod.hiddenCats[cat];
    const catColor = cat === 'inner' ? MOD_INNER_COLORS.other : (MOD_CATS[cat] ? MOD_CATS[cat].color : 0x7c8ea3);
    html += `<div class="mod-group-title"><span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${modHex(catColor)};margin-right:4px"></span>${esc(MOD_CATS[cat].label)} · ${list.length}</span><span>${hidden ? '已整类隐藏' : ''}</span></div>`;
    for (const p of list) {
      const isExtra = p.source === 'era' || p.source === 'mount';
      const pi = isExtra ? null : lookupPartInfo(p.name);
      let extra = '';
      if (pi && pi.fields && pi.fields.armorThickness != null && pi.fields.armorThickness !== '') extra = ` · ${modFmtMm(pi.fields.armorThickness)}`;
      if (isExtra) extra = ` · ${p._group === 'turret' ? '随炮塔' : '随车体'}`;
      const off = p.visible === false;
      const sel = Array.isArray(S.mod.selectedIds) && S.mod.selectedIds.includes(p.id);
      const srcTag = p.source === 'xray' ? `内部·${esc(p.subLabel)} · ` : p.source === 'era' ? 'ERA 贴片 · ' : p.source === 'mount' ? '外车挂载 · ' : '';
      const triTag = p.source === 'xray' ? 'X光 ' : p.source === 'era' ? 'ERA ' : p.source === 'mount' ? '外车 ' : '';
      html += `<div class="mod-item ${sel ? 'selected' : ''} ${off ? 'part-off' : ''}" data-id="${esc(p.id)}">
        <input type="checkbox" data-vis="1" data-id="${esc(p.id)}" ${off ? '' : 'checked'} title="显示 / 隐藏此组件"/>
        <span class="dot" style="background:${modCatColorCss(p)}"></span>
        <div class="m-main"><div class="m-name">${esc(p.cn)}</div><div class="m-sub">${srcTag}${esc(p.name)}${extra}</div></div>
        <span class="m-tris">${triTag}${Math.round(p.tris || 0).toLocaleString()}</span>
      </div>`;
    }
  }
  el.innerHTML = html;
}
function updateModListSelection() {
  const ids = new Set(getModSelectedIds());
  document.querySelectorAll('#modList .mod-item').forEach(el => el.classList.toggle('selected', ids.has(el.dataset.id)));
}
function setModSelection(ids, opts = {}) {
  const add = !!opts.add;
  const next = add ? getModSelectedIds().slice() : [];
  for (const id of (ids || [])) {
    if (findModPart(id) && !next.includes(id)) next.push(id);
  }
  S.mod.selectedIds = next;
  S.mod.selectedId = next.length ? next[next.length - 1] : null;
  applyModMaterials();
  modUpdateSelectionHelper();
  renderModInfo();
  renderModSelectionBar();
  updateModListSelection();
  syncGizmoAttachment();
}
function selectModPart(id, focus, opts = {}) {
  const p = findModPart(id); if (!p) return;
  let ids = [id];
  if (!opts.add && !opts.single && modPartIsGroupAnchor(p)) {
    const grp = modPartGroup(p);
    const groupIds = modGroupPartIds(grp);
    if (groupIds.length > ids.length) {
      ids = groupIds;
      showToast(grp === 'turret'
        ? `已选中炮塔及上方 ${ids.length} 个组件`
        : `已选中车体及周边 ${ids.length} 个组件（不含炮塔）`);
    }
  }
  setModSelection(ids, { add: !!opts.add });
  if (focus) focusModPart(p);
}
function renderModSelectionBar() {
  const el = $('modSelectionBar'); if (!el) return;
  const active = S.activeTab === 'modules' && S.mod.entered;
  const ids = active ? getModSelectedIds() : [];
  if (!ids.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const chips = ids.map(id => {
    const p = findModPart(id); if (!p) return '';
    return `<span class="mod-sel-chip" title="${esc(p.name || '')}"><span>${esc(p.cn || p.name || id)}</span><button data-remove-sel="${esc(id)}" title="从选择中移除">×</button></span>`;
  }).join('');
  el.innerHTML = `<span class="ms-title">已选 ${ids.length} 个组件</span>${chips}<span class="ms-tip">按住 A 可继续加选 · 切「移动 / 旋转」拖三轴手柄</span><button class="ms-clear" data-clear-sel="1">清空选择</button>`;
  el.classList.remove('hidden');
}
function modSelectionWorldBox() {
  const box = new THREE.Box3();
  for (const id of getModSelectedIds()) {
    const p = findModPart(id); if (!p) continue;
    const b = modPartBox(p);
    if (!b.isEmpty()) box.union(b);
  }
  return box;
}
function syncModMoveRoot() {
  if (S.gizmoDragging && S.gizmoTarget && S.gizmoTarget.kind === 'module' && modMoveRoot.visible) return;
  if (!S.mod || !S.mod.entered) {
    if (modMoveRoot) modMoveRoot.visible = false;
    if (S.mod) S.mod.moveLastPos = null;
    return;
  }
  const ids = getModSelectedIds();
  if (!ids.length) {
    modMoveRoot.visible = false; S.mod.moveLastPos = null;
    return;
  }
  const box = modSelectionWorldBox();
  if (box.isEmpty()) {
    modMoveRoot.visible = false; S.mod.moveLastPos = null;
    return;
  }
  const c = box.getCenter(new THREE.Vector3());
  modMoveRoot.position.copy(c);
  modMoveRoot.quaternion.identity();
  modMoveRoot.updateMatrixWorld(true);
  modMoveRoot.visible = true;
  S.mod.moveLastPos = c.clone();
  S.mod.rotateLastQ = modMoveRoot.quaternion.clone();
}
// 选中组件（含 ERA 贴片 / 外车挂载武器）的实际变换根节点：
// 主模型组件按单个 mesh 处理（父级被选中时避免重复位移），ERA / 挂载以各自的根 Group 整体变换
function modCollectSelectedRoots() {
  const ids = getModSelectedIds();
  const parts = ids.map(findModPart).filter(Boolean);
  const meshSet = new Set();
  for (const p of parts) for (const m of (p.meshes || [])) meshSet.add(m);
  const out = [], seen = new Set();
  for (const p of parts) {
    if (p.root) {
      if (!seen.has(p.root)) { seen.add(p.root); out.push({ obj: p.root, part: p }); }
      continue;
    }
    for (const m of (p.meshes || [])) {
      if (!m || !m.parent || seen.has(m)) continue;
      let ancestorSelected = false, par = m.parent;
      while (par) { if (meshSet.has(par)) { ancestorSelected = true; break; } par = par.parent; }
      if (ancestorSelected) continue;
      seen.add(m); out.push({ obj: m, part: p });
    }
  }
  return out;
}
function modSyncExtraTransformsFromScene() {
  for (const p of (S.mod.extraParts || [])) {
    if (!p.root) continue;
    if (p.source === 'era') {
      const pl = (S.placements || []).find(x => x.id === p.placementId);
      if (!pl) continue;
      pl.p = [round3(p.root.position.x), round3(p.root.position.y), round3(p.root.position.z)];
      pl.q = [p.root.quaternion.x, p.root.quaternion.y, p.root.quaternion.z, p.root.quaternion.w];
    } else if (p.source === 'mount') {
      const m = findMount(p.mountId);
      if (!m) continue;
      m.pos = [round3(p.root.position.x), round3(p.root.position.y), round3(p.root.position.z)];
      m.rot = [normDeg(p.root.rotation.x / MOUNT_DEG), normDeg(p.root.rotation.y / MOUNT_DEG), normDeg(p.root.rotation.z / MOUNT_DEG)];
    }
  }
}
function modRefreshExtraGroups() {
  if (typeof simTurretInfo !== 'function') return;
  const info = simTurretInfo();
  const box = info.box || new THREE.Box3();
  const tmp = new THREE.Box3();
  for (const p of (S.mod.extraParts || [])) {
    if (!p.root) continue;
    p.root.updateWorldMatrix(true, true);
    tmp.setFromObject(p.root);
    if (tmp.isEmpty()) continue;
    const c = tmp.getCenter(new THREE.Vector3());
    const orig = c.clone().addScaledVector(p._startWorldPos || c, -1).length();
    if (orig < 0.04) continue; // 原地旋转 / 微小位移：保持原绑定归属不变
    if (p.source === 'era') {
      const onTurret = simPointOnTurret(c, box, 0.35);
      p._group = onTurret ? 'turret' : 'hull';
      const pl = (S.placements || []).find(x => x.id === p.placementId);
      if (pl) pl.zone = onTurret ? 'turret_moved' : 'hull_moved';
      p._startWorldPos = c.clone();
    } else if (p.source === 'mount') {
      p._group = simPointOnTurret(c, box) ? 'turret' : 'hull';
      p._startWorldPos = c.clone();
    }
  }
}
function modFinalizeModuleDrag() {
  if (!S.mod || !S.mod.entered) return;
  modRefreshExtraGroups();
  S.mod.moveLastPos = null;
  S.mod.rotateLastQ = null;
  modMoveRoot.quaternion.identity();
  modUpdateSelectionHelper();
  renderModInfo();
  renderModList();
  syncGizmoAttachment();
}
function applyModuleMoveDelta(delta) {
  const targets = modCollectSelectedRoots();
  const v0 = new THREE.Vector3(), target = new THREE.Vector3();
  for (const { obj } of targets) {
    if (!obj || !obj.parent) continue;
    obj.parent.updateWorldMatrix(true, false);
    obj.getWorldPosition(v0);
    target.copy(v0).add(delta);
    obj.parent.worldToLocal(target);
    obj.position.copy(target);
    obj.updateMatrixWorld(true);
  }
  modSyncExtraTransformsFromScene();
  if (S.modelRoot) S.modelRoot.updateMatrixWorld(true);
  if (S.mod.xrayRoot) S.mod.xrayRoot.updateMatrixWorld(true);
}
// 绕 modMoveRoot（选中包围盒中心）整体旋转：把世界旋转增量应用到每个选中根节点
function applyModuleRotateDelta(qDelta, pivotWorld) {
  const targets = modCollectSelectedRoots();
  const v0 = new THREE.Vector3(), v1 = new THREE.Vector3();
  const q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion(), qp = new THREE.Quaternion();
  for (const { obj } of targets) {
    if (!obj || !obj.parent) continue;
    obj.parent.updateWorldMatrix(true, false);
    obj.getWorldPosition(v0);
    obj.getWorldQuaternion(q0);
    v1.copy(v0).sub(pivotWorld).applyQuaternion(qDelta).add(pivotWorld);
    q1.copy(qDelta).multiply(q0);
    obj.parent.getWorldQuaternion(qp).invert();
    obj.parent.worldToLocal(v1);
    obj.position.copy(v1);
    obj.quaternion.copy(qp.multiply(q1));
    obj.updateMatrixWorld(true);
  }
  modSyncExtraTransformsFromScene();
  if (S.modelRoot) S.modelRoot.updateMatrixWorld(true);
  if (S.mod.xrayRoot) S.mod.xrayRoot.updateMatrixWorld(true);
}
function modPartCenterInRect(part, minX, maxX, minY, maxY, canvasRect) {
  if (!part || !part.meshes || !part.meshes.length) return false;
  camera.updateMatrixWorld();
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  const v = new THREE.Vector3();
  for (const m of part.meshes) {
    if (!m || !m.geometry) continue;
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    const gb = m.geometry.boundingBox;
    if (!gb || gb.isEmpty()) continue;
    m.updateWorldMatrix(true, false);
    gb.getCenter(v).applyMatrix4(m.matrixWorld);
    const vz = v.clone().applyMatrix4(camera.matrixWorldInverse).z;
    if (vz > -camera.near) continue;
    v.project(camera);
    const px = canvasRect.left + (v.x * 0.5 + 0.5) * canvasRect.width;
    const py = canvasRect.top + (-v.y * 0.5 + 0.5) * canvasRect.height;
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
    if (px >= minX && px <= maxX && py >= minY && py <= maxY) return true;
  }
  return false;
}
function updateModSelectBoxVisual() {
  const el = $('modSelectBox'), d = S.mod.boxDrag;
  if (!el) return;
  if (!d) { el.classList.add('hidden'); return; }
  const dx = Math.abs(d.x1 - d.x0), dy = Math.abs(d.y1 - d.y0);
  el.style.left = (Math.min(d.x0, d.x1) - d.rect.left) + 'px';
  el.style.top = (Math.min(d.y0, d.y1) - d.rect.top) + 'px';
  el.style.width = dx + 'px'; el.style.height = dy + 'px';
  el.classList.remove('hidden');
}
function hideModSelectBox() {
  const el = $('modSelectBox'); if (el) el.classList.add('hidden');
  if (S.mod) S.mod.boxDrag = null;
}
function finishModBoxSelect() {
  const d = S.mod.boxDrag;
  if (!d) { controls.enabled = true; return; }
  S.mod.boxDrag = null;
  hideModSelectBox();
  controls.enabled = true;
  const minX = Math.min(d.x0, d.x1), maxX = Math.max(d.x0, d.x1);
  const minY = Math.min(d.y0, d.y1), maxY = Math.max(d.y0, d.y1);
  if (Math.hypot(d.x1 - d.x0, d.y1 - d.y0) < 5) {
    const p = modRaycastPart({ clientX: d.x1, clientY: d.y1 });
    if (p) {
      const cur = getModSelectedIds();
      if (cur.includes(p.id)) setModSelection(cur.filter(id => id !== p.id));
      else setModSelection([p.id], { add: true });
    }
    return;
  }
  const hitIds = [];
  for (const p of (S.mod.parts || [])) {
    if (!modIsPartVisible(p)) continue;
    if (modPartCenterInRect(p, minX, maxX, minY, maxY, d.rect)) hitIds.push(p.id);
  }
  if (hitIds.length) {
    const expanded = modExpandGroupIds(hitIds);
    setModSelection(expanded, { add: true });
  }
  else showToast('这一框没有覆盖到可见组件，请拖大一点再试');
}
function focusModPart(part) {
  if (!part) return;
  const box = modPartBox(part);
  if (!box || box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.length() * 0.5, 0.3);
  const dir = camera.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(1, 0.6, 1);
  dir.normalize();
  const dist = Math.max(radius * 3.4, 1.6);
  controls.target.copy(center);
  camera.position.copy(center).addScaledVector(dir, dist);
  controls.update();
}
function modRaycastPart(e) {
  if (!S.modelRoot || !S.mod.entered) return null;
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const meshes = [];
  for (const p of (S.mod.parts || [])) if (modIsPartVisible(p)) for (const m of p.meshes) meshes.push(m);
  if (!meshes.length) return null;
  const hits = raycaster.intersectObjects(meshes, false);
  if (!hits.length) return null;
  return S.mod.meshPart.get(hits[0].object) || null;
}
function handleModuleClick(e) {
  const p = modRaycastPart(e);
  if (p) selectModPart(p.id, false);
  else setModSelection([]);
}
function handleModuleDblClick(e) {
  const p = modRaycastPart(e) || findModPart(S.mod.selectedId);
  if (p) { selectModPart(p.id, false); focusModPart(p); }
}
function buildModules(page, s, e) {
  if (!S.modelRoot) {
    page.innerHTML = `<div class="editor-empty">主模型还在加载，加载完成后会自动进入模块化组件视图。</div>`;
    return;
  }
  if (S.mod.error) {
    page.innerHTML = `<div class="editor-empty">${esc(S.mod.error)}</div>`;
    return;
  }
  const parts = S.mod.parts || [];
  const counts = {};
  for (const p of parts) counts[p.cat] = (counts[p.cat] || 0) + 1;
  const appCount = (S.mod.appParts || []).length, xrCount = (S.mod.xrayParts || []).length;
  const extraParts = S.mod.extraParts || [];
  const extraEra = extraParts.filter(p => p.source === 'era').length;
  const extraMount = extraParts.filter(p => p.source === 'mount').length;
  const extraTxt = extraParts.length ? ` + ${extraParts.length} 个绑定外挂件（${[extraEra ? `ERA 贴片 ${extraEra}` : '', extraMount ? `挂载武器 ${extraMount}` : ''].filter(Boolean).join(' / ')}）` : '';
  const chips = MOD_CAT_ORDER.filter(c => counts[c]).map(c => {
    const on = !S.mod.hiddenCats[c];
    const col = c === 'inner' ? MOD_INNER_COLORS.other : (MOD_CATS[c] ? MOD_CATS[c].color : 0x7c8ea3);
    return `<button class="mod-chip ${on ? 'on' : 'off'}" data-cat="${c}" title="点击显示 / 隐藏整类"><span class="dot" style="background:${modHex(col)}"></span>${esc(MOD_CATS[c].label)} <b>${counts[c]}</b></button>`;
  }).join('');
  let xrayExtra = '';
  if (S.mod.xrayLoading) xrayExtra = `<div class="mod-xray-msg">正在导出游戏 X 光内部模型（首次约 2–5 秒，之后读缓存）…</div>`;
  else if (S.mod.xrayError) xrayExtra = `<div class="mod-xray-msg">X 光模型加载失败：${esc(S.mod.xrayError)}（可取消勾选后重试）</div>`;
  else if (S.mod.xrayRoot) xrayExtra = `<div class="mod-xray-msg" style="color:#7fe0d0">已加载内部模块 ${xrCount} 个（${esc(S.mod.xrayModel || '_xray')}）：发动机 / 弹药架 / 乘员 / 复合装甲等按类别分色。</div>`;
  page.innerHTML = `
    <div class="mod-view-tip"><b>模块化视图</b>：按游戏节点名把坦克拆成独立组件。${appCount} 个外观组件${extraTxt}${xrCount ? ` + ${xrCount} 个内部模块` : ''}。<br>点击 3D 部件或列表选中；<b>按住 A + 左键拖拽框选多个组件</b>（可再次框选加选）；工具栏切「移动 / 旋转」后拖 XYZ 三轴手柄整体移动或旋转；双击聚焦；勾选列表左侧方框可单独隐藏某件。贴上的 ERA 与挂载武器已随模型一起上色并列入「爆炸反应装甲 / 火炮与武器」分类。</div>
    <div class="mod-toolbar">
      <label class="switch"><input type="checkbox" id="modColored" ${S.mod.colored ? 'checked' : ''}/> 分色显示</label>
      <label class="switch"><input type="checkbox" id="modXray" ${S.mod.xrayOn ? 'checked' : ''} ${S.mod.xrayLoading ? 'disabled' : ''}/> X 光内部模块</label>
      <span class="mod-gizmo-modes"><span class="mod-gizmo-lab">手柄</span><button class="btn small ${S.mod.gizmoMode === 'rotate' ? 'ghost' : 'active-mode'}" id="modGizmoTranslate">移动</button><button class="btn small ${S.mod.gizmoMode === 'rotate' ? 'active-mode' : 'ghost'}" id="modGizmoRotate">旋转</button></span>
      <button class="btn ghost small" id="modResetView">重置视角</button>
      <button class="btn ghost small" id="modShowAll">全部显示</button>
    </div>
    <div class="mod-opacity"><span>外壳透明度</span><input type="range" id="modOpacity" min="0.2" max="1" step="0.05" value="${S.mod.opacity}"/><b id="modOpacityVal">${Math.round(S.mod.opacity * 100)}%</b></div>
    ${xrayExtra}
    <div class="mod-chips">${chips}</div>
    <input id="modSearch" class="mod-search" type="text" placeholder="搜索组件：炮管 / 发动机 / 反应装甲 / 履带…" value="${esc(S.mod.search || '')}" autocomplete="off"/>
    <div id="modInfo" class="mod-info"></div>
    <div id="modList" class="mod-list"></div>
    <div class="mod-foot">规则参考 WTModTool 的分层与部件命名：车体 / 炮塔 / 附加装甲 / 爆反 / 行走装置 / 武器 / 内部模块；装甲厚度、材质与 HP 取自游戏 DamageParts。</div>`;
  renderModList();
  renderModInfo();
  modUpdateSelectionHelper();
  const colored = $('modColored'); if (colored) colored.addEventListener('change', () => { S.mod.colored = colored.checked; applyModMaterials(); });
  const xr = $('modXray');
  if (xr) xr.addEventListener('change', () => {
    if (xr.checked) {
      S.mod.xrayOn = true;
      if (!S.mod.xrayRoot) { ensureXrayModel(); return; }
      if (S.mod.opacity > 0.9) S.mod.opacity = 0.42;
      applyModMaterials(); applyModVisibility(); renderTab();
    } else {
      S.mod.xrayOn = false;
      applyModVisibility(); applyModMaterials(); renderTab();
    }
  });
  const rv = $('modResetView'); if (rv) rv.addEventListener('click', () => frameModuleView());
  const gmT = $('modGizmoTranslate'); if (gmT) gmT.addEventListener('click', () => { S.mod.gizmoMode = 'translate'; S.mod.rotateLastQ = null; renderTab(); });
  const gmR = $('modGizmoRotate'); if (gmR) gmR.addEventListener('click', () => { S.mod.gizmoMode = 'rotate'; S.mod.rotateLastQ = null; renderTab(); });
  const sa = $('modShowAll'); if (sa) sa.addEventListener('click', () => {
    for (const p of (S.mod.parts || [])) p.visible = true;
    S.mod.hiddenCats = {};
    applyModVisibility(); renderTab();
  });
  const op = $('modOpacity');
  if (op) op.addEventListener('input', () => {
    S.mod.opacity = parseFloat(op.value);
    const lab = $('modOpacityVal'); if (lab) lab.textContent = Math.round(S.mod.opacity * 100) + '%';
    applyModMaterials();
  });
  const search = $('modSearch');
  if (search) search.addEventListener('input', () => { S.mod.search = search.value; renderModList(); });
  const chipsEl = page.querySelector('.mod-chips');
  if (chipsEl) chipsEl.addEventListener('click', (ev) => {
    const chip = ev.target.closest('.mod-chip'); if (!chip) return;
    const c = chip.dataset.cat;
    S.mod.hiddenCats[c] = !S.mod.hiddenCats[c];
    applyModVisibility();
    chip.classList.toggle('on', !S.mod.hiddenCats[c]);
    chip.classList.toggle('off', !!S.mod.hiddenCats[c]);
  });
  const list = $('modList');
  if (list) list.addEventListener('click', (ev) => {
    const cb = ev.target.closest('input[data-vis]');
    if (cb) {
      const part = findModPart(cb.dataset.id);
      if (part) {
        part.visible = cb.checked;
        applyModVisibility();
        const row = cb.closest('.mod-item'); if (row) row.classList.toggle('part-off', !part.visible);
      }
      return;
    }
    const row = ev.target.closest('.mod-item');
    if (row) selectModPart(row.dataset.id, true, { add: ev.shiftKey || ev.ctrlKey || ev.metaKey });
  });
  renderModSelectionBar();
}

/* ---------- 视口点击分发 ---------- */
canvas.addEventListener('pointerdown', (e) => { S._down = { x: e.clientX, y: e.clientY, b: e.button }; });
canvas.addEventListener('pointerup', (e) => {
  const d = S._down; S._down = null;
  if (!d || d.b !== 0 || e.button !== 0) return;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) return;
  if (S.eraPlaceMode) handlePlaceClick(e);
  else if (S.activeTab === 'modules' && S.mod.entered) handleModuleClick(e);
});
canvas.addEventListener('dblclick', (e) => {
  if (S.activeTab === 'modules' && S.mod.entered) handleModuleDblClick(e);
});
canvas.addEventListener('pointermove', (e) => {
  if (!S.eraPlaceMode) return;
  if (e.buttons) hideGhost(); else updateGhost(e);
});
canvas.addEventListener('pointerleave', () => hideGhost());
// ERA 贴好之后：右键砖块进入三轴自由旋转（再次右键或 Esc 退出）
canvas.addEventListener('contextmenu', (ev) => {
  if (S.activeTab !== 'era' || (S.mod && S.mod.entered)) return;
  if (!S.placements.some(p => !p.consumed)) return;
  setRayFromEvent(ev);
  const hits = raycastPlacements().filter(h => {
    const o = findPlacementOwner(h.object);
    return o && o.visible;
  });
  if (!hits.length) {
    if (!S.eraPlaceMode && S.eraRotateId) { ev.preventDefault(); S.eraRotateId = null; renderTab(); }
    return;
  }
  ev.preventDefault();
  const owner = findPlacementOwner(hits[0].object);
  const pid = owner && owner.userData.placementId;
  const p = S.placements.find(x => x.id === pid && !x.consumed);
  if (!p) return;
  if (S.eraPlaceMode) { S.eraPlaceMode = false; hideGhost(); }
  S.eraRotateId = S.eraRotateId === p.id ? null : p.id;
  renderTab();
});
/* ---------- 组件页：按住 A + 左键拖拽框选多个组件 ---------- */
function isTypingEl(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}
window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target !== canvas) return;
  if (!(S.activeTab === 'modules' && S.mod.entered && S.mod.aHeld)) return;
  e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
  const rect = canvas.getBoundingClientRect();
  S.mod.boxDrag = { x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, rect, pointerId: e.pointerId };
  controls.enabled = false;
  updateModSelectBoxVisual();
  try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
}, true);
window.addEventListener('pointermove', (e) => {
  const d = S.mod.boxDrag; if (!d) return;
  e.preventDefault(); e.stopPropagation();
  d.x1 = e.clientX; d.y1 = e.clientY;
  updateModSelectBoxVisual();
}, true);
window.addEventListener('pointerup', (e) => {
  if (!S.mod.boxDrag) return;
  e.preventDefault(); e.stopPropagation();
  try { if (canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId); } catch (_) {}
  finishModBoxSelect();
}, true);
window.addEventListener('pointercancel', () => {
  if (!S.mod.boxDrag) return;
  hideModSelectBox(); controls.enabled = true;
}, true);
window.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyA' || e.ctrlKey || e.metaKey || e.altKey || isTypingEl(e.target)) return;
  if (S.activeTab === 'modules' && S.mod.entered) {
    if (!S.mod.aHeld) {
      S.mod.aHeld = true;
      document.body.classList.add('mod-a-held');
      updateAimHint();
    }
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code !== 'KeyA') return;
  if (S.mod.aHeld) {
    S.mod.aHeld = false;
    document.body.classList.remove('mod-a-held');
    updateAimHint();
  }
  if (S.mod.boxDrag) {
    hideModSelectBox();
    controls.enabled = true;
  }
});
window.addEventListener('blur', () => {
  if (S.mod && S.mod.aHeld) {
    S.mod.aHeld = false;
    document.body.classList.remove('mod-a-held');
    updateAimHint();
  }
  if (S.mod && S.mod.boxDrag) { hideModSelectBox(); controls.enabled = true; }
});
const modSelBarEl = $('modSelectionBar');
if (modSelBarEl) modSelBarEl.addEventListener('click', (ev) => {
  const rm = ev.target.closest('[data-remove-sel]');
  if (rm) {
    const rid = rm.dataset.removeSel;
    setModSelection(getModSelectedIds().filter(id => id !== rid));
    return;
  }
  if (ev.target.closest('[data-clear-sel]')) setModSelection([]);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  const modalOpen = !$('modal')?.classList.contains('hidden') || !$('setupGate')?.classList.contains('hidden');
  if (modalOpen) return;
  if (S.activeTab === 'era' && S.eraRotateId) { ev.preventDefault(); S.eraRotateId = null; renderTab(); }
  else if (S.activeTab === 'mount' && S.mountGizmoMode === 'rotate' && S.selectedMountId) { S.mountGizmoMode = 'translate'; renderTab(); }
});
// 供体武器组件可直接拖到视口里的主坦克表面安装
canvas.addEventListener('dragover', (ev) => {
  if (S.activeTab === 'mount' && S.donor.root) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; }
});
canvas.addEventListener('drop', (ev) => {
  if (S.activeTab !== 'mount' || !S.donor.root || !S.modelRoot) return;
  const pid = ev.dataTransfer.getData('application/x-wt-part') || ev.dataTransfer.getData('text/plain');
  const part = S.donor.parts.find(x => x.id === pid);
  if (!part) return;
  ev.preventDefault();
  setRayFromEvent(ev);
  const hits = raycastModel();
  const anchor = hits.length ? hits[0].point.clone() : null;
  addMountedWeapon(part, anchor);
  if (anchor) showToast(`「${part.label}」已拖放到主坦克表面，可继续用三轴手柄调整`);
});

/* ---------- 切换载具/重置时清理交互状态 ---------- */
function resetVehicleInteractions() {
  stopSimDrive(true);
  if (S.mod && S.mod.entered) exitModuleView();
  resetModuleState();
  S.eraPlaceMode = false;
  S.eraRotateId = null;
  S.mountGizmoMode = 'translate';
  S.placements = []; S.nextPlacementId = 1;
  S.eraCatalog = null; S.eraCatalogLoading = null; S.eraCatalogToken = (S.eraCatalogToken || 0) + 1;
  clearMountedWeapons();
  removeDonor(true);
  disposeLabelSprite(S.mainLabel); S.mainLabel = null;
  S.mainBox = null;
  clearEraGroup(); hideGhost(); hideToast();
  updateAimHint();
  syncGizmoAttachment();
}

/* ================= 顶栏与启动 ================= */
$('autoRotate').addEventListener('change', (e) => { controls.autoRotate = e.target.checked; });
$('wireframe').addEventListener('change', (e) => applyWireframe(e.target.checked));
$('reloadBtn').addEventListener('click', () => { if (S.activeUnit) exportAndShow(S.activeUnit, { force: true, label: S.previewUnit ? undefined : undefined }); });
/* ================= 首次启动引导 / 游戏目录设置 ================= */
function renderVersionInfo(v) {
  const el = $('gameVersion'); if (!el) return;
  if (!v || !v.summary) { el.textContent = ''; el.title = ''; return; }
  el.textContent = v.summary;
  const lines = [
    '客户端版本：' + (v.clientVersion || '未读到'),
    '资源包头版本：' + (v.archiveVersion || '未知'),
    '基础资源包版本：' + (v.baseAcesVersion || '未找到'),
    '模组字段适配：' + (v.modSchemaLabel || '未识别'),
    'mod_loader 白名单：' + ((v.allowedFields || []).join(', ') || '未知'),
  ];
  (v.notes || []).forEach(n => lines.push('· ' + n));
  el.title = lines.join('\n');
}

function showSetupGate(s) {
  $('setupGate').classList.remove('hidden');
  $('gamePath').textContent = '游戏目录：未设置'; $('gamePath').title = '';
  renderVersionInfo(null);
  $('setupErr').textContent = '';
  const sug = $('setupSuggest');
  if (s && s.suggestedDir) {
    sug.classList.remove('hidden');
    sug.innerHTML = `<div><div>在这台电脑上发现了可能的离线版目录：</div><div class="sg-path">${esc(s.suggestedDir)}</div></div><button id="setupUseSuggest" class="btn ghost small">使用这个目录</button>`;
    $('setupUseSuggest').onclick = () => { $('setupPath').value = s.suggestedDir; $('setupErr').textContent = ''; $('setupPath').focus(); };
  } else {
    sug.classList.add('hidden'); sug.innerHTML = '';
  }
  if (s && s.savedInvalid) {
    $('setupErr').textContent = `上次设置的目录已失效：\n${s.savedInvalid}\n请重新选择离线版根目录。`;
  }
  setTimeout(() => { try { $('setupPath').focus(); } catch (_) {} }, 60);
}

async function browseForGameDir(btn, input, errEl) {
  const old = btn.textContent;
  btn.disabled = true; btn.textContent = '请选择…'; errEl.textContent = '';
  try {
    const r = await apiPost('/api/pick_dir', {});
    if (r.ok && r.dir) { input.value = r.dir; input.focus(); }
    else if (!r.cancelled) errEl.textContent = r.error || '没有选择到文件夹，请直接在输入框粘贴路径。';
  } catch (e) {
    errEl.textContent = '打开文件夹选择框失败，请直接在输入框粘贴路径。';
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
}

$('setupBrowse').addEventListener('click', () => browseForGameDir($('setupBrowse'), $('setupPath'), $('setupErr')));
let setupBusy = false;
async function submitSetup() {
  if (setupBusy) return;
  const dir = $('setupPath').value.trim();
  const errEl = $('setupErr');
  if (!dir) { errEl.textContent = '还没有填写游戏目录：请点「浏览文件夹…」选择，或把路径粘贴到输入框里。'; $('setupPath').focus(); return; }
  setupBusy = true; const btn = $('setupOk'); btn.disabled = true; btn.textContent = '正在检查目录…'; errEl.textContent = '';
  try {
    const res = await apiPost('/api/set_game', { dir });
    if (!res.ok) { errEl.textContent = res.error || '设置失败，请检查目录。'; return; }
    $('setupGate').classList.add('hidden');
    $('setupPath').value = '';
    await boot();
    if (res.note) $('gamePath').title = res.note + '\n' + (res.gameDir || '');
  } catch (e) {
    errEl.textContent = '连接本地服务失败：' + (e && e.message ? e.message : e);
  } finally {
    setupBusy = false; btn.disabled = false; btn.textContent = '确认并开始使用';
  }
}
$('setupOk').addEventListener('click', submitSetup);
$('setupPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitSetup(); });

let modalBusy = false;
$('changeGame').addEventListener('click', () => {
  $('modal').classList.remove('hidden'); $('modalPath').value = ''; $('modalErr').textContent = '';
  $('modalPath').placeholder = $('gamePath').title || '例如 E:\\WarThunderOffline';
  setTimeout(() => { try { $('modalPath').focus(); } catch (_) {} }, 40);
});
$('modalCancel').addEventListener('click', () => $('modal').classList.add('hidden'));
$('modalBrowse').addEventListener('click', () => browseForGameDir($('modalBrowse'), $('modalPath'), $('modalErr')));
async function submitChangeGame() {
  if (modalBusy) return;
  const dir = $('modalPath').value.trim();
  if (!dir) { $('modalErr').textContent = '请填写或选择游戏目录。'; return; }
  modalBusy = true; const btn = $('modalOk'); btn.disabled = true; btn.textContent = '检查中…'; $('modalErr').textContent = '';
  try {
    const res = await apiPost('/api/set_game', { dir });
    if (!res.ok) { $('modalErr').textContent = res.error || '设置失败'; return; }
    // 换了游戏目录：整页重载，避免残留上一套目录的载具与预览状态
    location.reload();
  } catch (e) {
    $('modalErr').textContent = '设置失败：' + (e && e.message ? e.message : e);
  } finally {
    modalBusy = false; btn.disabled = false; btn.textContent = '确定';
  }
}
$('modalOk').addEventListener('click', submitChangeGame);
$('modalPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitChangeGame(); });
$('modalPath').addEventListener('keydown', (e) => { if (e.key === 'Escape') $('modal').classList.add('hidden'); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('modModal').classList.contains('hidden')) $('modModal').classList.add('hidden');
  else if (!$('modal').classList.contains('hidden')) $('modal').classList.add('hidden');
});

/* ================= 其他人的 MOD：输入路径 → 校验 → 加入「其他载具」 ================= */
let modBusy = false;
function openModModal() {
  $('modModal').classList.remove('hidden');
  $('modErr').textContent = '';
  $('modModalInfo').textContent = '';
  $('modPath').value = '';
  setTimeout(() => { try { $('modPath').focus(); } catch (_) {} }, 40);
}
function applyLoadedMod(res) {
  const modId = res.mod && res.mod.id;
  if (!modId) return;
  // 同一 id 的 MOD 被重新读取：先移除旧条目再换新
  const dropIds = new Set((S.modLib.vehicles || []).filter(v => v.modId === modId).map(v => v.id));
  if (dropIds.size) {
    S.vehicles = S.vehicles.filter(v => !dropIds.has(v.id));
    for (const id of dropIds) delete S.byId[id];
    S.modLib.vehicles = S.modLib.vehicles.filter(v => !dropIds.has(v.id));
  }
  for (const v of (res.vehicles || [])) {
    if (S.byId[v.id]) S.vehicles = S.vehicles.filter(x => x.id !== v.id);
    S.vehicles.push(v); S.byId[v.id] = v;
    if (!S.modLib.vehicles.some(x => x.id === v.id)) S.modLib.vehicles.push(v);
  }
  S.modLib.summaries = res.mods || [];
  if (S.activeUnit && dropIds.has(S.activeUnit) && !S.byId[S.activeUnit]) {
    S.activeUnit = null; S.schema = null; S.edits = null;
    $('editorBody').classList.add('hidden'); $('editorEmpty').classList.remove('hidden');
    $('vName').textContent = '从左侧选择一台载具'; $('vMeta').textContent = '';
  }
}
async function browseModPath(kind, btn) {
  const old = btn.textContent; btn.disabled = true; $('modErr').textContent = '';
  try {
    const res = await apiPost(kind === 'file' ? '/api/pick_mod_file' : '/api/pick_mod_dir', {});
    if (res.ok) {
      const p = kind === 'file' ? res.file : res.dir;
      if (p) $('modPath').value = p;
    } else if (!res.cancelled) {
      $('modErr').textContent = res.error || '没有选到路径，可以直接把路径粘贴到输入框。';
    }
  } catch (e) {
    $('modErr').textContent = '打开选择框失败，请直接把 MOD 路径粘贴到输入框。';
  } finally { btn.disabled = false; btn.textContent = old; }
}
async function submitModLoad() {
  if (modBusy) return;
  const path = $('modPath').value.trim();
  if (!path) { $('modErr').textContent = '请填写 MOD 路径：可以点「浏览 ZIP…」或「浏览文件夹…」，也可以直接粘贴路径。'; $('modPath').focus(); return; }
  modBusy = true;
  const btn = $('modOk'), old = btn.textContent;
  btn.disabled = true; btn.textContent = '检查 MOD 中…'; $('modErr').textContent = ''; $('modModalInfo').textContent = '';
  try {
    const res = await apiPost('/api/mod/load', { path });
    if (!res.ok) { $('modErr').textContent = res.error || '不是有效的 MOD 文件，请检查路径。'; return; }
    applyLoadedMod(res);
    $('modModal').classList.add('hidden');
    S.kw = ''; $('search').value = '';
    S.nav = { country: MOD_COUNTRY, group: null };
    renderNav();
    const first = (res.vehicles || [])[0];
    if (!S.activeUnit && first && S.byId[first.id]) selectVehicle(S.byId[first.id]);
  } catch (e) {
    $('modErr').textContent = '读取 MOD 失败：' + (e && e.message ? e.message : e);
  } finally {
    modBusy = false; btn.disabled = false; btn.textContent = old;
  }
}
$('modCancel').addEventListener('click', () => $('modModal').classList.add('hidden'));
$('modOk').addEventListener('click', submitModLoad);
$('modBrowseFile').addEventListener('click', () => browseModPath('file', $('modBrowseFile')));
$('modBrowseDir').addEventListener('click', () => browseModPath('dir', $('modBrowseDir')));
$('modPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitModLoad(); });
$('modPath').addEventListener('input', () => { if ($('modErr').textContent) $('modErr').textContent = ''; });

async function pollLogs() {
  try {
    const s = await apiGet('/api/status');
    if (s.gameDir && $('setupGate').classList.contains('hidden')) {
      const txt = '游戏目录：' + s.gameDir;
      if ($('gamePath').textContent !== txt) { $('gamePath').textContent = txt; $('gamePath').title = s.gameDir; }
      if (s.versionInfo) renderVersionInfo(s.versionInfo);
    }
    if (s.logs && s.logs.length) $('logs').textContent = s.logs[s.logs.length - 1];
  } catch (_) {}
  setTimeout(pollLogs, 1500);
}

async function boot() {
  let s;
  try { s = await apiGet('/api/status'); }
  catch (e) { $('gamePath').textContent = '本地服务启动失败'; return; }
  if (!s.gameDir) { showSetupGate(s); return; }
  $('setupGate').classList.add('hidden');
  $('gamePath').textContent = '游戏目录：' + s.gameDir; $('gamePath').title = s.gameDir;
  renderVersionInfo(s.versionInfo);
  const r = await apiGet('/api/vehicles');
  if (!r.ok) {
    $('navPanel').innerHTML = `<div class="nav-title">载具目录读取失败：${esc(r.error || '')}<br/>可以点左下角「更换目录」重新选择离线版根目录。</div>`;
    $('gamePath').textContent = '游戏目录：读取失败';
    renderVersionInfo(null);
    return;
  }
  S.modLib.vehicles = r.modVehicles || [];
  S.modLib.summaries = r.mods || [];
  S.vehicles = (r.items || []).concat(S.modLib.vehicles);
  S.byId = {}; S.vehicles.forEach(v => S.byId[v.id] = v);
  S.nav = { country: null, group: null }; S.kw = ''; $('search').value = '';
  renderNav();
  const wanted = new URLSearchParams(location.search).get('unit');
  if (wanted && S.byId[wanted]) selectVehicle(S.byId[wanted], true);
}

pollLogs();
boot();