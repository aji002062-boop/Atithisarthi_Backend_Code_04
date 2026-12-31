"use strict";

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const OTP = require("otpauth");
const QR = require("qrcode");
const {z} = require("zod");

const requestSchema = z.object({
  action:z.enum(["stage","activate","password","codes","disable","revoke","others"]),
  password:z.string().min(8).max(256),
  newPassword:z.string().min(12).max(72).optional(),
  code:z.string().max(40).optional(),
  ref:z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

function key(root,id,purpose) {
  if (!root || Buffer.byteLength(root)<32) throw new Error("Founder security key unavailable");
  return crypto.hkdfSync("sha256",Buffer.from(root),Buffer.from("servehotels/founder/v1/"+id),Buffer.from(purpose),32);
}
function seal(secret,root,id) {
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv("aes-256-gcm",key(root,id,"seed"),iv);
  return Buffer.concat([iv,cipher.update(secret,"ascii"),cipher.final(),cipher.getAuthTag()]).toString("base64url");
}
function open(value,root,id) {
  const b=Buffer.from(value,"base64url");
  const decipher=crypto.createDecipheriv("aes-256-gcm",key(root,id,"seed"),b.subarray(0,12));
  decipher.setAuthTag(b.subarray(-16));
  return Buffer.concat([decipher.update(b.subarray(12,-16)),decipher.final()]).toString("ascii");
}
function digest(value,root,id) {
  return crypto.createHmac("sha256",key(root,id,"recovery")).update(value).digest("hex");
}
function totp(secret,label) {
  return new OTP.TOTP({issuer:"ServeHotels",label,secret,algorithm:"SHA1",digits:6,period:30});
}
const problem=(code,status=400)=>Object.assign(new Error(code),{code,status});
function checkPassword(next,old,email) {
  return typeof next==="string" && next.trim().length>=12 && Buffer.byteLength(next)<=72 &&
    next!==old && next.toLowerCase()!==email.toLowerCase() && !/(.)\1{6}|password|qwerty|123456|servehotels|administrator/i.test(next);
}

function createSecurity({transaction=require("../utils/tenant-database").withAuthTransaction,
  sessions=require("../utils/auth-session"),root=require("../config/env").env.refreshTokenHmacSecret}={}) {
  function execute({id,sid=null,version=null,hash=null,action,code="",nextHash,ref,email},issue) {
    return transaction(async client=>{
      async function step(op,payload={}) {
        const value=(await client.query("select founder_private.security($1,$2,$3,$4,$5,$6::jsonb) as result",
          [id,sid,version,hash,op,JSON.stringify(payload)])).rows[0]?.result;
        if (!value) throw problem("TASK8_SECURITY_UNAVAILABLE",503);
        return value;
      }
      if (action==="status") return step("status");
      const state=await step("inspect");
      if(state.blocked)return state;
      if(action==="stage"){
        if(state.secret)throw problem("TASK8_FACTOR_CHANGED",409);
        const secret=new OTP.Secret({size:20}).base32;
        const saved=await step("stage",{pending:seal(secret,root,id)});
        if(!saved.ok)return saved;
        return {setup:secret};
      }
      const encrypted=action==="activate"?state.pending:state.secret;
      if (!encrypted && ["activate","disable","codes"].includes(action)) throw problem("TASK8_FACTOR_CHANGED",409);
      const payload={ref,hash:nextHash};
      if(encrypted){
        const normalized=code.toUpperCase().replace(/[\s-]/g,"");
        if(!normalized)return {required:true};
        if(action!=="activate" && /^[A-F0-9]{24}$/.test(normalized)) {
          payload.recovery=digest(normalized,root,id);
        }else{
          if(!/^\d{6}$/.test(normalized))return step("fail");
          const timestamp=Date.now();
          const delta=totp(open(encrypted,root,id),email).validate({token:normalized,timestamp,window:1});
          if(delta===null)return step("fail");
          payload.step=Math.floor(timestamp/30000)+delta;
        }
      }
      let codes;
      if(["activate","codes"].includes(action)) {
        codes=Array.from({length:10},()=>crypto.randomBytes(12).toString("hex").toUpperCase());
        payload.codes=codes.map(value=>digest(value,root,id));
      }
      const result=await step(action,payload);
      if(!result.ok)return result;
      if(issue) return {session:await issue(work=>work(client))};
      if(codes)result.codes=codes.map(c=>c.match(/.{4}/g).join("-"));
      return result;
    },{readOnly:false});
  }
  async function account(req,raw) {
    const {principal_id:id,email}=req.authPrincipal;
    const {session_id:sid,version}=req.authSession;
    if(!raw)return execute({id,sid,version,action:"status"});
    const {action,password,newPassword,code,ref}=requestSchema.parse(raw);
    if(action==="revoke"&&!ref)throw problem("TASK8_INPUT_INVALID");
    const user=await sessions.getAdminLoginPrincipal(email);
    if(!user||String(user.principal_id)!==String(id)||!await bcrypt.compare(password,user.password_hash))
      throw problem("TASK8_REAUTHENTICATION_FAILED",401);
    if(action==="password"&&(!checkPassword(newPassword,password,email)||await bcrypt.compare(newPassword,user.password_hash)))
      throw problem("TASK8_PASSWORD_WEAK");
    const nextHash=action==="password"?await bcrypt.hash(newPassword,12):undefined;
    const result=await execute({id,email,sid,version,hash:user.password_hash,action,code,nextHash,ref});
    if(result.required||result.invalid)throw problem("TASK8_FACTOR_REJECTED",403);
    if(result.blocked)throw problem("TASK8_FACTOR_THROTTLED",429);
    if(result.setup)result.qr=await QR.toDataURL(totp(result.setup,email).toString(),{width:248,margin:3});
    return result;
  }
  return {account,login:(user,code,issue)=>execute({id:user.id,email:user.email,hash:user.password_hash,code,action:"login"},issue)};
}
module.exports={createSecurity,checkPassword};
