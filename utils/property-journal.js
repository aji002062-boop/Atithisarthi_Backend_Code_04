"use strict";
const {z}=require("zod");
const {scope,check,parse,minor,hash,lock}=require("./pos-cashier");
const id=z.string().uuid(), name=z.string().trim().min(1).max(90);
const memo=z.string().trim().max(180).default("");
const qty=z.number().int().min(0).max(1000000000);
const methods=z.enum(["cash","upi","card","bank"]);
const party={name,contact:z.string().trim().max(70).default("")};
const entries={
  stock:{name,unit:z.enum(["kg","g","L","ml","pc","pack"]),opening:qty,cost:minor.positive(),low:qty},
  recipe:{code:name,lines:z.array(z.object({stock:id,qty:qty.positive()}).strict()).max(40)},
  supplier:party,customer:{...party,limit:minor},
  purchase:{supplier:id,stock:id,qty:qty.positive(),amount:minor.positive(),ref:name},
  return:{purchase:id,qty:qty.positive()},
  waste:{stock:id,qty:qty.positive(),note:name},
  count:{stock:id,actual:qty,note:name},
  supplierPayment:{supplier:id,amount:minor.positive(),method:methods,ref:name},
  credit:{customer:id,amount:minor.positive(),ref:name},
  recovery:{customer:id,amount:minor.positive(),method:methods,ref:name},
  float:{amount:minor.positive(),note:name},
  expense:{category:name,amount:minor.positive(),method:z.enum([...methods.options,"petty"]),note:name},
  void:{entry:id,note:name},
  edit:{entry:id,name,low:qty.optional(),limit:minor.optional(),contact:memo.optional()},
  move:{from:name,to:name,source:z.string().regex(/^\d{1,18}$/),target:z.string().regex(/^\d{1,18}$/).nullable(),stamp:z.string().length(64)},
  split:{order:z.string().regex(/^[1-9]\d{0,17}$/),family:z.boolean(),stamp:z.string().length(64),
    guests:z.array(z.object({name,items:z.array(z.number().int().min(0).max(10000)).min(1).max(300)}).strict()).min(2).max(25)}
};
const schema=z.discriminatedUnion("kind",Object.entries(entries).map(([kind,shape])=>
  z.object({kind:z.literal(kind),id,...shape}).strict()));
const readInput=input=>parse(schema,input);
async function post(db,ctx,input,prepare) {
  await lock(db,ctx.keys);
  const fingerprint=hash([ctx.actor,input]);
  const args=[...ctx.keys,input.id];
  const prior=(await db.query(`select request_hash,details from public.property_operations
    where ${scope} and id=$4`,args)).rows[0];
  if(prior) {
    check(prior.request_hash===fingerprint,"That reference was already used. Refresh first.");
    return {saved:prior.details,replay:true};
  }
  const {id,kind,...values}=input;
  const {subject,details}=await prepare(values);
  await db.query(`insert into public.property_operations
    (tenant_id,property_id,hotel_slug,id,actor_id,actor_name,kind,subject,request_hash,details)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [...args,ctx.actor,ctx.name||"Staff",kind,subject||id,fingerprint,details]);
  return {saved:details};
}
module.exports={readInput,post};
