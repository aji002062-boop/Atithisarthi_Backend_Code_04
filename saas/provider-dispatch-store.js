"use strict";

// Explicit restricted transaction injection only. No credentials or pool load.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fault=code=>Object.assign(new Error(code),{code});
function createProviderDispatchStore(transaction){
 if(typeof transaction!=="function")throw fault("TASK8_PROVIDER_DISPATCH_STORE_UNAVAILABLE");
 return Object.freeze({async discover(kind,limit){
  if(!["intent","inbox"].includes(kind))throw fault("TASK8_PROVIDER_DISPATCH_KIND_INVALID");
  if(!Number.isSafeInteger(limit)||limit<1||limit>10)throw fault("TASK8_PROVIDER_DISPATCH_LIMIT_INVALID");
  const record=await transaction(async client=>(await client.query("SELECT saas_provider_dispatch_test.discover($1::text,$2::integer) AS result",[kind,limit])).rows?.[0]?.result??null);
  try{if(!record||typeof record!=="object"||Array.isArray(record)||Object.keys(record).sort().join(",")!=="jobIds,kind,mode,productionBillingEnabled")throw 0;
   const {jobIds,kind:actualKind,mode,productionBillingEnabled}=record;if(actualKind!==kind||mode!=="test"||productionBillingEnabled!==false||!Array.isArray(jobIds))throw 0;
   const count=jobIds.length;if(count>limit)throw 0;const ids=[];
   for(let n=0;n<count;n++){const id=jobIds[n];if(typeof id!=="string"||!UUID.test(id))throw 0;const normalized=id.toLowerCase();if(ids.includes(normalized))throw 0;ids.push(normalized);}
   return Object.freeze({kind,jobIds:Object.freeze(ids),mode:"test",productionBillingEnabled:false});
  }catch{throw fault("TASK8_PROVIDER_DISPATCH_RESULT_INVALID");}
 }});
}
module.exports={createProviderDispatchStore};
