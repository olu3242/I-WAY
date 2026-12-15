import {OpsError} from '../domain/operations-errors.mjs';
import {controlDigest,controlHeaders,isRecoveryRequest,recoveryBindingsDigest,verifyControl,OPERATIONS_MAX_BYTES} from './vendor/cybergents/operations-protocol.mjs';
const guards=new WeakMap();
const sqliteReleaseGuard=state=>()=>state.active?1:0;
/** SQL cannot clear a hold without this module's verified release transaction. */
export function installRecoveryGuard(db){
 if(guards.has(db))return;
 const state={active:false};guards.set(db,state);db.function('cybergents_reviewed_release',sqliteReleaseGuard(state));
 db.exec(`CREATE TABLE IF NOT EXISTS cybergents_recovery_receipts(request_id TEXT PRIMARY KEY,nonce TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,ack TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS cybergents_recovery_no_update BEFORE UPDATE ON cybergents_recovery_receipts BEGIN SELECT RAISE(ABORT,'Recovery receipt is append only');END;
 CREATE TRIGGER IF NOT EXISTS cybergents_recovery_no_delete BEFORE DELETE ON cybergents_recovery_receipts BEGIN SELECT RAISE(ABORT,'Recovery receipt is append only');END;`);
}
function configuration(input,fencingKeys){
 if(input===undefined||input===null||input==='')return new Map();
 try{
  const raw=typeof input==='string'?JSON.parse(input):input;
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length>50)throw Error();
  const result=new Map();
  for(const [connectionId,key]of Object.entries(raw)){
   if(!/^[a-f0-9-]{36}$/i.test(connectionId)||!key||typeof key!=='object'||!/^[-A-Za-z0-9._]{1,64}$/.test(key.keyId)
    ||typeof key.secret!=='string'||Buffer.byteLength(key.secret)<32||Buffer.byteLength(key.secret)>512||!/^[a-f0-9-]{36}$/i.test(key.workspaceId))throw Error();
   if(fencingKeys?.get(connectionId)?.secret===key.secret)throw Error();
   result.set(connectionId,{keyId:key.keyId,secret:key.secret,workspaceId:key.workspaceId});
  }
  return result;
 }catch{throw Error('Invalid server recovery configuration');}
}
function apply(store,body){
 return store.transaction(()=>{
  const digest=controlDigest(body),prior=store.db.prepare('SELECT * FROM cybergents_recovery_receipts WHERE request_id=? OR nonce=?').get(body.requestId,body.nonce);
  if(prior&&(prior.request_id!==body.requestId||prior.digest!==digest))throw new OpsError(409,'RECOVERY_REPLAY','Conflicting recovery replay.');
  let rows=store.db.prepare('SELECT * FROM cybergents_bindings WHERE connection_id=? AND agent_id=? ORDER BY tenant_id,actor_id').all(body.connectionId,body.agentId);
  if(!rows.length)throw new OpsError(409,'RECOVERY_BINDING','Installed recovery binding required.');
  // A restored tenant starts suspended. Quarantine every sibling before any one
  // reviewed binding can resume; changing tenant mode must never revive siblings.
  for(const tenantId of new Set(rows.map(row=>row.tenant_id))){
   if(store.db.prepare('SELECT mode FROM cybergents_tenants WHERE tenant_id=?').get(tenantId)?.mode==='suspended'){
    for(const row of store.db.prepare('SELECT * FROM cybergents_bindings WHERE tenant_id=? AND fenced=0').all(tenantId)){
     if(BigInt(row.enforcement_epoch)>=9223372036854775807n)throw new OpsError(503,'RECOVERY_EPOCH','Epoch exhausted.');
     store.db.prepare('UPDATE cybergents_bindings SET enforcement_epoch=?,fenced=1 WHERE tenant_id=? AND actor_id=?').run(String(BigInt(row.enforcement_epoch)+1n),tenantId,row.actor_id);
    }
    store.db.prepare('UPDATE cybergents_grants SET used=1 WHERE tenant_id=? AND used=0').run(tenantId);
   }
  }
  rows=store.db.prepare('SELECT * FROM cybergents_bindings WHERE connection_id=? AND agent_id=? ORDER BY tenant_id,actor_id').all(body.connectionId,body.agentId);
  if(body.action==='inspect'){
   if(rows.some(row=>row.fenced!==1))throw new OpsError(409,'RECOVERY_HOLD','A durable hold is required for inspection.');
  }else{
   if(recoveryBindingsDigest(rows.map(row=>({tenantId:row.tenant_id,actorId:row.actor_id,generation:row.recovery_generation})))!==body.bindingsDigest)throw new OpsError(409,'RECOVERY_BINDINGS','Inspected binding set or receiver generation changed.');
   if(Date.parse(body.approvedUntil)<=Date.now()||Date.parse(body.approvedUntil)>Date.now()+600000)throw new OpsError(403,'RECOVERY_EXPIRED','Current reviewed authorization required.');
   if(prior){
    if(rows.some(row=>row.fenced!==0||row.enforcement_epoch!==body.epoch||row.fingerprint!==body.fingerprint))throw new OpsError(409,'RECOVERY_CHANGED','Recovery was superseded by another control event.');
   }else{
    if(rows.some(row=>row.fenced!==1||row.enforcement_epoch!==body.expectedEpoch))throw new OpsError(409,'RECOVERY_STALE','Inspected binding epoch changed.');
    guards.get(store.db).active=true;
    try{
     for(const row of rows){
      store.db.prepare('UPDATE cybergents_grants SET used=1 WHERE tenant_id=? AND actor_id=? AND used=0').run(row.tenant_id,row.actor_id);
      store.db.prepare('UPDATE cybergents_bindings SET enforcement_epoch=?,fenced=0,fingerprint=?,assignment_id=NULL,assignment_revision=NULL,assignment_run_id=NULL,deployment_id=NULL WHERE tenant_id=? AND actor_id=?')
       .run(body.epoch,body.fingerprint,row.tenant_id,row.actor_id);
      store.db.prepare("UPDATE cybergents_tenants SET mode='enforced' WHERE tenant_id=?").run(row.tenant_id);
      store.audit({tenantId:row.tenant_id,id:'cybergents-recovery-control'},'security:reviewed_recovery',body.requestId,'success',{connectionId:body.connectionId,agentId:body.agentId,epoch:body.epoch,proposalHash:body.proposalHash,oldAuthority:'invalidated'});
     }
    }finally{guards.get(store.db).active=false;}
   }
  }
  const current=store.db.prepare('SELECT tenant_id,actor_id,enforcement_epoch,fenced,recovery_generation FROM cybergents_bindings WHERE connection_id=? AND agent_id=? ORDER BY tenant_id,actor_id').all(body.connectionId,body.agentId);
  const ack={protocol:1,kind:'recovery',action:body.action,requestId:body.requestId,nonce:body.nonce,workspaceId:body.workspaceId,connectionId:body.connectionId,agentId:body.agentId,proposalHash:body.proposalHash,observedAt:new Date().toISOString(),bindings:current.map(row=>({tenantId:row.tenant_id,actorId:row.actor_id,generation:row.recovery_generation,epoch:row.enforcement_epoch,held:row.fenced===1}))};
  if(body.action==='release'&&!prior)store.db.prepare('INSERT INTO cybergents_recovery_receipts VALUES(?,?,?,?)').run(body.requestId,body.nonce,digest,JSON.stringify(ack));
  return ack;
 });
}
/** Returns the only release entry point. Targets and keys come from server configuration. */
export function recoveryHandler(input,fencingKeys){
 const keys=configuration(input,fencingKeys);
 return async(req,res,store)=>{
  if(req.method!=='POST')throw new OpsError(405,'METHOD','Method not allowed.');
  if(!keys.size)throw new OpsError(503,'RECOVERY_UNAVAILABLE','Reviewed recovery control is not configured.');
  if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new OpsError(415,'JSON','JSON required.');
  const chunks=[];let size=0;for await(const part of req){size+=part.length;if(size>OPERATIONS_MAX_BYTES)throw new OpsError(413,'SIZE','Recovery request too large.');chunks.push(part);}
  let body;try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new OpsError(400,'JSON','Invalid JSON.');}
  if(!isRecoveryRequest(body))throw new OpsError(422,'RECOVERY_REQUEST','Invalid recovery request.');
  const key=keys.get(body.connectionId);
  if(!key||key.workspaceId!==body.workspaceId||req.headers['cg-control-key-id']!==key.keyId||!verifyControl('CG-RECOVERY/1',key.keyId,key.secret,req.headers['cg-control-timestamp'],req.headers['cg-control-signature'],body))throw new OpsError(401,'RECOVERY_AUTH','Recovery authentication required.');
  const ack=apply(store,body);res.writeHead(200,{...controlHeaders('CG-RECOVERY-ACK/1',key.keyId,key.secret,ack),'cache-control':'no-store'});res.end(JSON.stringify(ack));
 };
}
