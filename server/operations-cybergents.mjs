import {createHash,randomUUID} from 'node:crypto';
import {OpsError,fields} from '../domain/operations-errors.mjs';
import {CybergentsAdapter} from './vendor/cybergents/cybergents-adapter.mjs';
import {iwayLoadAssignmentProposal} from './vendor/cybergents/iway-load-assignment.mjs';
import {AuthenticatedTelemetryConnector} from './vendor/cybergents/installation.mjs';
import {validFencingEpoch} from './operations-cybergents-fencing.mjs';
import {installRecoveryGuard} from './operations-cybergents-recovery.mjs';
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>[k,canonical(v[k])])):v;
const digest=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
function snapshot(value){const copy=JSON.parse(JSON.stringify(value));const freeze=v=>{if(v&&typeof v==='object'){for(const child of Object.values(v))freeze(child);Object.freeze(v)}};freeze(copy);return copy;}
export const cybergentsSQL=`
 CREATE TABLE IF NOT EXISTS cybergents_bindings(tenant_id TEXT NOT NULL REFERENCES tenants(id),actor_id TEXT NOT NULL REFERENCES users(id),connection_id TEXT NOT NULL,agent_id TEXT NOT NULL,fingerprint TEXT NOT NULL,assignment_id TEXT,assignment_revision INTEGER,assignment_run_id TEXT,deployment_id TEXT,PRIMARY KEY(tenant_id,actor_id));
 CREATE TABLE IF NOT EXISTS cybergents_tenants(tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),mode TEXT NOT NULL CHECK(mode IN ('enforced','suspended')));
 CREATE TABLE IF NOT EXISTS cybergents_grants(attempt_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,actor_id TEXT NOT NULL,command_digest TEXT NOT NULL,valid_until INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0 CHECK(used IN(0,1)));
 CREATE TABLE IF NOT EXISTS cybergents_receipts(attempt_id TEXT PRIMARY KEY REFERENCES cybergents_grants(attempt_id),tenant_id TEXT NOT NULL,actor_id TEXT NOT NULL,command_key TEXT NOT NULL,receipt TEXT NOT NULL,UNIQUE(tenant_id,actor_id,command_key));
 CREATE TABLE IF NOT EXISTS cybergents_outcomes(attempt_id TEXT PRIMARY KEY REFERENCES cybergents_grants(attempt_id),tenant_id TEXT NOT NULL,request_ref TEXT NOT NULL,binding_hash TEXT NOT NULL,reported INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS cybergents_admissions(attempt_id TEXT PRIMARY KEY REFERENCES cybergents_grants(attempt_id),epoch TEXT NOT NULL,admission_id TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS cybergents_fence_receipts(request_id TEXT PRIMARY KEY,nonce TEXT NOT NULL UNIQUE,body_digest TEXT NOT NULL,ack TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS cybergents_admissions_no_update BEFORE UPDATE ON cybergents_admissions BEGIN SELECT RAISE(ABORT,'Admission is append only'); END;
 CREATE TRIGGER IF NOT EXISTS cybergents_admissions_no_delete BEFORE DELETE ON cybergents_admissions BEGIN SELECT RAISE(ABORT,'Admission is append only'); END;
 CREATE TRIGGER IF NOT EXISTS cybergents_fence_receipts_no_update BEFORE UPDATE ON cybergents_fence_receipts BEGIN SELECT RAISE(ABORT,'Fencing receipt is append only'); END;
 CREATE TRIGGER IF NOT EXISTS cybergents_fence_receipts_no_delete BEFORE DELETE ON cybergents_fence_receipts BEGIN SELECT RAISE(ABORT,'Fencing receipt is append only'); END;
 CREATE TRIGGER IF NOT EXISTS cybergents_receipts_no_update BEFORE UPDATE ON cybergents_receipts BEGIN SELECT RAISE(ABORT,'Receipt is append only'); END;
 CREATE TRIGGER IF NOT EXISTS cybergents_receipts_no_delete BEFORE DELETE ON cybergents_receipts BEGIN SELECT RAISE(ABORT,'Receipt is append only'); END;
`;
// Installation is a trusted server operation; neither client commands nor agent input can install a binding.
export function upgradeCybergentsBindings(db){
 installRecoveryGuard(db);
 const names=new Set(db.prepare('PRAGMA table_info(cybergents_bindings)').all().map(c=>c.name));
 for(const [name,type]of [['assignment_id','TEXT'],['assignment_revision','INTEGER'],['assignment_run_id','TEXT'],['deployment_id','TEXT'],['enforcement_epoch',"TEXT NOT NULL DEFAULT '1'"],['fenced','INTEGER NOT NULL DEFAULT 0']])if(!names.has(name))db.exec('ALTER TABLE cybergents_bindings ADD COLUMN '+name+' '+type);
 if(!names.has('recovery_generation'))db.exec('ALTER TABLE cybergents_bindings ADD COLUMN recovery_generation TEXT');
 // A fresh nonrollback receiver generation invalidates every pre-reopen release,
 // even when a restored archive happens to contain the same historical epoch.
 db.prepare('UPDATE cybergents_bindings SET recovery_generation=?').run(randomUUID());
 db.exec(`DROP TRIGGER IF EXISTS cybergents_epoch_monotonic; CREATE TRIGGER cybergents_epoch_monotonic BEFORE UPDATE OF enforcement_epoch,fenced ON cybergents_bindings WHEN
  typeof(NEW.enforcement_epoch)<>'text' OR length(NEW.enforcement_epoch)>19 OR NEW.enforcement_epoch GLOB '*[^0-9]*' OR substr(NEW.enforcement_epoch,1,1)='0' OR NEW.enforcement_epoch='' OR (length(NEW.enforcement_epoch)=19 AND NEW.enforcement_epoch>'9223372036854775807') OR
  length(NEW.enforcement_epoch)<length(OLD.enforcement_epoch) OR (length(NEW.enforcement_epoch)=length(OLD.enforcement_epoch) AND NEW.enforcement_epoch<OLD.enforcement_epoch) OR NEW.fenced NOT IN(0,1) OR (OLD.fenced=1 AND NEW.fenced<>1 AND (cybergents_reviewed_release()<>1 OR NEW.enforcement_epoch=OLD.enforcement_epoch))
  BEGIN SELECT RAISE(ABORT,'Fencing authority cannot be lowered or cleared'); END;`);
 // A pre-contract-3 local claim lacks a one-use final-admission proof. Preserve its history, never revive it.
 db.prepare('UPDATE cybergents_grants SET used=1 WHERE used=0 AND NOT EXISTS(SELECT 1 FROM cybergents_admissions a WHERE a.attempt_id=cybergents_grants.attempt_id)').run();
}
export function installCybergents(store,{tenantId,actorId,connectionId,agentId,fingerprint,governance}){
 const actor=store.principal(actorId);
 if(!actor?.active||actor.tenantId!==tenantId||!connectionId||!agentId||!fingerprint)throw new OpsError(422,'CYBERGENTS_CONFIG','Invalid tenant-bound connector identity.');
 store.transaction(()=>{
  if(store.db.prepare('SELECT mode FROM cybergents_tenants WHERE tenant_id=?').get(tenantId)?.mode==='suspended')throw new OpsError(503,'CYBERGENTS_SUSPENDED','Protected assignment is suspended; reviewed recovery is required before installation.');
  if(store.db.prepare('SELECT fenced FROM cybergents_bindings WHERE tenant_id=? AND actor_id=?').get(tenantId,actorId)?.fenced===1)throw new OpsError(503,'CYBERGENTS_FENCED','Binding is fenced; reviewed coordinated recovery is required.');
  store.db.prepare("INSERT INTO cybergents_tenants VALUES(?,'enforced') ON CONFLICT(tenant_id) DO UPDATE SET mode='enforced'").run(tenantId);
  store.db.prepare('INSERT INTO cybergents_bindings(tenant_id,actor_id,connection_id,agent_id,fingerprint,assignment_id,assignment_revision,assignment_run_id,deployment_id,recovery_generation) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,actor_id) DO UPDATE SET connection_id=excluded.connection_id,agent_id=excluded.agent_id,fingerprint=excluded.fingerprint,assignment_id=excluded.assignment_id,assignment_revision=excluded.assignment_revision,assignment_run_id=excluded.assignment_run_id,deployment_id=excluded.deployment_id,recovery_generation=excluded.recovery_generation').run(tenantId,actorId,connectionId,agentId,fingerprint,governance?.assignmentId??null,governance?.assignmentRevision??null,governance?.assignmentRunId??null,governance?.deploymentId??null,randomUUID());
 });
}
export function requireCybergentsGrant(store,actor,command){
 const now=Date.now();
 if(command.action!=='load:assign')return null;
 const configured=store.db.prepare('SELECT mode FROM cybergents_tenants WHERE tenant_id=?').get(actor.tenantId);
 if(!configured)return null;
 if(configured.mode!=='enforced')throw new OpsError(503,'CYBERGENTS_SUSPENDED','Protected assignment is suspended.');
 const binding=store.db.prepare('SELECT enforcement_epoch,fenced FROM cybergents_bindings WHERE tenant_id=? AND actor_id=?').get(actor.tenantId,actor.id);
 if(binding?.fenced===1)throw new OpsError(403,'CYBERGENTS_FENCED','Protected binding is fenced.');
 if(!binding||!validFencingEpoch(binding.enforcement_epoch))throw new OpsError(403,'CYBERGENTS_REQUIRED','Current binding authority is required.');
 const grant=store.db.prepare('SELECT g.* FROM cybergents_grants g JOIN cybergents_admissions a ON a.attempt_id=g.attempt_id WHERE g.tenant_id=? AND g.actor_id=? AND g.command_digest=? AND g.used=0 AND g.valid_until>? AND a.epoch=?').get(actor.tenantId,actor.id,digest(command),now,binding.enforcement_epoch);
 if(!grant)throw new OpsError(403,'CYBERGENTS_REQUIRED','A fresh one-use security authorization is required.');
 const consumed=store.db.prepare('UPDATE cybergents_grants SET used=1 WHERE attempt_id=? AND used=0 AND valid_until>?').run(grant.attempt_id,now);
 if(consumed.changes!==1)throw new OpsError(409,'CYBERGENTS_REPLAY','Execution authorization was consumed.');
 return grant.attempt_id;
}
export function persistCybergentsReceipt(store,actor,command,attemptId,result){
 if(!attemptId)return;
 const persisted=store.get('load',result.id,actor.tenantId);
 const audit=store.db.prepare("SELECT id,sequence FROM audit WHERE tenant_id=? AND resource_id=? AND action='load:assign' AND outcome='success' ORDER BY sequence DESC LIMIT 1").get(actor.tenantId,persisted.id);
 if(!audit||persisted.driverId!==command.payload.driverId||persisted.vehicleId!==command.payload.vehicleId||persisted.version!==result.version)throw new OpsError(503,'CYBERGENTS_RECEIPT','Authoritative assignment outcome is unavailable.');
 const receipt={receipt_id:audit.id,attempt_id:attemptId,load_id:persisted.id,driver_id:persisted.driverId,vehicle_id:persisted.vehicleId,version:persisted.version,status:persisted.status,audit_sequence:audit.sequence};
 store.db.prepare('INSERT INTO cybergents_receipts VALUES(?,?,?,?,?)').run(attemptId,actor.tenantId,actor.id,command.idempotencyKey,JSON.stringify(receipt));
}
export function lookupCybergentsReceipt(store,tenantId,actorId,key){
 const row=store.db.prepare('SELECT receipt FROM cybergents_receipts WHERE tenant_id=? AND actor_id=? AND command_key=?').get(tenantId,actorId,key);
 return row?JSON.parse(row.receipt):null;
}
export function createCybergentsConnector({baseUrl,decisionsKey,outcomesKey,discoveryKey,transport=fetch}){
 const adapter=new CybergentsAdapter(baseUrl,decisionsKey,outcomesKey,transport);
 return {async reconcileOutcomes(store,limit=10){
  if(!Number.isInteger(limit)||limit<1||limit>50)throw new Error('Invalid reconciliation bound');
  const pending=store.db.prepare('SELECT o.*,g.used,g.valid_until,r.receipt FROM cybergents_outcomes o JOIN cybergents_grants g ON g.attempt_id=o.attempt_id LEFT JOIN cybergents_receipts r ON r.attempt_id=o.attempt_id WHERE o.reported=0 AND o.attempts<5 AND o.next_attempt_at<=? AND (g.used=1 OR g.valid_until<=?) LIMIT ?').all(Date.now(),Date.now(),limit);
  let reported=0;
  for(const row of pending){
   try{
    const receipt=row.receipt?JSON.parse(row.receipt):null;
    if(!await adapter.reportOutcome({ref:row.request_ref,bindingHash:row.binding_hash},!!receipt,receipt,row.attempt_id))throw new Error('deferred');
    store.db.prepare('UPDATE cybergents_outcomes SET reported=1 WHERE attempt_id=?').run(row.attempt_id);reported++;
   }catch{store.db.prepare('UPDATE cybergents_outcomes SET attempts=attempts+1,next_attempt_at=? WHERE attempt_id=?').run(Date.now()+Math.min(900000,30000*2**row.attempts),row.attempt_id);}
  }
  return {reported,pending:store.db.prepare('SELECT count(*) n FROM cybergents_outcomes WHERE reported=0 AND attempts<5').get().n,failed:store.db.prepare('SELECT count(*) n FROM cybergents_outcomes WHERE reported=0 AND attempts>=5').get().n};
 },async publishTelemetry(store){
  if(!discoveryKey)return {published:0,configured:false};
  const bindings=store.db.prepare("SELECT b.* FROM cybergents_bindings b JOIN cybergents_tenants t ON t.tenant_id=b.tenant_id WHERE t.mode='enforced' LIMIT 50").all();
  let published=0;
  for(const binding of bindings){
   const actor=store.principal(binding.actor_id);if(!actor?.active||actor.tenantId!==binding.tenant_id)continue;
   const telemetry=new AuthenticatedTelemetryConnector(baseUrl,binding.connection_id,discoveryKey,transport);
   const response=await telemetry.observe({stableId:binding.agent_id,name:'I-WAY bound workload',origin:'internal',owner:actor.id,permissions:actor.permissions,tools:['load.assign'],confidence:'high',observedAt:new Date(Math.floor(Date.now()/300000)*300000).toISOString()},'iway-'+binding.agent_id+'-'+Math.floor(Date.now()/300000));
   if(!response.accepted)throw new OpsError(503,'CYBERGENTS_TELEMETRY','Security telemetry was not accepted.');published++;
  }
  return {published,configured:true};
 },async execute(operations,actorId,command){
  command=snapshot(command);
  const actor=operations.actor(actorId),store=operations.store;
  fields(command,['action','resourceId','expectedVersion','idempotencyKey','payload']);
  if(command.action!=='load:assign'||!store.db.prepare('SELECT 1 FROM cybergents_tenants WHERE tenant_id=?').get(actor.tenantId))return operations.execute(actorId,command);
  const binding=store.db.prepare('SELECT * FROM cybergents_bindings WHERE tenant_id=? AND actor_id=?').get(actor.tenantId,actorId);
  if(!binding)throw new OpsError(403,'CYBERGENTS_IDENTITY','No verified connector identity is bound to this account.');
  const load=operations.read('load',command.resourceId,actor,'load:dispatch');
  const prior=lookupCybergentsReceipt(store,actor.tenantId,actorId,command.idempotencyKey);
  if(prior)return operations.execute(actorId,command);
  if(binding.fenced===1)throw new OpsError(403,'CYBERGENTS_FENCED','Protected binding is fenced.');
  operations.version(load,command.expectedVersion);
  const proposal=iwayLoadAssignmentProposal(binding.connection_id,binding.agent_id,binding.fingerprint,{loadId:command.resourceId,expectedVersion:command.expectedVersion,driverId:command.payload?.driverId,vehicleId:command.payload?.vehicleId,reason:command.payload?.reason,...(binding.assignment_id?{governance:{assignmentId:binding.assignment_id,assignmentRevision:binding.assignment_revision,assignmentRunId:binding.assignment_run_id,deploymentId:binding.deployment_id}}:{})});
  let result,commandError,attempt;
  const outcome=await adapter.enforce(proposal,command.idempotencyKey,async(attemptId,_proposal,validUntil,authorization)=>{
   attempt=attemptId;
   store.transaction(()=>{
    const current=store.db.prepare('SELECT * FROM cybergents_bindings WHERE tenant_id=? AND actor_id=?').get(actor.tenantId,actorId);
    if(!current||current.fenced===1||!validFencingEpoch(authorization.epoch)||!validFencingEpoch(current.enforcement_epoch)||BigInt(authorization.epoch)<BigInt(current.enforcement_epoch)||!uuid(authorization.admissionId))throw new OpsError(403,'CYBERGENTS_FENCED','Final admission is absent or fenced.');
    if(current.connection_id!==binding.connection_id||current.agent_id!==binding.agent_id||current.fingerprint!==binding.fingerprint||current.assignment_id!==binding.assignment_id||current.assignment_revision!==binding.assignment_revision||current.assignment_run_id!==binding.assignment_run_id||current.deployment_id!==binding.deployment_id)throw new OpsError(403,'CYBERGENTS_FENCED','Installed binding changed before final admission.');
    store.db.prepare('UPDATE cybergents_bindings SET enforcement_epoch=? WHERE tenant_id=? AND actor_id=?').run(authorization.epoch,actor.tenantId,actorId);
    store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(attemptId,actor.tenantId,actorId,digest(command),Date.parse(validUntil));
    store.db.prepare('INSERT INTO cybergents_admissions(attempt_id,epoch,admission_id) VALUES(?,?,?)').run(attemptId,authorization.epoch,authorization.admissionId);
    store.db.prepare('INSERT INTO cybergents_outcomes(attempt_id,tenant_id,request_ref,binding_hash) VALUES(?,?,?,?)').run(attemptId,actor.tenantId,authorization.ref,authorization.bindingHash);
   });
   try{result=operations.execute(actorId,command);return lookupCybergentsReceipt(store,actor.tenantId,actorId,command.idempotencyKey);}
   catch(error){commandError=error;return null;}
   finally{store.db.prepare('UPDATE cybergents_grants SET used=1 WHERE attempt_id=?').run(attemptId);}
  });
  if(outcome.reported&&attempt)store.db.prepare('UPDATE cybergents_outcomes SET reported=1 WHERE attempt_id=?').run(attempt);
  if(commandError)throw commandError;
  if(!outcome.decision)throw new OpsError(503,'CYBERGENTS_UNAVAILABLE','Security authorization is unavailable.');
  if(outcome.decision.outcome==='blocked'||outcome.decision.enforcement!=='enforced')throw new OpsError(403,'CYBERGENTS_DENIED','Security policy refused assignment.');
  if(!outcome.confirmed)throw new OpsError(403,'CYBERGENTS_HELD','Independent authorization is incomplete or no longer current.');
  return result;
 }};
}
