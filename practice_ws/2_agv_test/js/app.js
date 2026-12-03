import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Simulation, DEFAULT_SCENARIO, cloneScenario, validateScenario, T } from './sim.js';

const MODEL_URL = 'assets/industrial_-_3d_agv__trolley_-_omrom/scene.gltf';
const COL = { IDLE: '#64748b', TO_POD: '#22D3EE', LIFT: '#22D3EE', TO_STATION: '#3B82F6', QUEUE: '#3B82F6', AT_STATION: '#22C55E', TO_STORAGE: '#3B82F6', DROP: '#22D3EE', TO_CHARGER: '#A855F7', CHARGING: '#A855F7', HOLD: '#EF4444', LANEWAIT: '#3B82F6' };
const KO = { IDLE: '대기', TO_POD: '선반 이동', LIFT: '들어올림', TO_STATION: '스테이션 이동', QUEUE: '대기열', AT_STATION: '집품 중', TO_STORAGE: '선반 반납', DROP: '내려놓음', TO_CHARGER: '충전기 이동', CHARGING: '충전 중', HOLD: '정지', LANEWAIT: '대기열 진입 대기' };
const $ = (s) => document.querySelector(s);
const fmt = (v, d = 0) => Number(v).toFixed(d);
const hms = (s) => { s = Math.floor(s); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(x => String(x).padStart(2, '0')).join(':'); };

const PRESETS = {
  '평시 · AGV 120대 (대구 FC 참고형 축소판)': DEFAULT_SCENARIO,
  '피크 · 주문 ×3 · AGV 250대 · 스테이션 8개': { ...cloneScenario(DEFAULT_SCENARIO), name: '피크 ×3 · AGV 250대', layout: { preset: 'daegu_ref_small', grid_w: 48, stations: 8, chargers: 12 }, agv: { ...DEFAULT_SCENARIO.agv, count: 250 }, orders: { ...DEFAULT_SCENARIO.orders, surge_multiplier: 3, profile: 'peak' } },
  '소형 · AGV 30대 · 스테이션 3개': { ...cloneScenario(DEFAULT_SCENARIO), name: '소형 · AGV 30대', layout: { preset: 'mini', grid_w: 30, stations: 3, chargers: 4 }, agv: { ...DEFAULT_SCENARIO.agv, count: 30 }, orders: { ...DEFAULT_SCENARIO.orders, orders_per_hour: 700 } },
};

// ------------------------------------------------------------ 상태
let scenario = cloneScenario(DEFAULT_SCENARIO);
let sim = null, view = null;
let playing = false, speed = 10, acc = 0, camMode = 'iso', heatOn = false, selected = -1, zoneOn = false;
let agvProto = null;

// ------------------------------------------------------------ three 기본
const viewEl = $('#view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
viewEl.prepend(renderer.domElement);
const scene = new THREE.Scene(); scene.background = new THREE.Color('#0B0F15');
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 400);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.49;
scene.add(new THREE.HemisphereLight('#bcd2ff', '#1a2230', 1.1));
const sun = new THREE.DirectionalLight('#ffffff', 1.4); sun.position.set(-20, 40, 20); scene.add(sun);
const world = new THREE.Group(); scene.add(world);

function resize() { const w = viewEl.clientWidth, h = viewEl.clientHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); }
new ResizeObserver(resize).observe(viewEl); resize();

// ------------------------------------------------------------ AGV 모델(gltf) 준비
async function loadAgvModel() {
  // 더블클릭(file://)으로 열렸으면 standalone.js 에 담긴 모델 사본을 쓴다
  const embedded = window.GTP_STANDALONE && window.GTP_STANDALONE.gltf;
  const gltf = embedded ? await new GLTFLoader().parseAsync(embedded, '') : await new GLTFLoader().loadAsync(MODEL_URL);
  gltf.scene.updateMatrixWorld(true);
  const parts = [];
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    // 트롤리(카트/박스) 부품은 제외하고 AGV 본체만 사용
    let n = o, skip = false; while (n) { if (/^(Cube|Package)/i.test(n.name)) skip = true; n = n.parent; }
    if (skip) return;
    const g = o.geometry.clone(); g.applyMatrix4(o.matrixWorld);
    parts.push({ geo: g, mat: Array.isArray(o.material) ? o.material[0] : o.material });
  });
  const box = () => { const b = new THREE.Box3(); parts.forEach(p => { p.geo.computeBoundingBox(); b.union(p.geo.boundingBox); }); return b; };
  const apply = (m) => parts.forEach(p => p.geo.applyMatrix4(m));
  let b = box(), sz = b.getSize(new THREE.Vector3());
  // 가장 얇은 축을 높이(Y)로
  if (sz.z < sz.x && sz.z < sz.y) apply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
  else if (sz.x < sz.y && sz.x < sz.z) apply(new THREE.Matrix4().makeRotationZ(Math.PI / 2));
  b = box(); sz = b.getSize(new THREE.Vector3());
  if (sz.z > sz.x) apply(new THREE.Matrix4().makeRotationY(Math.PI / 2)); // 긴 변을 X(진행방향)로
  b = box(); sz = b.getSize(new THREE.Vector3()); const c = b.getCenter(new THREE.Vector3());
  const s = 0.92 / Math.max(sz.x, sz.z);
  apply(new THREE.Matrix4().makeTranslation(-c.x, -b.min.y, -c.z));
  apply(new THREE.Matrix4().makeScale(s, s, s));
  console.log('AGV 모델 부품', parts.length, '크기(m)', sz.x * s, sz.y * s, sz.z * s);
  return { parts, height: sz.y * s };
}

// ------------------------------------------------------------ 장면 구성
const dummy = new THREE.Object3D(); const tmpC = new THREE.Color();
const cellColor = { [T.AISLE]: '#161e2c', [T.STORAGE]: '#101722', [T.STATION]: '#1d4a30', [T.QUEUE]: '#17392b', [T.CHARGER]: '#3a2260', [T.BLOCKED]: '#0d1118' };

function disposeWorld() {
  world.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material && !o.userData.shared) { (Array.isArray(o.material) ? o.material : [o.material]).forEach(m => m.dispose()); } });
  world.clear();
}

function labelSprite(text, color = '#E6EDF6') {
  const c = document.createElement('canvas'); c.width = 128; c.height = 48; const g = c.getContext('2d');
  g.fillStyle = '#0b0f15cc'; g.fillRect(0, 0, 128, 48); g.strokeStyle = color; g.strokeRect(1, 1, 126, 46);
  g.fillStyle = color; g.font = 'bold 26px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 64, 26);
  const t = new THREE.CanvasTexture(c); const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false }));
  sp.scale.set(1.9, 0.7, 1); sp.renderOrder = 10; return sp;
}

function buildScene() {
  disposeWorld();
  const { W, H, cells } = sim; const v = view = { W, H };
  const wx = (x) => x - W / 2 + 0.5, wz = (y) => y - H / 2 + 0.5;
  v.wx = wx; v.wz = wz;
  // 바닥
  const fg = new THREE.PlaneGeometry(0.94, 0.94); fg.rotateX(-Math.PI / 2);
  v.floor = new THREE.InstancedMesh(fg, new THREE.MeshStandardMaterial({ roughness: 0.9 }), W * H);
  for (let i = 0; i < W * H; i++) { dummy.position.set(wx(i % W), 0, wz((i / W) | 0)); dummy.rotation.set(0, 0, 0); dummy.scale.set(1, 1, 1); dummy.updateMatrix(); v.floor.setMatrixAt(i, dummy.matrix); v.floor.setColorAt(i, tmpC.set(cellColor[cells[i]])); }
  world.add(v.floor);
  const base = new THREE.Mesh(new THREE.PlaneGeometry(W + 4, H + 4).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: '#0a0e14' })); base.position.y = -0.02; world.add(base);
  // 벽(막힌 칸)
  const blocked = []; for (let i = 0; i < W * H; i++) if (cells[i] === T.BLOCKED) blocked.push(i);
  if (blocked.length) {
    const wm = new THREE.InstancedMesh(new THREE.BoxGeometry(0.94, 0.5, 0.94), new THREE.MeshStandardMaterial({ color: '#1a2230' }), blocked.length);
    blocked.forEach((c, k) => { dummy.position.set(wx(c % W), 0.25, wz((c / W) | 0)); dummy.updateMatrix(); wm.setMatrixAt(k, dummy.matrix); }); world.add(wm);
  }
  // 선반(pod)
  const pg = new THREE.BoxGeometry(0.72, 0.95, 0.72); pg.translate(0, 0.38 + 0.475, 0);
  v.pods = new THREE.InstancedMesh(pg, new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0.2 }), sim.pods.length);
  v.podState = new Int8Array(sim.pods.length).fill(-1);
  sim.pods.forEach((p, i) => { dummy.position.set(wx(p.x), 0, wz(p.y)); dummy.updateMatrix(); v.pods.setMatrixAt(i, dummy.matrix); v.pods.setColorAt(i, tmpC.set('#3a4a63')); });
  world.add(v.pods);
  // 스테이션 + 작업자
  v.stationMeshes = [];
  sim.stations.forEach((s) => {
    const g = new THREE.Group(); g.position.set(wx(s.x), 0, wz(s.y));
    const bench = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.55, 0.9), new THREE.MeshStandardMaterial({ color: '#1f6b43', emissive: '#0a2a18' })); bench.position.y = 0.28; g.add(bench);
    const beacon = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.26, 0.26), new THREE.MeshBasicMaterial({ color: '#F59E0B' })); beacon.position.y = 1.55; beacon.visible = false; g.add(beacon);
    const worker = new THREE.Group(); worker.position.set(-0.85, 0, 0);
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.9, 12), new THREE.MeshStandardMaterial({ color: '#22C55E' })); body.position.y = 0.55;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 12, 12), new THREE.MeshStandardMaterial({ color: '#e8c9a0' })); head.position.y = 1.2;
    worker.add(body, head); g.add(worker);
    const lb = labelSprite('ST-' + (s.id + 1), '#22C55E'); lb.position.set(-0.4, 2.0, 0); g.add(lb);
    world.add(g); v.stationMeshes.push({ g, bench, beacon, body });
  });
  // 충전기
  sim.chargers.forEach((c) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.08, 0.9), new THREE.MeshStandardMaterial({ color: '#A855F7', emissive: '#6d28d9', emissiveIntensity: 0.8 }));
    m.position.set(wx(c.x), 0.05, wz(c.y)); world.add(m);
  });
  // 안전 구역 표시
  v.zoneMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 2.2, 1), new THREE.MeshBasicMaterial({ color: '#EF4444', transparent: true, opacity: 0.18, depthWrite: false })); v.zoneMesh.visible = false; world.add(v.zoneMesh);
  // AGV 인스턴스 (gltf 모델)
  const N = sim.agents.length;
  v.agvMeshes = agvProto.parts.map(p => { const m = new THREE.InstancedMesh(p.geo, p.mat, N); m.frustumCulled = false; m.userData.shared = true; world.add(m); return m; });
  v.led = new THREE.InstancedMesh(new THREE.TorusGeometry(0.3, 0.035, 6, 20).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial(), N); v.led.frustumCulled = false;
  for (let i = 0; i < N; i++) v.led.setColorAt(i, tmpC.set('#64748b')); world.add(v.led);
  v.hit = new THREE.InstancedMesh(new THREE.BoxGeometry(0.9, 0.5, 0.9), new THREE.MeshBasicMaterial({ visible: false }), N); v.hit.frustumCulled = false; world.add(v.hit);
  v.rot = new Float32Array(N); sim.agents.forEach((a, i) => { v.rot[i] = -a.heading; });
  v.ledState = new Array(N).fill('');
  v.selRing = new THREE.Mesh(new THREE.TorusGeometry(0.62, 0.04, 6, 32).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#F59E0B' })); v.selRing.visible = false; world.add(v.selRing);
  v.pathLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: '#F59E0B' })); v.pathLine.frustumCulled = false; world.add(v.pathLine);
  setCamera(camMode, true);
  v.lastSlow = 0;
}

function setCamera(mode, snap) {
  camMode = mode; document.querySelectorAll('#cams [data-c]').forEach(b => b.classList.toggle('on', b.dataset.c === mode));
  if (!view) return;
  const W = view.W, H = view.H, R = Math.max(W, H);
  if (mode === 'iso') { camera.position.set(0, R * 0.95, H * 0.85); controls.target.set(0, 0, 0); }
  else if (mode === 'top') { camera.position.set(0, R * 1.25, 0.01); controls.target.set(0, 0, 0); }
  else if (mode === 'follow' && selected < 0 && sim.agents.length) { selectAgv(0); }
  controls.update();
}

// ------------------------------------------------------------ 프레임 갱신
const POD_IDLE = new THREE.Color('#3a4a63'), POD_PEND = new THREE.Color('#F59E0B'), POD_CARRY = new THREE.Color('#5b8def');
function renderFrame(frac) {
  const v = view, W = v.W; const f = Math.min(1, Math.max(0, frac));
  const N = sim.agents.length; let ledDirty = false;
  const lerpAng = (a, b) => { let d = b - a; d = Math.atan2(Math.sin(d), Math.cos(d)); return a + d * 0.25; };
  for (let i = 0; i < N; i++) {
    const a = sim.agents[i];
    const px = (a.prev % W), py = ((a.prev / W) | 0), cx = a.cell % W, cy = (a.cell / W) | 0;
    const x = v.wx(px + (cx - px) * f), z = v.wz(py + (cy - py) * f);
    v.rot[i] = lerpAng(v.rot[i], -a.heading);
    const lift = a.carry ? 0.1 : 0;
    dummy.position.set(x, 0.02, z); dummy.rotation.set(0, v.rot[i], 0); dummy.scale.set(1, 1, 1); dummy.updateMatrix();
    for (const m of v.agvMeshes) m.setMatrixAt(i, dummy.matrix);
    dummy.position.y = 0.3 + lift; dummy.updateMatrix(); v.led.setMatrixAt(i, dummy.matrix);
    dummy.position.y = 0.2; dummy.updateMatrix(); v.hit.setMatrixAt(i, dummy.matrix);
    const s = a.state; if (v.ledState[i] !== s) { v.ledState[i] = s; v.led.setColorAt(i, tmpC.set(COL[s] || '#64748b')); ledDirty = true; }
    if (a.carry) { const pm = a.carry; dummy.position.set(x, 0.1, z); dummy.rotation.set(0, 0, 0); dummy.updateMatrix(); v.pods.setMatrixAt(pm.id, dummy.matrix); }
  }
  for (const m of v.agvMeshes) m.instanceMatrix.needsUpdate = true;
  v.led.instanceMatrix.needsUpdate = true; v.hit.instanceMatrix.needsUpdate = true; if (ledDirty) v.led.instanceColor.needsUpdate = true;
  // 선반: 내려놓은 것은 원위치, 색은 상태에 따라
  let podDirty = false, colDirty = false;
  for (const p of sim.pods) {
    if (p.carriedBy) { podDirty = true; if (!p._c) { p._c = true; v.pods.setColorAt(p.id, POD_CARRY); colDirty = true; } continue; }
    if (p._c) { p._c = false; dummy.position.set(v.wx(p.x), 0, v.wz(p.y)); dummy.rotation.set(0, 0, 0); dummy.updateMatrix(); v.pods.setMatrixAt(p.id, dummy.matrix); podDirty = true; v.podState[p.id] = -1; }
    const st = p.pending.length ? 1 : 0;
    if (v.podState[p.id] !== st) { v.podState[p.id] = st; v.pods.setColorAt(p.id, st ? POD_PEND : POD_IDLE); colDirty = true; }
  }
  if (podDirty) v.pods.instanceMatrix.needsUpdate = true;
  if (colDirty) v.pods.instanceColor.needsUpdate = true;
  // 스테이션
  const tt = performance.now() / 1000;
  sim.stations.forEach((s, i) => {
    const m = v.stationMeshes[i]; const busy = !!s.occupant && s.occupant.state === 'AT_STATION';
    m.beacon.visible = busy; if (busy) { m.beacon.scale.setScalar(0.8 + 0.3 * Math.sin(tt * 8)); const p = s.occupant.carry; if (p) m.beacon.position.set(0, 1.55, 0); }
    m.body.material.color.set(busy ? '#22C55E' : '#64748b');
    m.bench.material.emissive.set(busy ? '#15803d' : '#0a2a18');
  });
  // 선택 표시
  if (selected >= 0 && sim.agents[selected]) {
    const a = sim.agents[selected]; const px = (a.prev % W), py = ((a.prev / W) | 0), cx = a.cell % W, cy = (a.cell / W) | 0;
    const x = v.wx(px + (cx - px) * f), z = v.wz(py + (cy - py) * f);
    v.selRing.visible = true; v.selRing.position.set(x, 0.05, z);
    if (camMode === 'follow') { const d = new THREE.Vector3(x, 0, z).sub(controls.target); controls.target.add(d); camera.position.add(d); }
  } else v.selRing.visible = false;
}

function updatePath() {
  const v = view; if (selected < 0) { v.pathLine.visible = false; return; }
  const a = sim.agents[selected]; if (!a.path || a.path.length < 2) { v.pathLine.visible = false; return; }
  const pts = []; for (let i = a.pi; i < a.path.length; i++) { const c = a.path[i]; pts.push(new THREE.Vector3(v.wx(c % v.W), 0.08, v.wz((c / v.W) | 0))); }
  if (pts.length < 2) { v.pathLine.visible = false; return; }
  v.pathLine.geometry.setFromPoints(pts); v.pathLine.visible = true;
}

function updateZoneMesh() {
  const z = sim.zone; const m = view.zoneMesh; if (!z) { m.visible = false; return; }
  m.visible = true; const w = z.x1 - z.x0 + 1, h = z.y1 - z.y0 + 1; m.scale.set(w, 1, h); m.position.set(view.wx((z.x0 + z.x1) / 2), 1.1, view.wz((z.y0 + z.y1) / 2));
}

function updateHeat() {
  const v = view, max = Math.max(1, ...sim.heat);
  for (let i = 0; i < sim.W * sim.H; i++) {
    if (heatOn) { const t = Math.min(1, sim.heat[i] / max); tmpC.setHSL(0.66 - 0.66 * t, 0.9, 0.12 + 0.4 * t); v.floor.setColorAt(i, tmpC); }
    else v.floor.setColorAt(i, tmpC.set(cellColor[sim.cells[i]]));
  }
  v.floor.instanceColor.needsUpdate = true;
}

// ------------------------------------------------------------ 클릭 선택
const ray = new THREE.Raycaster(), mouse = new THREE.Vector2(); let downAt = null;
renderer.domElement.addEventListener('pointerdown', e => { downAt = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
  const r = renderer.domElement.getBoundingClientRect(); mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(mouse, camera); const hit = ray.intersectObject(view.hit)[0];
  if (hit && hit.instanceId != null) selectAgv(hit.instanceId); else selectAgv(-1);
});
function selectAgv(i) { selected = i; if (i < 0 && camMode === 'follow') setCamera('iso'); updatePath(); renderSel(); document.querySelectorAll('#agvT tr').forEach(r => r.classList.toggle('sel', +r.dataset.i === selected)); }

// ------------------------------------------------------------ 패널
function kpiCard(l, v, s, cls = '') { return `<div class="card ${cls}"><div class="l">${l}</div><div class="v num">${v}</div><div class="s">${s || '&nbsp;'}</div></div>`; }
function renderKpis() {
  const K = sim.kpi();
  const cls = (ok, warn) => ok ? 'good' : warn ? 'warn' : 'bad';
  $('#kpis').innerHTML = [
    kpiCard('시간당 처리 줄 수', fmt(K.linesPerHour), `주문 ${K.ordersDone}/${K.ordersCreated} 완료`),
    kpiCard('스테이션당 처리량', fmt(K.perStation), '줄/시간/스테이션', cls(K.perStation > 0.8 * 3600 / sim.sc.station.pick_sec_per_line, K.perStation > 0.5 * 3600 / sim.sc.station.pick_sec_per_line)),
    kpiCard('평균 선반 전달 시간', fmt(K.avgDelivery) + '초', '사례 기준 평균 약 120초', cls(K.avgDelivery <= 120, K.avgDelivery <= 180)),
    kpiCard('작업자 유휴율', fmt(K.workerIdle * 100, 1) + '%', '낮을수록 좋음', cls(K.workerIdle < 0.1, K.workerIdle < 0.25)),
    kpiCard('AGV 가동률', fmt(K.agvUtil * 100, 1) + '%', `충전 중 ${K.charging}대 · 충전 대기 ${K.waitingCharge}대`),
    kpiCard('혼잡 대기 시간', fmt(K.congestionSec) + '초', '예약 충돌로 멈춘 시간 합'),
    kpiCard('데드락', `${K.deadlocks}건`, `해소 ${K.deadlocksResolved}건`, cls(K.deadlocks === 0, K.deadlocks < 3)),
    kpiCard('주문 마감 준수율', K.ordersDone ? fmt(K.onTimeRate * 100, 1) + '%' : '—', `대기 줄 ${K.pendingLines}`, cls(K.onTimeRate > 0.95, K.onTimeRate > 0.85)),
  ].join('');
  // 스테이션 대기열
  $('#stq').innerHTML = sim.stations.map(s => {
    const lane = s.lane.length, w = 100 / 5; const tot = s.busySteps + s.idleSteps || 1;
    return `<div class="sq"><b>ST-${s.id + 1}</b><div class="bar"><div style="width:${(s.occupant ? w : 0)}%;background:var(--work)"></div><div style="width:${lane * w}%;background:var(--carry)"></div></div><span class="num" style="width:96px;text-align:right">대기 ${lane} · 가동 ${fmt(100 * s.busySteps / tot)}%</span></div>`;
  }).join('');
  const c = K.counts; $('#agvSum').innerHTML = Object.keys(c).sort().map(k => `<span><i style="background:${COL[k]}"></i>${KO[k]} <b class="num">${c[k]}</b></span>`).join('');
}
function agvRow(a) {
  const t = a.task, pn = t ? `POD-${t.pod.id + 1} → ST-${t.station.id + 1}` : '—';
  return `<tr class="rowc ${a.id === selected ? 'sel' : ''}" data-i="${a.id}"><td>${sim.agvName(a)}</td><td><span class="pill" style="background:${COL[a.state]}26;color:${COL[a.state]}">${KO[a.state]}</span></td><td class="num">${fmt(a.battery)}%</td><td>${pn}</td></tr>`;
}
function renderAgvTable() { $('#agvT').innerHTML = sim.agents.map(agvRow).join(''); }
$('#agvT').addEventListener('click', e => { const tr = e.target.closest('tr'); if (tr) selectAgv(+tr.dataset.i); });
function renderSel() {
  const el = $('#sel'); if (selected < 0) { el.className = 'hint'; el.textContent = '3D 화면에서 AGV를 클릭하거나 표에서 선택하세요.'; return; }
  const a = sim.agents[selected]; const t = a.task; const rem = a.path ? Math.max(0, a.path.length - 1 - a.pi) : 0; const [x, y] = sim.xy(a.cell);
  el.className = 'det';
  el.innerHTML = `<b>${sim.agvName(a)}</b> <span class="pill" style="background:${COL[a.state]}26;color:${COL[a.state]}">${KO[a.state]}</span><br>
  배터리 <b class="num">${fmt(a.battery, 1)}%</b> · 위치 <span class="num">(${x}, ${y})</span> · 누적 이동 <span class="num">${a.trav}칸</span><br>
  현재 작업: ${t ? `POD-${t.pod.id + 1} → ST-${t.station.id + 1} (${t.lines.length}줄)` : '없음'}<br>남은 경로 <b class="num">${rem}칸</b> ${a.goal !== null ? '· 목적지 ' + sim.xy(a.goal).join(',') : ''}`;
}
function renderLog() {
  $('#log').innerHTML = sim.events.slice(0, 60).map(e => `<div class="${e.kind}"><span class="t num">${hms(e.t)}</span>${e.text}</div>`).join('');
}

// ------------------------------------------------------------ 차트(canvas)
function setupCanvas(c) { const r = c.getBoundingClientRect(); const d = devicePixelRatio || 1; c.width = Math.max(10, r.width * d); c.height = Math.max(10, r.height * d); const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, r.width, r.height); return { g, w: r.width, h: r.height }; }
function drawHist(c, data, color) {
  const { g, w, h } = setupCanvas(c); if (!w || w < 20) return; g.fillStyle = '#8B98AB'; g.font = '10px sans-serif';
  if (!data.length) { g.fillText('데이터 없음', 10, 20); return; }
  const max = Math.max(...data), bins = 14, bw = Math.max(10, Math.ceil(max / bins / 10) * 10), n = Math.ceil((max + 1) / bw); const cnt = new Array(n).fill(0); data.forEach(d => cnt[Math.min(n - 1, Math.floor(d / bw))]++);
  const m = Math.max(...cnt); const pw = (w - 30) / n;
  cnt.forEach((k, i) => { const bh = (h - 28) * k / m; g.fillStyle = color; g.fillRect(24 + i * pw + 1, h - 16 - bh, pw - 2, bh); if (i % 2 === 0) { g.fillStyle = '#8B98AB'; g.fillText(i * bw + '', 24 + i * pw, h - 4); } });
  g.fillStyle = '#8B98AB'; g.fillText('초', w - 14, h - 4); g.fillText(String(m), 2, 12);
}
function drawLine(c, ser, key, color) {
  const { g, w, h } = setupCanvas(c); if (!w || w < 20) return; g.fillStyle = '#8B98AB'; g.font = '10px sans-serif';
  if (ser.length < 2) { g.fillText('30초마다 기록됩니다', 10, 20); return; }
  const vals = ser.map(s => s[key]); const max = Math.max(1, ...vals) * 1.1;
  g.strokeStyle = color; g.lineWidth = 2; g.beginPath(); ser.forEach((s, i) => { const x = 30 + (w - 40) * i / (ser.length - 1), y = h - 16 - (h - 30) * s[key] / max; i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  g.fillStyle = '#8B98AB'; g.fillText(fmt(max), 2, 12); g.fillText('0', 2, h - 16); g.fillText(hms(ser[0].t), 30, h - 3); g.fillText(hms(ser[ser.length - 1].t), w - 52, h - 3);
}
function drawBars(c, title, unit, a, b, fmtd = 0) {
  const { g, w, h } = setupCanvas(c); if (!w || w < 20) return; g.font = '12px sans-serif'; g.fillStyle = '#E6EDF6'; g.fillText(title, 8, 16);
  const max = Math.max(a, b, 1e-9) * 1.15; [['PTG', a, '#8B98AB'], ['GTP', b, '#F59E0B']].forEach(([n, v, col], i) => {
    const y = 34 + i * 54, bw = (w - 120) * v / max; g.fillStyle = '#8B98AB'; g.fillText(n, 8, y + 20); g.fillStyle = col; g.fillRect(44, y, Math.max(1, bw), 32); g.fillStyle = '#E6EDF6'; g.fillText(fmt(v, fmtd) + ' ' + unit, 50 + bw, y + 20);
  });
}

function renderReportCharts() { drawHist($('#cDeliv'), sim.k.deliveries, '#3B82F6'); drawLine($('#cThru'), sim.k.series, 'lph', '#22D3EE'); }
function renderCompare() {
  const K = sim.kpi();
  drawBars($('#cCmp1'), '줄당 작업자 이동 거리', 'm', K.ptg.walkPerLine, 0, 1);
  drawBars($('#cCmp2'), '작업자 처리량 (같은 인원 기준, 이론 최대)', '줄/시간', K.ptg.lph, K.gtp.cap, 0);
  drawBars($('#cCmp3'), '줄당 작업 단계 수', '단계', K.ptg.steps, K.gtp.steps, 0);
  $('#cmpTxt').innerHTML = `<ul><li>같은 주문(완료 ${K.ordersDone}건)을 작업자가 카트로 선반 사이를 걷는 PTG 방식으로 처리한다고 가정해 계산했습니다 (걷는 속도 1.2m/s 가정, 최근접 경로).</li>
  <li>작업 단계 감소율: <b>${fmt(K.stepReduction * 100)}%</b> (PTG 3단계 → GTP 1단계 가정; 참고 사례값 약 65%)</li>
  <li>PTG 줄당 이동 <b class="num">${fmt(K.ptg.walkPerLine, 1)}m</b>, 줄당 소요 <b class="num">${fmt(K.ptg.secPerLine, 1)}초</b> / GTP 줄당 소요 <b class="num">${fmt(K.gtp.secPerLine, 1)}초</b></li></ul>
  <div class="hint">GTP 처리량 막대는 스테이션 집품 속도 기준 이론 최대치이며, 실제 달성 처리량은 ${fmt(K.linesPerHour)}줄/시간입니다.</div>`;
}

// ------------------------------------------------------------ 규칙 기반 리포트 / 코파일럿
function makeReport() {
  const K = sim.kpi(); const cap = K.gtp.cap, n = sim.agents.length;
  const cand = [];
  const stUtil = 1 - K.workerIdle;
  if (K.pendingLines > K.linesPerHour * 0.1 && stUtil > 0.9) cand.push([3, '스테이션 집품 속도가 한계', `작업자 유휴율 ${fmt(K.workerIdle * 100, 1)}%, 처리량 ${fmt(K.linesPerHour)}줄/h (이론 최대 ${fmt(cap)}줄/h), 대기 줄 ${K.pendingLines}개`]);
  if (K.workerIdle > 0.2) cand.push([2.5, '스테이션에 선반이 제때 오지 않음', `작업자 유휴율 ${fmt(K.workerIdle * 100, 1)}%, 평균 전달 ${fmt(K.avgDelivery)}초, AGV 가동률 ${fmt(K.agvUtil * 100, 1)}%`]);
  if (K.agvUtil > 0.8) cand.push([2.8, 'AGV 수 부족', `AGV 가동률 ${fmt(K.agvUtil * 100, 1)}%, 대기 줄 ${K.pendingLines}개, AGV ${n}대`]);
  if (K.congestionSec / Math.max(1, n) > 20) cand.push([2, '통로 혼잡', `혼잡 대기 ${fmt(K.congestionSec)}초 (AGV당 ${fmt(K.congestionSec / n, 1)}초), 데드락 ${K.deadlocks}건`]);
  if (K.charging + K.waitingCharge > n * 0.1) cand.push([1.8, '충전 병목', `충전 중 ${K.charging}대 + 충전 대기 ${K.waitingCharge}대 / 충전기 ${sim.chargers.length}대`]);
  if (K.avgDelivery > 120) cand.push([1.6, '선반 전달 시간이 사례 기준(120초)을 초과', `평균 전달 ${fmt(K.avgDelivery)}초`]);
  if (K.ordersDone && K.onTimeRate < 0.95) cand.push([1.5, '주문 마감 준수율 하락', `준수율 ${fmt(K.onTimeRate * 100, 1)}%`]);
  cand.push([0.5, '스테이션 대기열 길이', `현재 대기열 합계 ${K.queueTotal}대`], [0.4, '선반 접근 경로', `혼잡 대기 ${fmt(K.congestionSec)}초`], [0.3, '배정 규칙', `현재 규칙 ${sim.sc.allocation_rule}`]);
  cand.sort((a, b) => b[0] - a[0]); const top = cand.slice(0, 3);
  const fixes = []; let nSt = sim.stations.length;
  if (K.pendingLines > K.linesPerHour * 0.1 && stUtil > 0.9) fixes.push(`스테이션을 ${nSt}개 → ${nSt + 2}개로 늘리면 이론 최대 처리량이 ${fmt(cap)}줄/h에서 ${fmt((nSt + 2) * 3600 / sim.sc.station.pick_sec_per_line)}줄/h로 증가합니다.`);
  if (K.workerIdle > 0.2) fixes.push(`AGV를 ${n}대 → ${Math.round(n * 1.3)}대로 늘리거나 배정 규칙을 batch_by_pod로 바꿔 선반 도착 간격을 줄입니다 (현재 유휴율 ${fmt(K.workerIdle * 100, 1)}%).`);
  if (K.charging + K.waitingCharge > n * 0.1) fixes.push(`충전기를 ${sim.chargers.length}대 → ${sim.chargers.length + 4}대로 늘립니다 (충전 중 ${K.charging}대, 대기 ${K.waitingCharge}대).`);
  if (K.congestionSec / Math.max(1, n) > 20) fixes.push(`인기 SKU 선반을 스테이션 가까이 재배치하거나 AGV 수를 줄여 혼잡 대기(${fmt(K.congestionSec)}초)를 낮춥니다.`);
  fixes.push(`pick_sec_per_line 단축(현재 ${sim.sc.station.pick_sec_per_line}초)이나 줄 묶음(batch_by_pod) 활용으로 스테이션 처리량 한계를 올립니다.`);
  fixes.push(`주문량 배수를 ×${fmt(sim.mult + 1, 1)}로 올려 현재 구성이 버티는 한계를 확인합니다.`);
  const sum = [`${hms(sim.simTime)} 동안 ${K.ordersDone}건/${fmt(K.linesPerHour)}줄/시간 처리 (스테이션당 ${fmt(K.perStation)}줄/h).`, `평균 선반 전달 ${fmt(K.avgDelivery)}초, 작업자 유휴율 ${fmt(K.workerIdle * 100, 1)}%, AGV 가동률 ${fmt(K.agvUtil * 100, 1)}%.`, `데드락 ${K.deadlocks}건(해소 ${K.deadlocksResolved}건), 혼잡 대기 ${fmt(K.congestionSec)}초, 마감 준수율 ${K.ordersDone ? fmt(K.onTimeRate * 100, 1) + '%' : '—'}.`];
  $('#report').innerHTML = `<h4>요약</h4><ol>${sum.map(s => `<li>${s}</li>`).join('')}</ol><h4>병목 Top 3</h4><ol>${top.map(t => `<li><b>${t[1]}</b> — ${t[2]}</li>`).join('')}</ol><h4>개선안 3개</h4><ol>${fixes.slice(0, 3).map(s => `<li>${s}</li>`).join('')}</ol><h4>다음 실험 제안</h4><ul><li>${fixes[3] || fixes[fixes.length - 1]}</li><li>같은 seed(${sim.sc.seed})로 AGV 수만 바꿔 처리량 곡선을 비교합니다.</li></ul><div class="hint">※ Claude API가 연결되지 않은 로컬 규칙 기반 리포트입니다. 모든 수치는 위 KPI에서 가져옵니다.</div>`;
}
function ask() {
  const q = $('#qIn').value.trim(); if (!q) return; const m = q.match(/ST[-\s]?(\d+)/i); const K = sim.kpi(); let a;
  if (m) {
    const id = +m[1] - 1, s = sim.stations[id];
    if (!s) a = `ST-${m[1]}는 없습니다. (1~${sim.stations.length})`;
    else {
      const tot = s.busySteps + s.idleSteps || 1; const parts = [`ST-${id + 1} 현재: ${s.occupant ? '집품 중(' + sim.agvName(s.occupant) + ')' : '선반 없음'}, 대기열 ${s.lane.length}대, 누적 가동률 ${fmt(100 * s.busySteps / tot, 1)}%.`];
      if (!s.occupant) {
        if (s.lane.length > 0) parts.push(`대기열에 ${s.lane.length}대가 있으나 아직 도착 전(${s.lane.map(x => KO[x.state]).join(', ')})이라 비어 있습니다.`);
        else if (K.pendingLines > 0) parts.push(`처리 대기 줄 ${K.pendingLines}개가 있는데 이 스테이션에 선반이 배정되지 않았습니다. 가용 AGV(대기 ${K.counts.IDLE || 0}대 중 배터리 30% 이상)·배정 규칙(${sim.sc.allocation_rule}) 때문일 수 있습니다.`);
        else parts.push(`처리할 주문 줄이 없어서 놀고 있습니다 (대기 줄 0개) — 주문량이 부족한 상태입니다.`);
      }
      a = parts.join(' ');
    }
  } else a = `현재 처리량 ${fmt(K.linesPerHour)}줄/h, 대기 줄 ${K.pendingLines}개, 작업자 유휴율 ${fmt(K.workerIdle * 100, 1)}%, AGV 가동률 ${fmt(K.agvUtil * 100, 1)}%입니다. "ST-4가 왜 놀고 있어?"처럼 스테이션을 지정해 물어보세요.`;
  $('#ans').innerHTML = `<div class="det"><b>Q.</b> ${q.replace(/</g, '&lt;')}<br><b>A.</b> ${a}<div class="hint">현재 상태 스냅샷 기준 · 규칙 기반 답변</div></div>` + $('#ans').innerHTML;
}

// ------------------------------------------------------------ 시나리오 폼
const FIELDS = [
  ['name', '이름', 'text'], ['seed', 'seed', 'number'],
  ['layout.grid_w', '격자 가로 (24~60)', 'number'], ['layout.stations', '스테이션 수 (1~8)', 'number'], ['layout.chargers', '충전기 수', 'number'],
  ['agv.count', 'AGV 대수 (1~400)', 'number'], ['agv.max_speed_mps', 'AGV 최대속도 m/s', 'number'], ['agv.lift_sec', '들어올리기 시간 초', 'number'], ['agv.battery_low_pct', '배터리 임계치 %', 'number'],
  ['orders.orders_per_hour', '시간당 주문 수', 'number'], ['orders.lines_per_order', '주문당 평균 줄 수', 'number'], ['orders.sku_count', 'SKU 수', 'number'], ['orders.pareto', 'SKU 인기도(파레토)', 'number'], ['orders.surge_multiplier', '주문량 배수', 'number'],
  ['orders.profile', '시간대 프로필', ['flat:평시', 'peak:피크 변동']],
  ['station.pick_sec_per_line', '집품 시간 초/줄', 'number'], ['allocation_rule', '배정 규칙', ['nearest:nearest', 'least_queue:least_queue', 'batch_by_pod:batch_by_pod']], ['duration_min', '실행 시간(분)', 'number'],
];
const getp = (o, p) => p.split('.').reduce((a, k) => a[k], o);
const setp = (o, p, v) => { const ks = p.split('.'); const l = ks.pop(); ks.reduce((a, k) => a[k], o)[l] = v; };
function renderForm() {
  const presetSel = `<div class="field"><label>레이아웃 프리셋</label><select id="presetSel">${Object.keys(PRESETS).map(k => `<option>${k}</option>`).join('')}</select></div>`;
  $('#form').innerHTML = presetSel + FIELDS.map(([p, l, t]) => `<div class="field"><label>${l}</label>${Array.isArray(t) ? `<select data-p="${p}">${t.map(o => { const [v, n] = o.split(':'); return `<option value="${v}" ${getp(scenario, p) === v ? 'selected' : ''}>${n}</option>`; }).join('')}</select>` : `<input data-p="${p}" type="${t}" step="any" value="${String(getp(scenario, p)).replace(/"/g, '&quot;')}">`}</div>`).join('');
  $('#presetSel').onchange = (e) => { scenario = cloneScenario(PRESETS[e.target.value]); renderForm(); };
}
function readForm() {
  const sc = cloneScenario(scenario);
  document.querySelectorAll('#form [data-p]').forEach(el => { const v = el.type === 'number' ? parseFloat(el.value) : el.value; setp(sc, el.dataset.p, el.type === 'number' && isNaN(v) ? NaN : v); });
  return sc;
}
function showValidation(sc) {
  let errs = []; for (const [p, , t] of FIELDS) if (t === 'number' && Number.isNaN(getp(sc, p))) errs.push(`${p} 값이 숫자가 아닙니다.`);
  if (!errs.length) errs = validateScenario(sc);
  $('#vmsg').innerHTML = errs.length ? errs.map(e => `<div class="err">⚠ ${e}</div>`).join('') : '<div class="ok">✓ 검증 통과</div>';
  return errs.length === 0;
}
$('#bApply').onclick = () => { const sc = readForm(); if (!showValidation(sc)) return; scenario = sc; restart(); switchTab('ops'); };
$('#bSave').onclick = () => { const sc = readForm(); if (!showValidation(sc)) return; const list = JSON.parse(localStorage.getItem('gtp_scn') || '[]'); list.unshift({ ...sc, saved_at: new Date().toISOString() }); localStorage.setItem('gtp_scn', JSON.stringify(list.slice(0, 20))); renderSaved(); };
function renderSaved() {
  const list = JSON.parse(localStorage.getItem('gtp_scn') || '[]');
  $('#saved').innerHTML = list.length ? list.map((s, i) => `<div class="card" style="margin:4px 0;display:flex;justify-content:space-between;align-items:center"><span>${s.name} <span class="hint">AGV ${s.agv.count} · ST ${s.layout.stations} · ×${s.orders.surge_multiplier}</span></span><span><button class="sm" data-load="${i}">불러오기</button> <button class="sm" data-del="${i}">삭제</button></span></div>`).join('') : '<div class="hint">저장된 시나리오가 없습니다.</div>';
}
$('#saved').addEventListener('click', e => { const l = e.target.dataset.load, d = e.target.dataset.del; const list = JSON.parse(localStorage.getItem('gtp_scn') || '[]'); if (l != null) { scenario = cloneScenario(list[+l]); delete scenario.saved_at; renderForm(); } if (d != null) { list.splice(+d, 1); localStorage.setItem('gtp_scn', JSON.stringify(list)); renderSaved(); } });
$('#bNl').onclick = () => {
  const t = $('#nl').value; const sc = readForm(); const ch = []; const clamp = (v, a, b, nm) => { const c = Math.min(b, Math.max(a, v)); if (c !== v) ch.push(`${nm} ${v} → 허용 범위(${a}~${b})로 ${c} 조정`); return c; };
  let m;
  if ((m = t.match(/(\d+(?:\.\d+)?)\s*배/))) { sc.orders.surge_multiplier = clamp(+m[1], 0.1, 5, '주문 배수'); ch.push(`주문 배수 ×${sc.orders.surge_multiplier}`); }
  if (/블랙\s*프라이데이|피크|성수기/.test(t)) { sc.orders.profile = 'peak'; ch.push('시간대 프로필 = 피크'); if (!m) { sc.orders.surge_multiplier = 3; ch.push('주문 배수 ×3'); } }
  if ((m = t.match(/AGV\s*(\d+)\s*대/i) || t.match(/(\d+)\s*대/))) { sc.agv.count = clamp(+m[1], 1, 400, 'AGV 대수'); ch.push(`AGV ${sc.agv.count}대`); }
  if ((m = t.match(/스테이션\s*(\d+)\s*개/))) { sc.layout.stations = clamp(+m[1], 1, 8, '스테이션'); ch.push(`스테이션 ${sc.layout.stations}개`); }
  if ((m = t.match(/충전기\s*(\d+)\s*개?/))) { sc.layout.chargers = clamp(+m[1], 1, 30, '충전기'); ch.push(`충전기 ${sc.layout.chargers}개`); }
  if (sc.layout.stations > 6 && sc.layout.grid_w < 48) { sc.layout.grid_w = 48; ch.push('격자 가로 48로 확장'); }
  scenario = sc; renderForm(); showValidation(sc);
  $('#nlMsg').innerHTML = ch.length ? `<div class="ok">변경: ${ch.join(' · ')}</div><div class="hint">규칙 기반 변환(Claude API 미연결). 아래 "검증 후 적용"을 누르세요.</div>` : '<div class="err">인식된 항목이 없습니다. "주문 3배, AGV 250대, 스테이션 8개"처럼 써보세요.</div>';
};

// ------------------------------------------------------------ 컨트롤
function switchTab(t) { document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t)); document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.id === 'p-' + t)); if (t === 'rep') renderReportCharts(); if (t === 'cmp') renderCompare(); }
$('#tabs').onclick = e => { if (e.target.dataset.t) switchTab(e.target.dataset.t); };
function setPlaying(p) { playing = p; $('#bPlay').textContent = p ? '⏸ 일시정지' : '▶ 재생'; $('#bPlay').style.width = '104px'; }
$('#bPlay').onclick = () => setPlaying(!playing);
function setSpeed(s) { speed = s; document.querySelectorAll('#speeds button').forEach(b => b.classList.toggle('on', +b.dataset.s === s)); }
$('#speeds').onclick = e => { if (e.target.dataset.s) setSpeed(+e.target.dataset.s); };
$('#mult').oninput = e => { const v = +e.target.value; sim.mult = v; $('#multV').textContent = '×' + v.toFixed(1); sim.log(`주문량 배수 ×${v.toFixed(1)}`, 'warn'); };
$('#cams').onclick = e => { if (e.target.dataset.c) setCamera(e.target.dataset.c); };
$('#bHeat').onclick = () => { heatOn = !heatOn; $('#bHeat').classList.toggle('on', heatOn); updateHeat(); };
$('#bEstop').onclick = () => { sim.estop = !sim.estop; $('#bEstop').classList.toggle('on', sim.estop); $('#bEstop').textContent = sim.estop ? '비상정지 해제' : '비상정지'; sim.log(sim.estop ? '비상정지 — 전체 AGV HOLD' : '비상정지 해제', 'warn'); };
$('#bZone').onclick = () => {
  zoneOn = !zoneOn; $('#bZone').classList.toggle('on', zoneOn); $('#bZone').textContent = zoneOn ? '정비원 퇴장' : '정비원 진입';
  sim.zone = zoneOn ? { x0: Math.floor(sim.W / 2) - 3, x1: Math.floor(sim.W / 2) + 3, y0: Math.floor(sim.H / 2) - 4, y1: Math.floor(sim.H / 2) + 3 } : null;
  sim.log(zoneOn ? '정비원 진입 — 구역 내 AGV HOLD' : '정비원 퇴장 — 구역 해제', 'warn'); updateZoneMesh();
};
$('#bReset').onclick = () => restart();
$('#bRep').onclick = () => makeReport();
$('#bAsk').onclick = ask; $('#qIn').onkeydown = e => { if (e.key === 'Enter') ask(); };
function toast(t) { const e = $('#toast'); e.textContent = t; e.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => e.style.display = 'none', 5000); }

function restart() {
  const errs = validateScenario(scenario); if (errs.length) { toast(errs[0]); return; }
  sim = new Simulation(scenario); window.__sim = sim; selected = -1; acc = 0; zoneOn = false; heatOn = false;
  $('#bZone').classList.remove('on'); $('#bZone').textContent = '정비원 진입'; $('#bEstop').classList.remove('on'); $('#bEstop').textContent = '비상정지'; $('#bHeat').classList.remove('on');
  $('#mult').value = sim.mult; $('#multV').textContent = '×' + sim.mult.toFixed(1); $('#report').innerHTML = ''; $('#ans').innerHTML = '';
  buildScene(); renderKpis(); renderAgvTable(); renderSel(); renderLog(); setPlaying(false); finished = false;
}

// ------------------------------------------------------------ 메인 루프
let last = performance.now(), slowT = 0, finished = false, fpsN = 0, fpsT = 0, effSpeed = 0;
function loop(now) {
  requestAnimationFrame(loop); if (!sim || !view) return;
  const real = Math.min(0.1, (now - last) / 1000); last = now;
  if (playing && !finished) {
    acc += real * speed; const dt = sim.dt; const t0 = performance.now(); let steps = 0;
    while (acc >= dt && performance.now() - t0 < 12) { sim.step(); acc -= dt; steps++; if (sim.simTime >= sim.sc.duration_min * 60) { finished = true; setPlaying(false); toast('시뮬레이션 완료 — 결과·리포트 탭에서 확인하세요'); makeReport(); switchTab('rep'); break; } }
    if (acc >= dt) acc = dt * 0.99; // 따라잡기 포기
    effSpeed = effSpeed * 0.9 + 0.1 * (steps * dt / Math.max(real, 1e-3));
  }
  renderFrame(playing ? acc / sim.dt : 1);
  controls.update(); renderer.render(scene, camera);
  fpsN++; fpsT += real;
  if (fpsT >= 0.25) {
    $('#clock').textContent = hms(sim.simTime); $('#fps').textContent = `${fmt(fpsN / fpsT)}fps · 실효 ×${fmt(effSpeed)} · AGV ${sim.agents.length} · 선반 ${sim.pods.length}`; fpsN = 0; fpsT = 0;
    renderKpis(); renderSel(); updatePath(); updateZoneMesh();
    slowT++; if (slowT % 2 === 0) { renderAgvTable(); renderLog(); }
    if (heatOn && slowT % 8 === 0) updateHeat();
    if ($('#p-rep').classList.contains('on') && slowT % 4 === 0) renderReportCharts();
    if ($('#p-cmp').classList.contains('on') && slowT % 4 === 0) renderCompare();
  }
}

// ------------------------------------------------------------ 시작
(async function init() {
  setSpeed(10); renderForm(); renderSaved();
  try { agvProto = await loadAgvModel(); } catch (e) { console.error(e); $('#loading').textContent = '3D 모델 로드 실패: ' + e.message + ' (로컬 서버로 열어야 합니다: run.bat)'; return; }
  $('#loading').style.display = 'none';
  restart();
  // 캡처/데모용 URL 파라미터: ?ff=초(미리 진행) &play=1 &speed=N &tab=ops|rep|cmp|scn &cam=iso|top|follow &heat=1 &sel=AGV번호 &agv=대수 &st=스테이션 &mult=배수
  const q = new URLSearchParams(location.search);
  if (q.get('agv') || q.get('st') || q.get('mult')) { if (q.get('agv')) scenario.agv.count = +q.get('agv'); if (q.get('st')) { scenario.layout.stations = +q.get('st'); if (+q.get('st') > 6) scenario.layout.grid_w = 48; } if (q.get('mult')) scenario.orders.surge_multiplier = +q.get('mult'); restart(); }
  const ff = +(q.get('ff') || 0); for (let i = 0, n = Math.round(ff / sim.dt); i < n; i++) sim.step();
  if (q.get('speed')) setSpeed(+q.get('speed')); if (q.get('play')) setPlaying(true);
  if (q.get('tab')) switchTab(q.get('tab')); if (q.get('cam')) setCamera(q.get('cam'));
  if (q.get('heat')) { heatOn = true; $('#bHeat').classList.add('on'); updateHeat(); }
  if (q.get('sel')) { const st = q.get('sel'); const ag = isNaN(+st) ? sim.agents.find(a => a.state === st) : sim.agents[+st]; if (ag) selectAgv(ag.id); }
  if (q.get('zoom')) { const z = +q.get('zoom'); if (selected >= 0) { setCamera('follow'); } camera.position.copy(controls.target).add(new THREE.Vector3(z * 0.4, z * 0.7, z * 0.7)); controls.update(); }
  if (q.get('rep')) makeReport();
  requestAnimationFrame(loop);
})();
