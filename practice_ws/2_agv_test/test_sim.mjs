import {Simulation,DEFAULT_SCENARIO,validateScenario,cloneScenario} from './js/sim.js';
const sc=cloneScenario(DEFAULT_SCENARIO);
const s=new Simulation(sc);
const t0=Date.now(); const steps=Math.round(3600/s.dt);
for(let i=0;i<steps;i++){s.step(); if(i%1200==0){const K=s.kpi();console.log(i,'lph',K.linesPerHour.toFixed(0),'q',K.queueTotal,'pend',K.pendingLines,'col',K.collisions,'safety',K.safetyStops,'dl',K.deadlocks,JSON.stringify(K.counts))}}
const K=s.kpi();console.log(JSON.stringify({...K,counts:undefined}),'ms',Date.now()-t0);
