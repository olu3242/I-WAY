import {createHash} from 'node:crypto';
import {OpsError} from '../domain/operations-errors.mjs';
import {canonicalBody,signFenceMessage,verifyFenceMessage,isFenceRequest,FENCE_MAX_BYTES} from './vendor/cybergents/fencing-protocol.mjs';
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const digest=value=>createHash('sha256').update(canonicalBody(value)).digest('hex');
export function validFencingEpoch(value){return typeof value==='string'&&/^[1-9][0-9]{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;}
export const fencingSignature=signFenceMessage;
export function fencingControlKeys(input){
 if(input===undefined||input===null||input==='')return null;
 let value=input;if(typeof input==='string'){try{value=JSON.parse(input)}catch{throw new Error('Invalid server fencing configuration');}}
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>50)throw new Error('Invalid server fencing configuration');
 const result=new Map();
 for(const [connectionId,key]of Object.entries(value)){
  if(!uuid(connectionId)||!key||typeof key!=='object'||Array.isArray(key)||typeof key.keyId!=='string'||! /^[A-Za-z0-9._-]{1,64}$/.test(key.keyId)||typeof key.secret!=='string'||Buffer.byteLength(key.secret)<32||Buffer.byteLength(key.secret)>512)throw new Error('Invalid server fencing configuration');
  result.set(connectionId,{keyId:key.keyId,secret:key.secret});
 }
 return result;
}
function validateRequest(body){
 if(!isFenceRequest(body))throw new OpsError(422,'CYBERGENTS_FENCE_REQUEST','Invalid fencing request.');
}
// Caller holds a verified connection-scoped control MAC. This function never accepts a local tenant target.
export function applyCybergentsFence(store,body){
 validateRequest(body);const hash=digest(body);
 return store.transaction(()=>{
  const previous=store.db.prepare('SELECT body_digest,ack FROM cybergents_fence_receipts WHERE request_id=?').get(body.requestId);
  if(previous&&previous.body_digest!==hash)throw new OpsError(409,'CYBERGENTS_FENCE_CONFLICT','Fencing request identity conflicts.');
  if(!previous&&store.db.prepare('SELECT 1 FROM cybergents_fence_receipts WHERE nonce=?').get(body.nonce))throw new OpsError(409,'CYBERGENTS_FENCE_REPLAY','Fencing nonce was already used.');
  const initial=previous?JSON.parse(previous.ack):null;
  const rows=store.db.prepare('SELECT * FROM cybergents_bindings WHERE connection_id=? AND agent_id=? ORDER BY tenant_id,actor_id').all(body.connectionId,body.agentId);
  if(!rows.length)throw new OpsError(409,'CYBERGENTS_FENCE_BINDING','No installed binding matches this control scope.');
  const bindings=[];
  for(const row of rows){
   if(!validFencingEpoch(row.enforcement_epoch))throw new OpsError(503,'CYBERGENTS_FENCE_STATE','Binding epoch is unavailable.');
   const epoch=BigInt(row.enforcement_epoch)>BigInt(body.epoch)?row.enforcement_epoch:body.epoch;
   store.db.prepare('UPDATE cybergents_bindings SET enforcement_epoch=?,fenced=1 WHERE tenant_id=? AND actor_id=?').run(epoch,row.tenant_id,row.actor_id);
   const invalidatedGrants=store.db.prepare('UPDATE cybergents_grants SET used=1 WHERE tenant_id=? AND actor_id=? AND used=0').run(row.tenant_id,row.actor_id).changes;
   if(row.fenced!==1||row.enforcement_epoch!==epoch||invalidatedGrants>0)store.audit({tenantId:row.tenant_id,id:'cybergents-fencing-control'},'security:fence',body.requestId,'success',{connectionId:body.connectionId,agentId:body.agentId,epoch,incidentRef:body.incidentRef,invalidatedGrants});
   const readback=store.db.prepare('SELECT enforcement_epoch,fenced FROM cybergents_bindings WHERE tenant_id=? AND actor_id=?').get(row.tenant_id,row.actor_id);
   if(readback.fenced!==1||BigInt(readback.enforcement_epoch)<BigInt(body.epoch))throw new OpsError(503,'CYBERGENTS_FENCE_STATE','Durable fencing readback failed.');
   const auditSequence=store.db.prepare('SELECT max(sequence) n FROM audit WHERE tenant_id=?').get(row.tenant_id).n;
   const prior=initial?.bindings.find(binding=>binding.tenantId===row.tenant_id&&binding.actorId===row.actor_id);
   bindings.push({tenantId:row.tenant_id,actorId:row.actor_id,epoch:readback.enforcement_epoch,held:true,invalidatedGrants:(prior?.invalidatedGrants??0)+invalidatedGrants,auditSequence});
  }
  const ack={contract:3,requestId:body.requestId,nonce:body.nonce,connectionId:body.connectionId,agentId:body.agentId,epoch:body.epoch,held:true,status:'fenced',bindings,observedAt:new Date().toISOString()};
  if(!previous)store.db.prepare('INSERT INTO cybergents_fence_receipts(request_id,nonce,body_digest,ack) VALUES(?,?,?,?)').run(body.requestId,body.nonce,hash,JSON.stringify(ack));
  return ack;
 });
}
export async function handleCybergentsFence(req,res,store,keys){
 if(req.method!=='POST')throw new OpsError(405,'METHOD','Method not allowed.');
 if(!keys?.size)throw new OpsError(503,'CYBERGENTS_FENCE_UNAVAILABLE','Fencing control is not configured.');
 if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new OpsError(415,'JSON','JSON required.');
 const parts=[];let length=0;for await(const part of req){length+=part.length;if(length>FENCE_MAX_BYTES)throw new OpsError(413,'SIZE','Fencing request is too large.');parts.push(part);}
 let body;try{body=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{throw new OpsError(400,'JSON','Invalid JSON.');}
 validateRequest(body);
 const key=keys.get(body.connectionId),keyId=req.headers['cg-fence-key-id'],timestamp=req.headers['cg-fence-timestamp'],signature=req.headers['cg-fence-signature'];
 if(!key||typeof keyId!=='string'||keyId!==key.keyId||typeof timestamp!=='string'||typeof signature!=='string'||!verifyFenceMessage('CG-FENCE/3',keyId,key.secret,timestamp,signature,body))throw new OpsError(401,'CYBERGENTS_FENCE_AUTH','Fencing authentication required.');
 const ack=applyCybergentsFence(store,body),observed=String(Math.floor(Date.now()/1000));
 res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','cg-fence-key-id':keyId,'cg-fence-timestamp':observed,'cg-fence-signature':fencingSignature('CG-FENCE-ACK/3',keyId,key.secret,observed,ack)});res.end(JSON.stringify(ack));
}
