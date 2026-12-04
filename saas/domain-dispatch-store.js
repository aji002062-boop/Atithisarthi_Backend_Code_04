"use strict";

// Explicit restricted transaction only; importing creates no pool or connection.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fault=code=>Object.assign(new Error(code),{code});
function createDomainDispatchStore(transaction){
  if(typeof transaction!=="function")throw fault("TASK8_DOMAIN_DISPATCH_STORE_UNAVAILABLE");
  return Object.freeze({async discover(limit){
    if(!Number.isSafeInteger(limit)||limit<1||limit>10)throw fault("TASK8_DOMAIN_DISPATCH_LIMIT_INVALID");
    const record=await transaction(async client=>(await client.query("SELECT saas_domain_dispatch_test.discover($1::integer) AS result",[limit])).rows?.[0]?.result??null);
    try{
      if(!record||typeof record!=="object"||Array.isArray(record)||Object.keys(record).sort().join(",")!=="jobIds,mode,publicActivationApproved")throw 0;
      const {jobIds,mode,publicActivationApproved}=record;
      if(mode!=="test"||publicActivationApproved!==false||!Array.isArray(jobIds))throw 0;
      const count=jobIds.length;if(!Number.isSafeInteger(count)||count<0||count>limit)throw 0;
      const ids=[];
      for(let i=0;i<count;i++){const id=jobIds[i];if(typeof id!=="string"||!UUID.test(id))throw 0;const normalized=id.toLowerCase();if(ids.includes(normalized))throw 0;ids.push(normalized);}
      return Object.freeze({jobIds:Object.freeze(ids),mode:"test",publicActivationApproved:false});
    }catch{throw fault("TASK8_DOMAIN_DISPATCH_RESULT_INVALID");}
  }});
}
module.exports={createDomainDispatchStore};
