// 데모 시연: 시나리오별 1시간(시뮬레이션) 헤드리스 실행 → results.json
import {Simulation,DEFAULT_SCENARIO,cloneScenario} from './js/sim.js';
import fs from 'fs';
function run(mod, opts={}){
  const sc=cloneScenario(DEFAULT_SCENARIO); mod(sc);
  const s=new Simulation(sc); const n=Math.round(3600/s.dt); const t0=Date.now();
  for(let i=0;i<n;i++){ if(opts.estop){ if(i===opts.estop[0]) s.estop=true; if(i===opts.estop[1]) s.estop=false;} s.step(); }
  const K=s.kpi();
  return {agv:sc.agv.count,st:sc.layout.stations,ch:sc.layout.chargers,mult:sc.orders.surge_multiplier,rule:sc.allocation_rule,
   lph:+K.linesPerHour.toFixed(0),perSt:+K.perStation.toFixed(0),deliv:+K.avgDelivery.toFixed(0),idle:+(K.workerIdle*100).toFixed(1),util:+(K.agvUtil*100).toFixed(1),
   cong:+K.congestionSec.toFixed(0),dl:K.deadlocks,dlRes:K.deadlocksResolved,onTime:+(K.onTimeRate*100).toFixed(1),done:K.ordersDone,created:K.ordersCreated,pend:K.pendingLines,
   charge:K.chargeVisits,col:K.collisions,safety:K.safetyStops,cap:+K.gtp.cap.toFixed(0),ptgLph:+K.ptg.lph.toFixed(0),ptgWalk:+K.ptg.walkPerLine.toFixed(1),ptgSec:+K.ptg.secPerLine.toFixed(1),estop:K.estopSec,ms:Date.now()-t0};
}
const R={};
R.baseline=run(()=>{});
R.agvSweep=[30,50,80,120,200,300].map(c=>run(sc=>{sc.agv.count=c}));
R.stSweep=[3,4,6,8].map(n=>run(sc=>{sc.layout.stations=n; if(n>6)sc.layout.grid_w=48}));
R.surge=[1,2,3,5].map(m=>run(sc=>{sc.orders.surge_multiplier=m}));
R.rules=['nearest','least_queue','batch_by_pod'].map(r=>run(sc=>{sc.allocation_rule=r}));
R.peak=run(sc=>{sc.agv.count=250;sc.layout.stations=8;sc.layout.grid_w=48;sc.layout.chargers=12;sc.orders.surge_multiplier=3;sc.orders.profile='peak'});
R.estop=run(()=>{},{estop:[3000,3240]}); // 2분(120초) 비상정지: 1500~1620스텝? dt=0.5 → 240스텝=120초
R.seedA=run(sc=>{sc.seed=7}); R.seedB=run(sc=>{sc.seed=7});
fs.writeFileSync('results.json',JSON.stringify(R,null,1));
for(const [k,v] of Object.entries(R)) console.log(k,JSON.stringify(v));
