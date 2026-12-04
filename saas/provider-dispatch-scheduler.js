"use strict";

// Explicit lifecycle only. No timer, environment, database or worker on import.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OUTCOMES=new Set(["complete","cancelled","budget_exhausted","stopped"]);
const fault=code=>Object.assign(new Error(code),{code});
function createProviderDispatchScheduler({enabled=false,kind,discover,worker,batchSize=5,budgetMs=30000,intervalMs=5000,
  clock=()=>performance.now(),schedule=(callback,delay)=>setTimeout(callback,delay),cancel=handle=>clearTimeout(handle)}={}){
  if(enabled===true&&(!(["intent","inbox"].includes(kind)&&typeof discover==="function"&&worker&&worker.kind===kind&&typeof worker.run==="function"&&typeof clock==="function"&&typeof schedule==="function"&&typeof cancel==="function")
    ||!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>10||!Number.isSafeInteger(budgetMs)||budgetMs<1||budgetMs>60000
    ||!Number.isSafeInteger(intervalMs)||intervalMs<100||intervalMs>3600000))throw fault("TASK8_PROVIDER_DISPATCH_CONFIGURATION_INVALID");
  let running=false,inFlight=null,controller=null,timer=null,generation=0,last=null;
  const status=()=>Object.freeze({enabled:enabled===true,kind,running,inFlight:inFlight!==null,scheduled:timer!==null,last,
    mode:"test",productionBillingEnabled:false,publicActivationApproved:false});
  const requireEnabled=()=>{if(enabled!==true)throw fault("TASK8_PROVIDER_DISPATCH_SCHEDULER_DISABLED");};
  function result(outcome,code,discoveredCount=0,attemptedCount=0,acknowledgedCount=0){return Object.freeze({kind,outcome,code,discoveredCount,attemptedCount,acknowledgedCount,
    mode:"test",productionBillingEnabled:false,publicActivationApproved:false});}
  function clockValue(){const value=clock();if(typeof value!=="number"||!Number.isFinite(value)||value<0||value>Number.MAX_SAFE_INTEGER)throw 0;return value;}
  async function pass(signal){
    let start;try{start=clockValue();}catch{return result("stopped","TASK8_PROVIDER_DISPATCH_CLOCK_INVALID");}
    let record;try{record=await discover(kind,batchSize);}catch{return result("stopped","TASK8_PROVIDER_DISPATCH_DISCOVERY_UNCONFIRMED");}
    let jobs;
    try{const {jobIds,kind:actualKind,mode,productionBillingEnabled}=record;if(actualKind!==kind||mode!=="test"||productionBillingEnabled!==false||!Array.isArray(jobIds))throw 0;
      const count=jobIds.length;if(count>batchSize)throw 0;jobs=[];
      for(let i=0;i<count;i++){const id=jobIds[i];if(typeof id!=="string"||!UUID.test(id))throw 0;const normalized=id.toLowerCase();if(jobs.includes(normalized))throw 0;jobs.push(normalized);}
    }catch{return result("stopped","TASK8_PROVIDER_DISPATCH_DISCOVERY_INVALID");}
    if(signal.aborted)return result("cancelled","TASK8_PROVIDER_DISPATCH_CANCELLED",jobs.length);
    let elapsed;try{const now=clockValue();if(now<start)throw 0;elapsed=Math.floor(now-start);}catch{return result("stopped","TASK8_PROVIDER_DISPATCH_CLOCK_INVALID",jobs.length);}
    const remaining=budgetMs-elapsed;
    if(remaining<1)return result("budget_exhausted","TASK8_PROVIDER_DISPATCH_BUDGET_EXHAUSTED",jobs.length);
    if(!jobs.length)return result("complete","TASK8_PROVIDER_DISPATCH_COMPLETE");
    let raw;try{raw=await worker.run({jobIds:Object.freeze(jobs),budgetMs:remaining,signal});}catch{return result("stopped","TASK8_PROVIDER_DISPATCH_WORK_UNCONFIRMED",jobs.length);}
    try{const {kind:actualKind,outcome,attemptedCount,acknowledgedCount,uniqueCount,unstartedCount,mode,productionBillingEnabled,publicActivationApproved}=raw;
      if(actualKind!==kind||mode!=="test"||productionBillingEnabled!==false||publicActivationApproved!==false||!OUTCOMES.has(outcome)||uniqueCount!==jobs.length
        ||![attemptedCount,acknowledgedCount,unstartedCount].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=jobs.length)
        ||acknowledgedCount>attemptedCount||attemptedCount+unstartedCount!==jobs.length
        ||outcome==="complete"&&(attemptedCount!==jobs.length||acknowledgedCount!==attemptedCount)
        ||outcome==="budget_exhausted"&&(unstartedCount===0||acknowledgedCount!==attemptedCount)
        ||outcome==="cancelled"&&(!signal.aborted||acknowledgedCount!==attemptedCount))throw 0;
      return result(outcome,outcome==="stopped"?"TASK8_PROVIDER_DISPATCH_WORK_UNCONFIRMED":outcome==="complete"?"TASK8_PROVIDER_DISPATCH_COMPLETE"
        :outcome==="cancelled"?"TASK8_PROVIDER_DISPATCH_CANCELLED":"TASK8_PROVIDER_DISPATCH_BUDGET_EXHAUSTED",jobs.length,attemptedCount,acknowledgedCount);
    }catch{return result("stopped","TASK8_PROVIDER_DISPATCH_WORK_INVALID",jobs.length);}
  }
  function launch(){
    if(inFlight)throw fault("TASK8_PROVIDER_DISPATCH_BUSY");
    const active=new AbortController();controller=active;
    const operation=Promise.resolve().then(()=>pass(active.signal)).catch(()=>result("stopped","TASK8_PROVIDER_DISPATCH_UNAVAILABLE"));
    const settled=operation.then(receipt=>{last=receipt;return receipt;}).finally(()=>{if(inFlight===settled){inFlight=null;controller=null;}});
    inFlight=settled;
    return settled;
  }
  function clearTimer(){if(timer!==null){const handle=timer;timer=null;try{cancel(handle);}catch{/* generation fences stale callbacks */}}}
  function arm(delay,epoch){
    if(!running||generation!==epoch)return;
    let installed=false,synchronous=false,fired=false;
    try{const callback=()=>{if(!installed){synchronous=true;return;}if(fired)return;fired=true;if(!running||generation!==epoch)return;timer=null;
      launch().then(receipt=>{if(!running||generation!==epoch)return;if(receipt.outcome==="stopped"){running=false;generation++;return;}arm(intervalMs,epoch);})
        .catch(()=>{running=false;generation++;clearTimer();});
    };timer=schedule(callback,delay);installed=true;if(synchronous||timer===null||timer===undefined)throw 0;
    }catch{running=false;generation++;clearTimer();last=result("stopped","TASK8_PROVIDER_DISPATCH_SCHEDULE_UNAVAILABLE");}
  }
  return Object.freeze({
    async runOnce(){requireEnabled();if(running)throw fault("TASK8_PROVIDER_DISPATCH_ALREADY_RUNNING");return launch();},
    start(){requireEnabled();if(running)return status();if(inFlight)throw fault("TASK8_PROVIDER_DISPATCH_BUSY");running=true;const epoch=++generation;arm(0,epoch);return status();},
    async stop(){running=false;generation++;clearTimer();controller?.abort();const current=inFlight;if(current)await current;return status();},
    status
  });
}
module.exports={createProviderDispatchScheduler};
