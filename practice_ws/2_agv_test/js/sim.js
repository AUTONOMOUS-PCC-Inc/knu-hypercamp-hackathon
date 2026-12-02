// GTP 시뮬레이터 엔진 (순수 JS, 렌더링 비의존). 격자 위 이산 스텝(1스텝 = 1셀 이동시간) 시뮬레이션.
// 충돌 회피: 시공간 예약 테이블 기반 Cooperative A*.

export const T = { AISLE: 0, STORAGE: 1, STATION: 2, QUEUE: 3, CHARGER: 4, BLOCKED: 5 };

export const DEFAULT_SCENARIO = {
  name: '대구 FC 참고형 (축소판)',
  seed: 42,
  layout: { preset: 'daegu_ref_small', grid_w: 40, stations: 6, chargers: 8 },
  agv: { count: 120, max_speed_mps: 2.0, lift_sec: 2.0, battery_low_pct: 20 },
  orders: { orders_per_hour: 1800, lines_per_order: 2.2, sku_count: 6000, pareto: 0.8, surge_multiplier: 1.0, profile: 'flat' },
  station: { pick_sec_per_line: 6 },
  allocation_rule: 'batch_by_pod',
  duration_min: 60,
};

export function cloneScenario(s) { return JSON.parse(JSON.stringify(s)); }

export function validateScenario(sc) {
  const e = [];
  const rng = (v, a, b) => typeof v === 'number' && v >= a && v <= b;
  if (!rng(sc.agv.count, 1, 400)) e.push('agv.count는 1~400 사이여야 합니다.');
  if (!rng(sc.layout.stations, 1, 8)) e.push('stations는 1~8 사이여야 합니다.');
  if (!rng(sc.layout.chargers, 1, 30)) e.push('chargers는 1~30 사이여야 합니다.');
  if (!rng(sc.layout.grid_w, 24, 60)) e.push('grid_w는 24~60 사이여야 합니다.');
  if (!rng(sc.orders.orders_per_hour, 10, 20000)) e.push('orders_per_hour는 10~20000 사이여야 합니다.');
  if (!rng(sc.orders.surge_multiplier, 0.1, 5)) e.push('주문량 배수는 ×0.1~×5 사이여야 합니다.');
  if (!rng(sc.agv.max_speed_mps, 0.5, 4)) e.push('AGV 최대 속도는 0.5~4 m/s 사이여야 합니다.');
  if (!rng(sc.station.pick_sec_per_line, 1, 60)) e.push('집품 시간은 1~60초 사이여야 합니다.');
  if (!['nearest', 'least_queue', 'batch_by_pod'].includes(sc.allocation_rule)) e.push('allocation_rule 값이 잘못되었습니다.');
  if (e.length === 0) {
    const L = buildLayout(sc);
    if (L.pods.length < sc.agv.count) e.push(`AGV(${sc.agv.count}대)가 선반 수(${L.pods.length})보다 많아 배치할 수 없습니다.`);
    if (L.pods.length === 0) e.push('선반이 하나도 없는 레이아웃입니다.');
    const bad = checkReachability(L);
    if (bad) e.push(bad);
  }
  return e;
}

export function buildLayout(sc) {
  const ns = sc.layout.stations, nc = sc.layout.chargers;
  const W = sc.layout.grid_w, H = Math.max(24, 4 * ns);
  const cells = new Uint8Array(W * H); // AISLE=0
  const idx = (x, y) => y * W + x;
  const pods = [], stations = [], chargers = [];
  // 스테이션 구역 (x<=5) : 스테이션 y=2+4i, 대기 lane 같은 행 x=2..5, 복귀 lane y+1
  for (let i = 0; i < ns; i++) {
    const y = 2 + 4 * i;
    cells[idx(1, y)] = T.STATION;
    const qc = [];
    for (let x = 2; x <= 5; x++) { cells[idx(x, y)] = T.QUEUE; qc.push(idx(x, y)); }
    for (let x = 1; x <= 5; x++) { cells[idx(x, y + 2)] = T.BLOCKED; cells[idx(x, y + 3)] = T.BLOCKED; }
    stations.push({ id: i, cell: idx(1, y), x: 1, y, queueCells: qc });
  }
  // 시작 y<2 영역 : x 1..5 y 0..1 은 통로
  for (let x = 1; x <= 5; x++) { if (H > 0) { /* aisle */ } }
  // 마지막 스테이션 이후/이전에 겹치는 BLOCKED 정리 (y+2,y+3 가 다음 스테이션 y,y+1 과 겹치지 않음: 간격 4)
  for (let i = 0; i < ns; i++) { const y = 2 + 4 * i; for (let x = 1; x <= 5; x++) { if (y + 2 >= H) continue; } }
  // 선반 구역
  const x0 = 7;
  for (let y = 2; y < H - 2; y++) {
    if ((y - 2) % 6 === 5) continue;
    for (let x = x0; x < W; x++) {
      if ((x - x0) % 3 === 2) continue;
      cells[idx(x, y)] = T.STORAGE;
    }
  }
  // 선반 ID: 스테이션에 가까운 열부터 (인기 SKU 가 가까이 배치)
  let pid = 0;
  for (let x = x0; x < W; x++) for (let y = 2; y < H - 2; y++) {
    if (cells[idx(x, y)] === T.STORAGE) { pods.push({ id: pid++, cell: idx(x, y), x, y }); }
  }
  // 충전기: 맨 윗줄
  const span = W - 9;
  const step = Math.max(1, Math.floor(span / nc));
  for (let i = 0; i < nc; i++) {
    const x = Math.min(W - 1, 8 + i * step);
    const c = idx(x, 0);
    if (cells[c] === T.CHARGER) continue;
    cells[c] = T.CHARGER;
    chargers.push({ id: chargers.length, cell: c, x, y: 0 });
  }
  return { W, H, cells, pods, stations, chargers };
}

function checkReachability(L) {
  // 스테이션 셀에서 BFS (적재 이동 규칙: 선반 칸 통과 금지) 로 충전기·스테이션 도달 가능한지
  const { W, H, cells } = L;
  const seen = new Uint8Array(W * H);
  const start = L.stations[0].cell;
  const q = [start]; seen[start] = 1;
  const walk = (c) => cells[c] !== T.BLOCKED && cells[c] !== T.STORAGE;
  while (q.length) {
    const c = q.pop(); const x = c % W, y = (c / W) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const n = ny * W + nx; if (seen[n]) continue;
      if (cells[n] === T.STATION || cells[n] === T.CHARGER) { seen[n] = 1; continue; }
      if (!walk(n)) continue; seen[n] = 1; q.push(n);
    }
  }
  for (const s of L.stations) if (!seen[s.cell]) return `스테이션 ST-${s.id + 1}에 도달할 수 없습니다.`;
  for (const ch of L.chargers) if (!seen[ch.cell]) return `충전기 ${ch.id + 1}에 도달할 수 없습니다.`;
  for (const p of L.pods) {
    const x = p.x, y = p.y; let ok = false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const n = (y + dy) * W + x + dx; if (seen[n] && cells[n] !== T.STORAGE) ok = true; }
    if (!ok) return `선반 POD-${p.id}에 접근할 통로가 없습니다.`;
  }
  return null;
}

function mulberry32(a) {
  return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

class MinHeap {
  constructor() { this.a = []; }
  push(f, i) { const a = this.a; a.push([f, i]); let k = a.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (a[p][0] <= a[k][0]) break; [a[p], a[k]] = [a[k], a[p]]; k = p; } }
  pop() { const a = this.a; const top = a[0]; const last = a.pop(); if (a.length) { a[0] = last; let k = 0; for (; ;) { let l = 2 * k + 1, r = l + 1, m = k; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === k) break;[a[m], a[k]] = [a[k], a[m]]; k = m; } } return top; }
  get size() { return this.a.length; }
}

const LANE_MAX = 4;
const STATION_CAP = 5;
const DEADLOCK_STEPS = 20;
export const STATE_NAMES = ['IDLE', 'TO_POD', 'LIFT', 'TO_STATION', 'QUEUE', 'AT_STATION', 'TO_STORAGE', 'DROP', 'TO_CHARGER', 'CHARGING', 'HOLD'];

export class Simulation {
  constructor(sc) {
    this.sc = cloneScenario(sc);
    this.rng = mulberry32(this.sc.seed);
    const L = buildLayout(this.sc);
    this.L = L; this.W = L.W; this.H = L.H; this.cells = L.cells;
    this.dt = 1 / this.sc.agv.max_speed_mps; // 셀 1m
    this.now = 0; this.simTime = 0;
    this.liftSteps = Math.max(1, Math.ceil(this.sc.agv.lift_sec / this.dt));
    this.pickSteps = Math.max(1, Math.ceil(this.sc.station.pick_sec_per_line / this.dt));
    this.rule = this.sc.allocation_rule;
    this.mult = this.sc.orders.surge_multiplier;
    this.estop = false; this.zone = null;
    this.pods = L.pods.map(p => ({ ...p, carriedBy: null, claimed: false, pending: [] }));
    this.podAt = new Int32Array(this.W * this.H).fill(-1);
    for (const p of this.pods) this.podAt[p.cell] = p.id;
    this.pendingPods = new Set();
    this.stations = L.stations.map(s => ({ ...s, lane: [], occupant: null, load: 0, busySteps: 0, idleSteps: 0, linesDone: 0, activePod: -1 }));
    this.chargers = L.chargers.map(c => ({ ...c, occupant: null }));
    this.resByT = new Map(); this.cellLast = new Map(); this.occ = new Map();
    this.orders = []; this.orderSeq = 0; this.taskSeq = 0;
    this.events = [];
    this.heat = new Float32Array(this.W * this.H);
    this.k = { linesDone: 0, ordersDone: 0, onTime: 0, deliverySum: 0, deliveryN: 0, deliveries: [], activeSteps: 0, totalAgentSteps: 0, congestionSteps: 0, deadlocksDetected: 0, deadlocksResolved: 0, deadlockSolveSec: 0, chargeVisits: 0, estopSteps: 0, safetyStops: 0, collisions: 0, ptgWalkM: 0, ptgSec: 0, ptgLines: 0, series: [], ordersCreated: 0, linesCreated: 0 };
    this.planBudget = 0;
    // AGV 배치: 무작위 선반 아래
    const order = this.pods.map(p => p.id);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(this.rng() * (i + 1));[order[i], order[j]] = [order[j], order[i]]; }
    this.agents = [];
    for (let i = 0; i < this.sc.agv.count; i++) {
      const pod = this.pods[order[i]];
      const a = { id: i, cell: pod.cell, prev: pod.cell, heading: 0, state: 'IDLE', battery: 45 + this.rng() * 55, carry: null, task: null, path: null, pi: 0, resKeys: [], endCell: pod.cell, endT: 0, timer: 0, goal: null, loaded: false, needPlan: false, failCount: 0, dlFlag: false, dlSince: 0, frozen: false, prevState: 'IDLE', stallSteps: 0, charger: null, trav: 0, nextPlan: 0 };
      this.agents.push(a); this.occ.set(a.cell, a);
    }
    this.log('시뮬레이션 시작', 'sys');
  }

  log(text, kind = 'info') { this.events.unshift({ t: this.simTime, text, kind }); if (this.events.length > 300) this.events.pop(); }
  xy(c) { return [c % this.W, (c / this.W) | 0]; }
  agvName(a) { return 'AGV-' + String(a.id + 1).padStart(3, '0'); }
  podName(p) { return 'POD-' + String(p.id + 1).padStart(3, '0'); }

  // ---------- 예약 테이블 ----------
  release(a) {
    const ks = a.resKeys;
    for (let i = 0; i < ks.length; i += 2) { const m = this.resByT.get(ks[i]); if (m && m.get(ks[i + 1]) === a) m.delete(ks[i + 1]); }
    a.resKeys = [];
  }
  reserve(a, path, t0) {
    for (let k = 0; k < path.length; k++) {
      const t = t0 + k; let m = this.resByT.get(t); if (!m) { m = new Map(); this.resByT.set(t, m); }
      m.set(path[k], a); a.resKeys.push(t, path[k]);
      const ex = this.cellLast.get(path[k]); if (!ex || ex.t <= t) this.cellLast.set(path[k], { t, a });
    }
  }
  setEnd(a, cell, endT) {
    if (a.endCell !== cell && this.occ.get(a.endCell) === a) this.occ.delete(a.endCell);
    a.endCell = cell; a.endT = endT; this.occ.set(cell, a);
  }
  blocked(c, t, me) {
    const m = this.resByT.get(t); const r = m && m.get(c); if (r && r !== me) return true;
    const o = this.occ.get(c); if (o && o !== me && t >= o.endT) return true;
    return false;
  }
  goalFree(c, t, me) {
    const l = this.cellLast.get(c); if (l && l.a !== me && l.t >= t) return false;
    const o = this.occ.get(c); if (o && o !== me) return false;
    return true;
  }

  // ---------- 시공간 A* ----------
  plan(a, start, goal, loaded, t0, maxExp, maxDt) {
    const W = this.W, H = this.H, cells = this.cells;
    if (start === goal) return [start];
    const gx = goal % W, gy = (goal / W) | 0;
    const open = new MinHeap();
    const nc = [start], nt = [0], np = [-1];
    const seen = new Set(); const MK = maxDt + 2;
    seen.add(start * MK); open.push(Math.abs(start % W - gx) + Math.abs(((start / W) | 0) - gy), 0);
    let exp = 0;
    const passable = (c) => {
      const ty = cells[c];
      if (ty === T.BLOCKED) return false;
      if (ty === T.STORAGE) return loaded ? (c === start || c === goal) : true;
      if (ty === T.STATION || ty === T.CHARGER) return c === goal || c === start;
      return true;
    };
    while (open.size && exp < maxExp) {
      const [, ni] = open.pop(); exp++;
      const c = nc[ni], dt = nt[ni];
      if (c === goal && this.goalFree(c, t0 + dt, a)) {
        const path = []; for (let i = ni; i >= 0; i = np[i]) path.push(nc[i]); return path.reverse();
      }
      if (dt >= maxDt) continue;
      const x = c % W, y = (c / W) | 0;
      for (let d = 0; d < 5; d++) {
        let n = c;
        if (d > 0) {
          const nx = x + (d === 1 ? 1 : d === 2 ? -1 : 0), ny = y + (d === 3 ? 1 : d === 4 ? -1 : 0);
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          n = ny * W + nx; if (!passable(n)) continue;
        }
        const t1 = t0 + dt + 1;
        if (this.blocked(n, t1, a)) continue;
        if (d > 0) { // 교환(swap) 충돌 검사
          const mt = this.resByT.get(t0 + dt), mt1 = this.resByT.get(t1);
          const o = mt && mt.get(n); if (o && o !== a && mt1 && mt1.get(c) === o) continue;
        }
        const key = n * MK + dt + 1; if (seen.has(key)) continue; seen.add(key);
        nc.push(n); nt.push(dt + 1); np.push(ni);
        open.push(dt + 1 + Math.abs(n % W - gx) + Math.abs(((n / W) | 0) - gy) + (d === 0 ? 0.01 : 0), nc.length - 1);
      }
    }
    return null;
  }

  setLeg(a, goal, loaded) { a.goal = goal; a.loaded = loaded; a.needPlan = true; a.path = null; this.release(a); }

  tryPlan(a) {
    if (this.planBudget <= 0) { return false; }
    if (a.failCount > 3 && this.now < a.nextPlan) { this.k.congestionSteps++; return false; }
    this.planBudget--;
    a.nextPlan = this.now + (a.failCount > 12 ? 6 : a.failCount > 3 ? 3 : 0);
    this.release(a);
    const big = a.failCount > 12 && a.failCount % 12 === 0;
    const path = this.plan(a, a.cell, a.goal, a.loaded, this.now, big ? 9000 : 2500, big ? 200 : 120);
    if (!path) {
      a.failCount++; this.k.congestionSteps++; a.path = [a.cell]; a.pi = 0;
      this.setEnd(a, a.cell, this.now);
      if (a.failCount === DEADLOCK_STEPS) { a.dlFlag = true; a.dlSince = this.now; this.k.deadlocksDetected++; this.log(`${this.agvName(a)} 교착 감지 → 우회 탐색`, 'warn'); this.yieldBlockers(a); }
      return false;
    }
    if (a.dlFlag) { a.dlFlag = false; this.k.deadlocksResolved++; this.k.deadlockSolveSec += (this.now - a.dlSince) * this.dt; this.log(`${this.agvName(a)} 교착 해소`, 'info'); }
    a.failCount = 0; a.needPlan = false;
    this.reserve(a, path, this.now);
    a.path = path; a.pi = 0;
    this.setEnd(a, path[path.length - 1], this.now + path.length - 1);
    return true;
  }

  // 막고 있는 대기 AGV(유휴)를 비켜주기
  yieldBlockers(a) {
    const [x, y] = this.xy(a.goal);
    for (const o of this.agents) {
      if (o === a || o.state !== 'IDLE' || o.goal !== null || o.needPlan) continue;
      const [ox, oy] = this.xy(o.cell);
      if (Math.abs(ox - x) + Math.abs(oy - y) <= 12 && this.cells[o.cell] !== T.STORAGE) this.sendPark(o);
    }
  }

  // ---------- 주문 ----------
  poisson(l) { if (l <= 0) return 0; if (l > 30) return Math.max(0, Math.round(l + Math.sqrt(l) * this.gauss())); const L = Math.exp(-l); let k = 0, p = 1; do { k++; p *= this.rng(); } while (p > L); return k - 1; }
  gauss() { let u = 0, v = 0; while (!u) u = this.rng(); while (!v) v = this.rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  profileFactor() {
    if (this.sc.orders.profile !== 'peak') return 1;
    const h = (this.simTime / 3600) % 1; return 1 + 0.6 * Math.sin(2 * Math.PI * h - Math.PI / 2) * -1;
  }
  skuToPod(sku) { return Math.min(this.pods.length - 1, Math.floor(sku * this.pods.length / this.sc.orders.sku_count)); }
  genOrders() {
    const o = this.sc.orders;
    const lam = o.orders_per_hour * this.mult * this.profileFactor() / 3600 * this.dt;
    const n = this.poisson(lam);
    for (let i = 0; i < n; i++) {
      const nl = Math.min(8, 1 + this.poisson(Math.max(0, o.lines_per_order - 1)));
      const hot = Math.floor(o.sku_count * 0.2);
      const od = { id: ++this.orderSeq, created: this.simTime, due: this.simTime + 1200, lines: [], done: 0, completed: null };
      for (let l = 0; l < nl; l++) {
        const sku = this.rng() < o.pareto ? Math.floor(this.rng() * hot) : hot + Math.floor(this.rng() * (o.sku_count - hot));
        const pod = this.pods[this.skuToPod(sku)];
        const line = { order: od, pod: pod.id, sku, qty: 1 + (this.rng() < 0.2 ? 1 : 0), created: this.simTime };
        od.lines.push(line); pod.pending.push(line); this.pendingPods.add(pod.id); this.k.linesCreated++;
      }
      this.orders.push(od); this.k.ordersCreated++;
    }
    if (this.orders.length > 4000) this.orders = this.orders.filter(x => x.completed === null);
  }

  // ---------- 작업 배정 ----------
  alloc() {
    if (this.pendingPods.size === 0) return;
    const idle = this.agents.filter(a => a.state === 'IDLE' && !a.goal && !a.needPlan && !a.frozen && a.battery >= 30);
    if (!idle.length) return;
    const idleSet = new Set(idle);
    let made = 0;
    while (idle.length && this.pendingPods.size && made < 24) {
      // 후보 선반
      let best = null, bestScore = Infinity, forced = null;
      const consider = (p, score) => { if (score < bestScore) { bestScore = score; best = p; } };
      const rule = this.rule;
      const refAgent = idle[0];
      for (const pid of this.pendingPods) {
        const p = this.pods[pid]; if (p.claimed || p.carriedBy) continue;
        const oc = this.occ.get(p.cell); if (oc && !(idleSet.has(oc))) continue; // 다른 AGV가 점유 중
        const ol = this.cellLast.get(p.cell); if (ol && ol.t > this.now && ol.a !== oc) continue;
        let score;
        if (rule === 'nearest') { const [ax, ay] = this.xy(refAgent.cell); score = Math.abs(ax - p.x) + Math.abs(ay - p.y); }
        else if (rule === 'least_queue') score = p.pending[0].created;
        else score = -p.pending.length * 1e6 + p.pending[0].created;
        consider(p, score);
      }
      if (!best) break;
      // 스테이션: 대기열 최소 (동률 시 가까운 곳)
      let st = null, sc2 = Infinity;
      for (const s of this.stations) { if (s.load >= STATION_CAP) continue; const sc3 = s.load * 1000 + Math.abs(s.x - best.x) + Math.abs(s.y - best.y); if (sc3 < sc2) { sc2 = sc3; st = s; } }
      if (!st) break;
      // AGV: 선반 위 대기 AGV 우선, 아니면 가장 가까운 유휴
      let ag = null; const oc = this.occ.get(best.cell);
      if (oc && idleSet.has(oc)) ag = oc;
      else { let bd = Infinity; for (const a of idle) { const [ax, ay] = this.xy(a.cell); const d = Math.abs(ax - best.x) + Math.abs(ay - best.y); if (d < bd) { bd = d; ag = a; } } }
      const maxLines = rule === 'batch_by_pod' ? 8 : 3;
      const lines = best.pending.splice(0, maxLines);
      if (!best.pending.length) this.pendingPods.delete(best.id);
      best.claimed = true; st.load++;
      const task = { id: ++this.taskSeq, pod: best, station: st, lines, assignedAt: this.now, agv: ag };
      ag.task = task; ag.state = 'TO_POD';
      idle.splice(idle.indexOf(ag), 1); idleSet.delete(ag);
      this.setLeg(ag, best.cell, false);
      this.log(`${this.agvName(ag)} → ${this.podName(best)} → ST-${st.id + 1}  (${lines.length}줄)`, 'assign');
      made++;
    }
  }

  // ---------- 한 스텝 ----------
  step() {
    this.now++; this.simTime = this.now * this.dt;
    this.planBudget = 60 + (this.agents.length >> 2);
    this.genOrders();
    this.freezeUpdate();
    this.moves();
    for (const a of this.agents) this.updateAgent(a);
    for (const s of this.stations) { if (s.occupant) s.busySteps++; else s.idleSteps++; }
    this.alloc();
    if (this.now % 40 === 0) this.cleanup();
    if (this.now % Math.round(30 / this.dt) === 0) this.sample();
    if (this.estop) this.k.estopSteps++;
  }

  inZone(c) { const z = this.zone; if (!z) return false; const [x, y] = this.xy(c); return x >= z.x0 && x <= z.x1 && y >= z.y0 && y <= z.y1; }

  freezeUpdate() {
    for (const a of this.agents) {
      const fr = this.estop || this.inZone(a.cell);
      if (fr && !a.frozen) {
        a.frozen = true; a.prevState = a.state; a.state = 'HOLD'; this.release(a); a.path = [a.cell]; a.pi = 0; this.setEnd(a, a.cell, this.now);
      } else if (!fr && a.frozen) {
        a.frozen = false; a.state = a.prevState; this.release(a);
        a.path = [a.cell]; a.pi = 0;
        if (a.goal !== null) a.needPlan = true;
      }
    }
  }

  moves() {
    const ags = this.agents; const intentOcc = new Map();
    for (const a of ags) {
      a.intent = a.cell; a.adv = false;
      if (!a.frozen && a.path && a.pi < a.path.length - 1 && !a.needPlan) { a.intent = a.path[a.pi + 1]; a.adv = true; }
    }
    for (let it = 0; it < 12; it++) {
      intentOcc.clear(); let changed = false;
      for (const a of ags) { const o = intentOcc.get(a.intent); if (o && o !== a) { // 같은 칸 진입 충돌
        for (const x of [a, o]) if (x.intent !== x.cell) { x.intent = x.cell; x.conflict = true; changed = true; }
        if (a.intent === a.cell && o.intent === o.cell) { /* 둘 다 제자리 -> 이미 같은 칸일 수 없음 */ }
      } else intentOcc.set(a.intent, a); }
      for (const a of ags) {
        if (a.intent === a.cell) continue;
        const o = intentOcc.get(a.intent); // a가 가려는 칸의 현재 점유자 검사
        for (const b of ags) { /* O(n) 대신 현재칸 맵 사용 */ break; }
      }
      // 현재 칸 맵
      const curOcc = new Map(); for (const a of ags) curOcc.set(a.cell, a);
      for (const a of ags) {
        if (a.intent === a.cell) continue;
        const b = curOcc.get(a.intent);
        if (b && b !== a) {
          if (b.intent === b.cell) { a.intent = a.cell; a.conflict = true; changed = true; } // 제자리 AGV
          else if (b.intent === a.cell) { a.intent = a.cell; b.intent = b.cell; a.conflict = b.conflict = true; changed = true; } // 교환
        }
      }
      if (!changed) break;
    }
    for (const a of ags) {
      a.conflict0 = !!a.conflict; if (a.conflict) { if (this.dbg && this.k.safetyStops<8) console.log('CONFLICT',this.now,a.id,a.state,this.xy(a.cell),'->',this.xy(a.path[a.pi+1]??a.cell),'goal',a.goal,'pi',a.pi,'len',a.path&&a.path.length, 'by',[...ags].filter(b=>b!==a&&(b.cell===a.path[a.pi+1])).map(b=>b.id+':'+b.state+':np'+b.needPlan+':fr'+b.frozen)); a.conflict = false; this.k.safetyStops++; this.release(a); a.path = [a.cell]; a.pi = 0; this.setEnd(a, a.cell, this.now); if (a.goal !== null) a.needPlan = true; }
      if (a.intent !== a.cell) {
        a.prev = a.cell; const [x0, y0] = this.xy(a.cell), [x1, y1] = this.xy(a.intent);
        a.heading = Math.atan2(y1 - y0, x1 - x0); a.cell = a.intent; a.pi++; a.trav++; this.heat[a.cell] += 1;
      } else { a.prev = a.cell; if (a.adv && !a.conflict0) a.pi++; }
    }
    // 충돌 검사 (검증용)
    const chk = new Set(); for (const a of ags) { if (chk.has(a.cell)) this.k.collisions++; chk.add(a.cell); }
  }

  nearestFreeCharger(a) {
    const [ax, ay] = this.xy(a.cell); let best = null, bd = Infinity;
    for (const c of this.chargers) { if (c.occupant) continue; const d = Math.abs(c.x - ax) + Math.abs(c.y - ay); if (d < bd) { bd = d; best = c; } }
    return best;
  }

  sendPark(a) {
    // 선반이 있는(이동 중이 아닌) 가장 가까운 빈 선반 칸으로 대기 이동
    const [ax, ay] = this.xy(a.cell); let best = null, bd = Infinity;
    for (const p of this.pods) {
      if (p.claimed || p.carriedBy) continue; if (this.occ.get(p.cell)) continue;
      const l = this.cellLast.get(p.cell); if (l && l.t >= this.now) continue;
      const d = Math.abs(p.x - ax) + Math.abs(p.y - ay) + (this.pendingPods.has(p.id) ? 3 : 0); if (d < bd) { bd = d; best = p; }
    }
    if (best) { a.state = 'IDLE'; this.setLeg(a, best.cell, false); }
  }

  updateAgent(a) {
    // 통계/배터리
    this.k.totalAgentSteps++;
    if (a.frozen) { return; }
    const st = a.state;
    if (st !== 'IDLE' && st !== 'CHARGING') this.k.activeSteps++;
    if (st === 'CHARGING') a.battery = Math.min(100, a.battery + 0.15 * this.dt);
    else a.battery = Math.max(0.5, a.battery - (st === 'IDLE' && !a.goal ? 0.002 : 0.02) * this.dt);

    if (a.timer > 0) { a.timer--; if (a.timer === 0) this.onTimer(a); return; }
    if (st === 'CHARGING') { if (a.battery >= 90) { a.charger.occupant = null; a.charger = null; a.state = 'IDLE'; this.log(`${this.agvName(a)} 충전 완료`, 'charge'); } return; }
    if (a.needPlan) {
      const ok = this.tryPlan(a);
      if (!ok) return;
    }
    if (a.goal !== null && a.path && a.pi >= a.path.length - 1 && a.cell === a.goal && !a.needPlan) {
      a.goal = null; this.onArrive(a); return;
    }
    if (a.state === 'TO_STATION' && a.goal !== null && a.task && a.goal !== a.task.station.cell) {
      const lane = a.task.station.lane, ix = lane.indexOf(a);
      if (ix >= 0 && a.goal !== a.task.station.queueCells[ix]) this.setLeg(a, a.task.station.queueCells[ix], true);
    }
    if (a.state === 'QUEUE') this.queueLogic(a);
    else if (a.state === 'IDLE' && a.goal === null) this.idleLogic(a);
    else if (a.state === 'LIFT_WAIT') { /* unused */ }
    if (a.state === 'LANEWAIT') this.claimLane(a);
  }

  claimLane(a) {
    const s = a.task.station;
    if (s.lane.length >= LANE_MAX) return;
    s.lane.push(a); a.state = 'TO_STATION';
    this.setLeg(a, s.queueCells[s.lane.indexOf(a)], true);
  }

  queueLogic(a) {
    const s = a.task.station; const idx = s.lane.indexOf(a);
    if (idx < 0) return;
    if (s.occupant === null && s.lane.find(x => x.state === 'QUEUE') === a) {
      s.occupant = a; s.lane.splice(idx, 1); a.state = 'TO_STATION'; this.setLeg(a, s.cell, true); return;
    }
    const want = s.queueCells[idx];
    if (a.cell !== want) { a.state = 'TO_STATION'; this.setLeg(a, want, true); }
  }

  idleLogic(a) {
    if (a.battery < 30) {
      const c = this.nearestFreeCharger(a);
      if (c) { c.occupant = a; a.charger = c; a.state = 'TO_CHARGER'; this.setLeg(a, c.cell, false); this.log(`${this.agvName(a)} → 충전기 ${c.id + 1} (배터리 ${a.battery.toFixed(0)}%)`, 'charge'); this.k.chargeVisits++; }
      return;
    }
    if (this.cells[a.cell] !== T.STORAGE) this.sendPark(a);
  }

  onArrive(a) {
    const st = a.state;
    if (st === 'TO_POD') { a.state = 'LIFT'; a.timer = this.liftSteps; }
    else if (st === 'TO_STATION') {
      const s = a.task.station;
      if (a.cell === s.cell) {
        a.state = 'AT_STATION'; a.timer = this.pickSteps * a.task.lines.length;
        this.k.deliverySum += (this.now - a.task.assignedAt) * this.dt; this.k.deliveryN++; this.k.deliveries.push((this.now - a.task.assignedAt) * this.dt);
        s.activePod = a.task.pod.id;
      } else { a.state = 'QUEUE'; this.queueLogic(a); }
    }
    else if (st === 'TO_STORAGE') { a.state = 'DROP'; a.timer = this.liftSteps; }
    else if (st === 'TO_CHARGER') { a.state = 'CHARGING'; }
    // IDLE 이동(대기 위치 이동)은 그대로 IDLE 유지
  }

  onTimer(a) {
    const st = a.state;
    if (st === 'LIFT') {
      const t = a.task; t.pod.carriedBy = a; a.carry = t.pod;
      a.state = 'LANEWAIT'; this.claimLane(a);
    } else if (st === 'AT_STATION') {
      const t = a.task, s = t.station;
      for (const ln of t.lines) {
        this.k.linesDone++; s.linesDone++; ln.order.done++;
        if (ln.order.done === ln.order.lines.length) this.completeOrder(ln.order);
      }
      s.occupant = null; s.load--; s.activePod = -1;
      a.state = 'TO_STORAGE'; this.setLeg(a, t.pod.cell, true);
    } else if (st === 'DROP') {
      const t = a.task; t.pod.carriedBy = null; t.pod.claimed = false; a.carry = null; a.task = null; a.state = 'IDLE';
    }
  }

  completeOrder(od) {
    od.completed = this.simTime; this.k.ordersDone++; if (od.completed <= od.due) this.k.onTime++;
    // PTG 비교: 같은 주문을 작업자가 카트로 돌며 집품한다고 가정
    const sx = 5, sy = 12; let cx = sx, cy = sy, walk = 0; const rem = od.lines.map(l => this.pods[l.pod]);
    while (rem.length) { let bi = 0, bd = Infinity; rem.forEach((p, i) => { const d = Math.abs(p.x - cx) + Math.abs(p.y - cy); if (d < bd) { bd = d; bi = i; } }); walk += bd; cx = rem[bi].x; cy = rem[bi].y; rem.splice(bi, 1); }
    walk += Math.abs(cx - sx) + Math.abs(cy - sy);
    this.k.ptgWalkM += walk; this.k.ptgLines += od.lines.length;
    this.k.ptgSec += walk / 1.2 + od.lines.length * this.sc.station.pick_sec_per_line * 1.0;
  }

  cleanup() {
    const lim = this.now - 2;
    for (const t of this.resByT.keys()) if (t < lim) this.resByT.delete(t);
    for (const [c, v] of this.cellLast) if (v.t < lim) this.cellLast.delete(c);
  }

  sample() {
    const K = this.kpi();
    this.k.series.push({ t: this.simTime, lph: K.linesPerHour, q: K.queueTotal });
    if (this.k.series.length > 240) this.k.series.shift();
  }

  // ---------- KPI ----------
  kpi() {
    const k = this.k, hrs = Math.max(this.simTime, 1) / 3600;
    const busy = this.stations.reduce((s, x) => s + x.busySteps, 0), idle = this.stations.reduce((s, x) => s + x.idleSteps, 0);
    const queueTotal = this.stations.reduce((s, x) => s + x.lane.length + (x.occupant ? 1 : 0), 0);
    const counts = {}; for (const a of this.agents) counts[a.state] = (counts[a.state] || 0) + 1;
    const charging = counts.CHARGING || 0;
    const waitingCharge = this.agents.filter(a => a.state === 'IDLE' && a.battery < 30 && !a.goal).length;
    const gtpLph = k.linesDone / hrs;
    const ptgPerLine = k.ptgLines ? k.ptgSec / k.ptgLines : 0;
    const ptgCap = ptgPerLine ? this.stations.length * 3600 / ptgPerLine : 0; // 같은 인원(=스테이션 수) 작업자가 PTG로 일할 때 처리량
    const gtpCap = this.stations.length * 3600 / this.sc.station.pick_sec_per_line;
    return {
      linesPerHour: gtpLph,
      perStation: gtpLph / this.stations.length,
      avgDelivery: k.deliveryN ? k.deliverySum / k.deliveryN : 0,
      workerIdle: busy + idle ? idle / (busy + idle) : 0,
      agvUtil: k.totalAgentSteps ? k.activeSteps / k.totalAgentSteps : 0,
      congestionSec: k.congestionSteps * this.dt,
      deadlocks: k.deadlocksDetected, deadlocksResolved: k.deadlocksResolved,
      onTimeRate: k.ordersDone ? k.onTime / k.ordersDone : 0,
      ordersDone: k.ordersDone, ordersCreated: k.ordersCreated,
      pendingLines: [...this.pendingPods].reduce((s, id) => s + this.pods[id].pending.length, 0),
      queueTotal, charging, waitingCharge, counts, chargeVisits: k.chargeVisits,
      ptg: { walkPerLine: k.ptgLines ? k.ptgWalkM / k.ptgLines : 0, lph: ptgCap, secPerLine: ptgPerLine, steps: 3 },
      gtp: { walkPerLine: 0, lph: Math.min(gtpCap, Math.max(gtpLph, 0)), cap: gtpCap, secPerLine: this.sc.station.pick_sec_per_line, steps: 1 },
      stepReduction: 1 - 1 / 3,
      estopSec: k.estopSteps * this.dt, safetyStops: k.safetyStops, collisions: k.collisions,
    };
  }
}
