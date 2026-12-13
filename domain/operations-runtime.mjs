import {evaluateDecision} from '../lib/intelligence/decision-plane.mjs';
import {randomUUID} from 'node:crypto';
import {authorize} from './authorization.mjs';
import {fields,text,integer,requireValue} from './operations-errors.mjs';
import {shippingDocumentReadiness} from './operations-documents.mjs';
import {connectorCapabilities,validateConnectorInput,connectorSnapshot,invokeConnector,validateConnectorResult,connectorBinding} from './operations-connectors.mjs';

export const agentRegistry=Object.freeze({
 dispatch:Object.freeze({tool:'dispatch:summary',permissions:Object.freeze(['load:view','asset:view'])}),
 tracking:Object.freeze({tool:'tracking:summary',permissions:Object.freeze(['load:view'])}),
 documents:Object.freeze({tool:'documents:summary',permissions:Object.freeze(['load:view','document:view'])}),
 exceptions:Object.freeze({tool:'exceptions:summary',permissions:Object.freeze(['load:view'])}),
 finance:Object.freeze({tool:'finance:readiness',permissions:Object.freeze(['load:view','billing:manage'])})
});
export const agentIdentityRegistry=Object.freeze({
 MAX:Object.freeze({runtimeRole:'dispatch',scope:'Dispatch and load coordination',authorityLevel:1,lifecycle:'active'}),
 PULSE:Object.freeze({runtimeRole:'tracking',scope:'Operational monitoring and exceptions',authorityLevel:1,lifecycle:'active'}),
 CLARA:Object.freeze({runtimeRole:'documents',scope:'Compliance and evidence validation',authorityLevel:1,lifecycle:'active'}),
 GUARDIAN:Object.freeze({runtimeRole:'exceptions',scope:'Security, authorization and risk',authorityLevel:4,lifecycle:'active'}),
 FINN:Object.freeze({runtimeRole:'finance',scope:'Financial intelligence and reconciliation',authorityLevel:3,lifecycle:'active'}),
 SAGE:Object.freeze({runtimeRole:'exceptions',scope:'Governed learning and improvement',authorityLevel:1,lifecycle:'active'}),
 ATLAS:Object.freeze({runtimeRole:'tracking',scope:'Routing and journey intelligence',authorityLevel:1,lifecycle:'active'})
});
export const agentAuthorityLevels=Object.freeze({
 0:Object.freeze({name:'Observe',execution:false}),
 1:Object.freeze({name:'Recommend',execution:false}),
 2:Object.freeze({name:'Execute preauthorized',execution:true}),
 3:Object.freeze({name:'Human approval required',execution:false}),
 4:Object.freeze({name:'Deny',execution:false})
});
export function validateAgentAuthority(agentName,requestedAction){
 const identity=agentIdentityRegistry[agentName];
 if(!identity||typeof requestedAction!=='string')return {allowed:false,level:null,reason:'UNKNOWN_AGENT_OR_ACTION'};
 const level=identity.authorityLevel;
 if(level===4||requestedAction==='execute_consequential'||requestedAction==='execute_financial'||requestedAction==='modify_governance'||requestedAction==='modify_production'||requestedAction==='credential_reset')return {allowed:false,level,reason:'AUTONOMY_DENIED'};
 if(level===3&&requestedAction==='execute')return {allowed:false,level,reason:'HUMAN_APPROVAL_REQUIRED'};
 if(level===2&&['observe','recommend','execute_preauthorized'].includes(requestedAction))return {allowed:true,level,reason:'AUTHORIZED'};
 if(level===1&&['observe','recommend'].includes(requestedAction))return {allowed:true,level,reason:'AUTHORIZED'};
 if(level===0&&requestedAction==='observe')return {allowed:true,level,reason:'AUTHORIZED'};
 return {allowed:false,level,reason:'AUTONOMY_LEVEL_DENIED'};
}
export const agentTriggerRegistry=Object.freeze({
 load_approved:Object.freeze({agent:'MAX',runtimeRole:'dispatch',eventKind:'approval',status:'approved'}),
 assignment_changed:Object.freeze({agent:'ATLAS',runtimeRole:'tracking',eventKind:'assignment'}),
 route_changed:Object.freeze({agent:'ATLAS',runtimeRole:'tracking',eventKind:'tracking'}),
 stalled_workflow:Object.freeze({agent:'PULSE',runtimeRole:'tracking',eventKind:'workflow',status:'retry'}),
 document_submitted:Object.freeze({agent:'CLARA',runtimeRole:'documents',eventKind:'document'}),
 protected_action:Object.freeze({agent:'GUARDIAN',runtimeRole:'exceptions',eventKind:'approval'}),
 financial_settlement:Object.freeze({agent:'FINN',runtimeRole:'finance',eventKind:'invoice'}),
 feedback_improvement:Object.freeze({agent:'SAGE',runtimeRole:'exceptions',eventKind:'feedback'})
});
export const agentHandoffRegistry=Object.freeze({
 workflow_event:Object.freeze({from:'workflow-event',contract:'AgentTriggerEventV1',required:['correlationId','agent','trigger','eventKind','eventId','loadId']}),
 agent_persona:Object.freeze({from:'agent',to:'persona',contract:'AgentPersonaHandoffV1',required:['correlationId','agent','recommendation','approvalRequired','outcome']})
});
export const governedTools=Object.freeze([...Object.values(agentRegistry).map(a=>a.tool),...connectorCapabilities.map(c=>'connector:'+c)]);
const jobKinds=['orchestration','connectorjob'];
const terminal=['completed','cancelled','dead_letter','blocked'];
const permission=job=>job.kind==='orchestration'?'orchestration:manage':'connector:request';
const service=tenantId=>({id:'bounded-runtime-service',tenantId,active:true,role:'automation',permissions:[]});
const safeScope=actor=>({tenantId:actor.tenantId});
const can=(actor,action,resource)=>authorize({actor,action,resource});
function policy(ops,tenantId){return ops.store.list('governancepolicy',tenantId)[0]??{enabled:true,disabledTools:[],version:0};}
function plan(actor,load){return Object.entries(agentRegistry).filter(([,entry])=>entry.permissions.every(p=>can(actor,p,load))).map(([role,entry])=>({role,tool:entry.tool}));}
function tool(job){return job.kind==='connectorjob'?'connector:'+job.capability:job.plan[job.checkpoint]?.tool;}
function authorized(ops,job){
 const actor=ops.store.principal(job.requestedBy);
 const load=ops.store.list('load',job.tenantId).find(l=>l.id===job.loadId);
 if(!actor?.active||!load||!['carrier','dispatcher'].includes(actor.role)||!can(actor,permission(job),load)||!can(actor,'load:view',load))return {error:'AUTHORITY_CHANGED'};
 if(load.version!==job.loadVersion)return {error:'LOAD_CHANGED'};
 const current=policy(ops,job.tenantId);
 if(!current.enabled||current.disabledTools.includes(tool(job)))return {error:'POLICY_BLOCKED'};
 if(job.kind==='orchestration'){
  const step=job.plan[job.checkpoint],entry=agentRegistry[step?.role];
  if(!entry||entry.tool!==step.tool||!entry.permissions.every(p=>can(actor,p,load)))return {error:'TOOL_AUTHORITY_CHANGED'};
 }else{
  try{validateConnectorInput(ops,actor,load,job.capability,job.input)}catch{return {error:'CONNECTOR_AUTHORITY_CHANGED'};}
 }
 return {actor,load,policyVersion:current.version};
}
// Classify a checkpoint against an explicitly provisioned tenant AI policy.
// Missing or malformed AI policy never inherits the legacy automation switch.
function checkpointAIPolicy(ops,job,output){
 const configured=ops.store.list('aipolicy',job.tenantId).find(p=>p.lifecycle==='APPROVED'&&p.enabled===true);
 const input={tenantId:job.tenantId,eventId:job.id+':'+job.runNumber+':'+job.checkpoint,
  action:'review_'+output.role,confidence:1,estimatedCost:0,evidence:[]};
 if(!configured)return {status:'BLOCKED',reason:'AI_POLICY_NOT_CONFIGURED'};
 try{
  const result=evaluateDecision(input,configured);
  return {status:result.status,...(result.reason?{reason:result.reason}:{}),policyVersion:result.policyVersion??null,policyId:configured.id};
 }catch{return {status:'BLOCKED',reason:'AI_POLICY_INVALID'};}
}
function writeJob(ops,job,patch,action,reason=''){
 const next=ops.store.update(job.kind,job.id,job.tenantId,job.version,patch);
 // Decision audit is bounded metadata; connector input/results and user-provided evidence are not repeated in audit detail.
 ops.store.audit(service(job.tenantId),action,job.id,'success',{kind:job.kind,loadId:job.loadId,from:job.status,to:next.status,checkpoint:next.checkpoint,fence:next.fence,reasonCode:reason||null},ops.now().toISOString());
 return next;
}
function humanChange(ops,actor,job,patch,action,reason){
 const result=ops.store.update(job.kind,job.id,job.tenantId,job.version,{...patch,overrideReason:reason});
 ops.store.audit(actor,action,job.id,'success',{loadId:job.loadId,from:job.status,to:result.status,fence:result.fence,reasonRecorded:!!reason},ops.now().toISOString());
 return result;
}
function jobRecord(ops,actor,load,kind,values,action){
 const now=ops.now().toISOString();
 const record=ops.store.insert(kind,actor.tenantId,{loadId:load.id,loadVersion:load.version,requestedBy:actor.id,status:'pending',checkpoint:0,attempts:0,totalAttempts:0,runNumber:1,fence:0,leaseOwner:null,leaseUntil:null,nextAttemptAt:null,lastError:null,decisionIds:[],createdAt:now,...values});
 ops.store.audit(actor,action,record.id,'success',{loadId:load.id,kind,capability:record.capability??null,plan:record.plan??null},now);
 return record;
}
function humanJob(ops,actor,c,kind){
 const job=ops.read(kind,c.resourceId,actor),load=ops.read('load',job.loadId,actor,permission(job));ops.version(job,c.expectedVersion);
 requireValue(['carrier','dispatcher'].includes(actor.role),'RUNTIME_AUTHORITY','A human operations principal is required.',403);
 return {job,load};
}
function retry(ops,actor,c,kind){
 fields(c.payload??{},['reason']);const reason=text(c.payload.reason,300),{job,load}=humanJob(ops,actor,c,kind);
 requireValue(['dead_letter','blocked'].includes(job.status),'JOB_STATE','Only blocked or dead-letter jobs can be reauthorized.',409);
 const current=policy(ops,actor.tenantId);requireValue(current.enabled,'POLICY_BLOCKED','Automation is disabled by the carrier policy.',409);
 const patch={status:'pending',checkpoint:0,attempts:0,nextAttemptAt:null,lastError:null,leaseOwner:null,leaseUntil:null,fence:job.fence+1,loadVersion:load.version,requestedBy:actor.id,runNumber:job.runNumber+1,decisionIds:[],reauthorizedBy:actor.id,reauthorizedAt:ops.now().toISOString()};
 if(kind==='orchestration')patch.plan=plan(actor,load);
 else validateConnectorInput(ops,actor,load,job.capability,job.input);
 return humanChange(ops,actor,job,patch,c.action,reason);
}
function cancel(ops,actor,c,kind){
 fields(c.payload??{},['reason']);const reason=text(c.payload.reason,300),{job}=humanJob(ops,actor,c,kind);
 requireValue(!['completed','cancelled'].includes(job.status),'JOB_STATE','This job cannot be cancelled.',409);
 return humanChange(ops,actor,job,{status:'cancelled',fence:job.fence+1,leaseOwner:null,leaseUntil:null,cancelledBy:actor.id,cancelledAt:ops.now().toISOString()},c.action,reason);
}
export function createRuntimeExtensions(){
 return {
  'orchestration:request':(ops,actor,c)=>{
   fields(c.payload??{},[]);const load=ops.read('load',c.resourceId,actor,'orchestration:manage');ops.version(load,c.expectedVersion);
   requireValue(['carrier','dispatcher'].includes(actor.role),'RUNTIME_AUTHORITY','A human operations principal is required.',403);
   requireValue(load.status!=='void','JOB_STATE','Voided shipments cannot start advisory jobs.',409);
   requireValue(policy(ops,actor.tenantId).enabled,'POLICY_BLOCKED','Automation is disabled by the carrier policy.',409);
   requireValue(!ops.store.list('orchestration',actor.tenantId).some(j=>j.loadId===load.id&&!terminal.includes(j.status)),'JOB_EXISTS','A shipment advisory job is already active.',409);
   return jobRecord(ops,actor,load,'orchestration',{plan:plan(actor,load),source:'deterministic-rules',model:null,registryVersion:'1'},c.action);
  },
  'orchestration:retry':(ops,a,c)=>retry(ops,a,c,'orchestration'),
  'orchestration:cancel':(ops,a,c)=>cancel(ops,a,c,'orchestration'),
  'connector:request':(ops,actor,c)=>{
   const p=c.payload??{};fields(p,['capability','input']);const load=ops.read('load',c.resourceId,actor,'connector:request');ops.version(load,c.expectedVersion);
   requireValue(['carrier','dispatcher'].includes(actor.role),'RUNTIME_AUTHORITY','A human operations principal is required.',403);
   requireValue(load.status!=='void','JOB_STATE','Voided shipments cannot start integrations.',409);
   const current=policy(ops,actor.tenantId);requireValue(current.enabled&&!current.disabledTools.includes('connector:'+p.capability),'POLICY_BLOCKED','The carrier policy blocks this connector.',409);
   const input=validateConnectorInput(ops,actor,load,p.capability,p.input);
   requireValue(!ops.store.list('connectorjob',actor.tenantId).some(j=>j.loadId===load.id&&j.capability===p.capability&&!terminal.includes(j.status)),'JOB_EXISTS','This shipment already has an active job for this connector.',409);
   return jobRecord(ops,actor,load,'connectorjob',{capability:p.capability,input,source:input.source,externalIntegration:false},c.action);
  },
  'connector:retry':(ops,a,c)=>retry(ops,a,c,'connectorjob'),
  'connector:cancel':(ops,a,c)=>cancel(ops,a,c,'connectorjob'),
  'knowledge:approve':(ops,actor,c)=>{
   const p=c.payload??{};fields(p,['reason']);const reason=text(p.reason,300);
   requireValue(actor.role==='carrier','KNOWLEDGE_AUTHORITY','A carrier manager must approve knowledge.',403);
   const knowledge=ops.read('agentknowledge',c.resourceId,actor,'governance:manage');ops.version(knowledge,c.expectedVersion);
   requireValue(knowledge.status==='pending','KNOWLEDGE_STATE','Only pending knowledge can be approved.',409);
   requireValue(actor.id!==knowledge.proposedBy,'SEPARATION','Knowledge must be approved by a different principal.',403);
   return ops.change(actor,knowledge,{status:'approved',decidedBy:actor.id,decidedAt:ops.now().toISOString(),decisionReason:reason,activeVersion:knowledge.knowledgeVersion},c.action,reason);
  },
  'knowledge:reject':(ops,actor,c)=>{
   const p=c.payload??{};fields(p,['reason']);const reason=text(p.reason,300);
   requireValue(actor.role==='carrier','KNOWLEDGE_AUTHORITY','A carrier manager must reject knowledge.',403);
   const knowledge=ops.read('agentknowledge',c.resourceId,actor,'governance:manage');ops.version(knowledge,c.expectedVersion);
   requireValue(knowledge.status==='pending','KNOWLEDGE_STATE','Only pending knowledge can be rejected.',409);
   return ops.change(actor,knowledge,{status:'rejected',decidedBy:actor.id,decidedAt:ops.now().toISOString(),decisionReason:reason},c.action,reason);
  },
  'governance:update':(ops,actor,c)=>{
   const p=c.payload??{};fields(p,['enabled','disabledTools','reason']);ops.guard(actor,'governance:manage',safeScope(actor));const reason=text(p.reason,300);
   requireValue(actor.role==='carrier'&&typeof p.enabled==='boolean'&&Array.isArray(p.disabledTools)&&new Set(p.disabledTools).size===p.disabledTools.length&&p.disabledTools.every(x=>governedTools.includes(x)),'GOVERNANCE','Choose only known advisory tools and an explicit enablement state.');
   const existing=ops.store.list('governancepolicy',actor.tenantId)[0];
   const values={enabled:p.enabled,disabledTools:p.disabledTools,reason,updatedBy:actor.id,updatedAt:ops.now().toISOString(),registryVersion:'1'};
   if(existing){requireValue(c.resourceId===existing.id,'GOVERNANCE','Use the existing carrier policy.',409);ops.version(existing,c.expectedVersion);return ops.change(actor,existing,values,c.action,reason);}
   requireValue(!c.resourceId,'GOVERNANCE','No carrier policy exists.',404);return ops.create(actor,'governancepolicy',values,c.action);
  }
 };
}

// Every claim is a short immediate transaction. No adapter or asynchronous work occurs while SQLite holds its write lock.
export function claimJob(ops,{tenantId,kind,jobId,workerId,leaseMs=30000,adapters}){
 requireValue(jobKinds.includes(kind),'JOB_KIND','Unknown job kind.');requireValue(typeof workerId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(workerId),'WORKER','Invalid worker identity.');integer(leaseMs,100,60000);
 return ops.store.transaction(()=>{
  let job=ops.store.get(kind,jobId,tenantId),now=ops.now().toISOString();
  if(terminal.includes(job.status)||job.status==='retry'&&job.nextAttemptAt>now||job.status==='running'&&job.leaseUntil>now)return null;
  const authority=authorized(ops,job);
  if(authority.error){writeJob(ops,job,{status:'blocked',lastError:authority.error,leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:blocked',authority.error);return null;}
  if(job.attempts>=3){writeJob(ops,job,{status:'dead_letter',lastError:'ATTEMPTS_EXHAUSTED',leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:deadletter','ATTEMPTS_EXHAUSTED');return null;}
  let adapterBinding=null;if(job.kind==='connectorjob')try{adapterBinding=connectorBinding(job.capability,job.input.source,adapters)}catch{}
  job=writeJob(ops,job,{adapterBinding,status:'running',attempts:job.attempts+1,totalAttempts:job.totalAttempts+1,leaseOwner:workerId,leaseStartedAt:now,heartbeatAt:now,heartbeatCount:0,leaseDeadlineAt:new Date(ops.now().getTime()+runtimeLeasePolicy.maxLifetimeMs).toISOString(),leaseUntil:new Date(ops.now().getTime()+leaseMs).toISOString(),fence:job.fence+1,policyVersion:authority.policyVersion},'runtime:claim');
  return {tenantId:job.tenantId,kind:job.kind,jobId:job.id,workerId,fence:job.fence,checkpoint:job.checkpoint,runNumber:job.runNumber};
 });
}
function held(ops,claim){
 const job=ops.store.get(claim.kind,claim.jobId,claim.tenantId);
 if(job.status!=='running'||job.leaseOwner!==claim.workerId||job.fence!==claim.fence||job.checkpoint!==claim.checkpoint||job.runNumber!==claim.runNumber||job.leaseUntil<=ops.now().toISOString())return {error:'LEASE_STALE'};
 const authority=authorized(ops,job);return {job,...authority};
}
// Heartbeats cannot revive an expired lease or extend one indefinitely. Reclaim gets a new fence.
export const runtimeLeasePolicy=Object.freeze({minLeaseMs:100,maxLeaseMs:60000,maxLifetimeMs:120000});
export function heartbeatJob(ops,claim,{extendMs=30000}={}){
 integer(extendMs,runtimeLeasePolicy.minLeaseMs,runtimeLeasePolicy.maxLeaseMs);
 return ops.store.transaction(()=>{
  const current=held(ops,claim);
  if(current.error==='LEASE_STALE')return {accepted:false,reason:'LEASE_STALE'};
  const {job}=current;
  if(current.error){
   writeJob(ops,job,{status:'blocked',lastError:current.error,leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:blocked',current.error);
   return {accepted:false,reason:current.error};
  }
  const now=ops.now(),deadline=Date.parse(job.leaseDeadlineAt);
  // Pre-heartbeat-schema jobs must expire and be reclaimed; do not invent a fresh lifetime.
  if(!Number.isFinite(deadline)||deadline<=now.getTime())return {accepted:false,reason:'LEASE_LIMIT'};
  const until=Math.min(deadline,Math.max(Date.parse(job.leaseUntil),now.getTime()+extendMs));
  const next=writeJob(ops,job,{leaseUntil:new Date(until).toISOString(),heartbeatAt:now.toISOString(),heartbeatCount:(job.heartbeatCount??0)+1},'runtime:heartbeat');
  return {accepted:true,leaseUntil:next.leaseUntil,leaseDeadlineAt:next.leaseDeadlineAt,fence:next.fence,heartbeatCount:next.heartbeatCount};
 });
}

function analyze(ops,job,actor,load){
 const step=job.plan[job.checkpoint],registry=agentRegistry[step.role];requireValue(registry?.tool===step.tool,'TOOL_DENIED','The requested tool is outside this agent scope.',403);
 const resources=kind=>ops.store.list(kind,job.tenantId).filter(r=>r.loadId===load.id);
 let data,explanation;
 if(step.role==='dispatch'){
  const active=resources('assignment').find(a=>a.status==='active');
  const eligible=active?ops.eligibility(actor,active.driverId,active.vehicleId,load,load.id).eligible:null;
  data={assignmentId:active?.id??null,eligible,status:load.status};explanation=active?'Current recorded assignment and carrier eligibility were inspected; no assignment changed.':'No active assignment is recorded; dispatch remains a human action.';
 }else if(step.role==='tracking'){
  const records=resources('tracking'),latest=records.at(-1);
  data={completedStops:load.stops.filter(s=>s.completedAt).length,totalStops:load.stops.length,latestTrackingId:latest?.id??null,latestRecordedAt:latest?.at??null};explanation='Recorded milestone evidence was summarized; no live GPS was inferred.';
 }else if(step.role==='documents'){
  const readiness=shippingDocumentReadiness(ops,actor,load);
  data={ready:readiness.ready,issueCodes:readiness.issues,documentIds:readiness.documentIds,podIds:readiness.podIds};explanation='Document metadata and acknowledgment evidence were checked; no document was approved.';
 }else if(step.role==='exceptions'){
  const open=resources('exception').filter(e=>e.status==='open');
  data={openExceptionIds:open.map(e=>e.id),types:[...new Set(open.map(e=>e.type))]};explanation='Recorded exceptions were summarized; no exception was resolved.';
 }else{
  const invoices=resources('invoice'),readiness=shippingDocumentReadiness(ops,actor,load);
  data={documentReady:readiness.ready,shipmentDelivered:load.status==='delivered',invoiceIds:invoices.map(i=>i.id),invoiceStatuses:invoices.map(i=>i.status)};explanation='Billing readiness was inspected within financial permission; no invoice or payment was generated or approved.';
 }
 return {role:step.role,tool:step.tool,data,explanation,provenance:{provider:'deterministic-rules',version:'1',model:null,live:false},consequentialAction:false};
}
export function executeAdvisory(ops,claim){
 const current=held(ops,claim);requireValue(!current.error,'JOB_AUTHORITY','Job authority or lease changed.',409);
 requireValue(current.job.kind==='orchestration','JOB_KIND','Only advisory jobs use this executor.');
 return analyze(ops,current.job,current.actor,current.load);
}
function safeOutput(ops,job,actor,load,result){
 if(job.kind==='orchestration'){
  // Never accept injected tool decisions: recompute from current scoped records under the completion lock.
  const canonical=analyze(ops,job,actor,load);
  requireValue(JSON.stringify(result)===JSON.stringify(canonical),'DECISION_STALE','Advisory evidence changed before completion.',409);
  return canonical;
 }
 fields(result,['data','provenance','snapshot']);
 fields(result.provenance,['provider','version','model','source','live']);
 requireValue(job.adapterBinding&&Object.keys(job.adapterBinding).every(key=>result.provenance[key]===job.adapterBinding[key]),'CONNECTOR_PROVENANCE','Connector provenance does not match the server-approved adapter lease.',503);
 requireValue(/^[a-z0-9-]{1,40}$/.test(result.provenance.provider)&&/^[a-zA-Z0-9.-]{1,30}$/.test(result.provenance.version),'CONNECTOR_PROVENANCE','Invalid adapter provenance.',503);
 validateConnectorResult(job.capability,job.input,result.snapshot,result.data);
 requireValue(result.provenance?.live===false&&result.provenance.model===null&&result.provenance.source===job.input.source,'CONNECTOR_PROVENANCE','Connector result must preserve local provenance.',503);
 const current=connectorSnapshot(ops,actor,load,job);
 requireValue(JSON.stringify(current.snapshot)===JSON.stringify(result.snapshot),'CONNECTOR_STALE','Connector source records changed before completion.',409);
 return result;
}
export function completeJob(ops,claim,result){
 return ops.store.transaction(()=>{
  const current=held(ops,claim);
  if(current.error==='LEASE_STALE')return {accepted:false,reason:current.error};
  const {job}=current;
  if(current.error){writeJob(ops,job,{status:'blocked',lastError:current.error,leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:blocked',current.error);return {accepted:false,reason:current.error};}
  let output;try{output=safeOutput(ops,job,current.actor,current.load,result)}catch{writeJob(ops,job,{status:'blocked',lastError:'EVIDENCE_CHANGED',leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:blocked','EVIDENCE_CHANGED');return {accepted:false,reason:'EVIDENCE_CHANGED'};}
  const evidence=ops.store.insert(job.kind==='orchestration'?'agentdecision':'connectorresult',job.tenantId,{loadId:job.loadId,loadVersion:job.loadVersion,jobId:job.id,runNumber:job.runNumber,checkpoint:job.checkpoint,fence:job.fence,policyVersion:current.policyVersion,...(job.kind==='orchestration'?{decisionGovernance:{schemaVersion:1,status:'ADVISORY_ONLY',policyVersion:current.policyVersion,policyEnabled:true,allowedTool:tool(job),aiDecision:checkpointAIPolicy(ops,job,output),requiresWorkflowAuthorization:true,executionPerformed:false,source:'server-verified-runtime-checkpoint'}}:{}),...output,createdAt:ops.now().toISOString()});
  ops.store.audit(service(job.tenantId),'runtime:decision',evidence.id,'success',{jobId:job.id,loadId:job.loadId,role:output.role??null,tool:tool(job),checkpoint:job.checkpoint,fence:job.fence,provider:output.provenance.provider,model:null,consequentialAction:false},ops.now().toISOString());
  const checkpoint=job.checkpoint+1,completed=job.kind==='connectorjob'||checkpoint===job.plan.length;
  const next=writeJob(ops,job,{status:completed?'completed':'pending',checkpoint,attempts:0,lastError:null,nextAttemptAt:null,leaseOwner:null,leaseUntil:null,decisionIds:[...job.decisionIds,evidence.id],...(completed?{completedAt:ops.now().toISOString()}: {})},'runtime:checkpoint');
  return {accepted:true,job:next,evidenceId:evidence.id};
 });
}
export function failJob(ops,claim,error){
 return ops.store.transaction(()=>{
  const current=held(ops,claim);if(current.error==='LEASE_STALE')return {accepted:false,reason:current.error};
  const {job}=current;
  if(current.error){writeJob(ops,job,{status:'blocked',lastError:current.error,leaseOwner:null,leaseUntil:null,fence:job.fence+1},'runtime:blocked',current.error);return {accepted:false,reason:current.error};}
  const retry=error?.transient===true&&job.attempts<3,code=error?.code==='CONNECTOR_TIMEOUT'?'CONNECTOR_TIMEOUT':error?.transient===true?'TRANSIENT_STEP_FAILURE':'STEP_FAILURE';
  const next=writeJob(ops,job,{status:retry?'retry':'dead_letter',lastError:code,leaseOwner:null,leaseUntil:null,nextAttemptAt:retry?new Date(ops.now().getTime()+1000*2**job.attempts).toISOString():null},'runtime:failure',code);
  return {accepted:true,job:next};
 });
}
export function runAgentTriggerTick(ops){
 let created=0;
 const tenants=ops.store.db.prepare('SELECT id FROM tenants').all();
 for(const tenant of tenants){
  const carrier=ops.store.db.prepare('SELECT data FROM users WHERE tenant_id=?').all(tenant.id).map(row=>JSON.parse(row.data)).find(user=>user.active!==false&&user.role==='carrier');
  if(!carrier)continue;
  const queued=ops.store.list('agenttrigger',tenant.id).filter(item=>item.status==='queued');
  for(const item of queued){
   const source=ops.store.get('load',item.loadId,tenant.id);
   const active=ops.store.list('orchestration',tenant.id).some(job=>job.loadId===item.loadId&&!terminal.includes(job.status));
   if(active||!source)continue;
   const trigger=agentTriggerRegistry[item.trigger];
   if(!trigger)continue;
   const authority=plan(carrier,source).find(step=>step.role===trigger.runtimeRole);
   if(!authority)continue;
   ops.store.update('agenttrigger',item.id,tenant.id,item.version,{status:'triggered'});
   jobRecord(ops,carrier,source,'orchestration',{plan:[authority],source:'authorized-queued-workflow-event',model:null,registryVersion:'1',triggerKey:item.key,handoff:{...item.handoff,outcome:'queued_promoted'}},'agenttrigger:promote');
   created++;
  }
  const load=ops.store.list('load',tenant.id).at(-1);
  if(!load)continue;
  const actor=carrier;
  const eventSets=[
   ...ops.store.list('approval',tenant.id).filter(item=>item.status==='approved').map(item=>({trigger:'load_approved',kind:'approval',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('approval',tenant.id).filter(item=>item.status==='pending'||item.status==='approved').map(item=>({trigger:'protected_action',kind:'approval',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('assignment',tenant.id).map(item=>({trigger:'assignment_changed',kind:'assignment',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('tracking',tenant.id).map(item=>({trigger:'route_changed',kind:'tracking',id:item.id,loadId:item.loadId,status:'recorded'})),
   ...ops.store.list('workflow',tenant.id).filter(item=>item.status==='retry'||item.status==='waiting_approval').map(item=>({trigger:item.status==='retry'?'stalled_workflow':'load_approved',kind:'workflow',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('document',tenant.id).map(item=>({trigger:'document_submitted',kind:'document',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('invoice',tenant.id).map(item=>({trigger:'financial_settlement',kind:'invoice',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('feedback',tenant.id).map(item=>({trigger:'feedback_improvement',kind:'feedback',id:item.id,loadId:item.loadId,status:item.status})),
   ...ops.store.list('improvement',tenant.id).map(item=>({trigger:'feedback_improvement',kind:'improvement',id:item.id,loadId:item.loadId,status:item.status}))
  ];
  for(const event of eventSets){
   const trigger=agentTriggerRegistry[event.trigger];
   if(!trigger)continue;
   const key=event.trigger+':'+event.kind+':'+event.id;
   const existing=ops.store.list('agenttrigger',tenant.id).some(item=>item.key===key);
   if(existing)continue;
   const source=ops.store.list('load',tenant.id).find(item=>item.id===event.loadId);
   if(!source||source.tenantId!==tenant.id)continue;
   try{
    ops.store.transaction(()=>{
     const authority=plan(actor,source).find(step=>step.role===trigger.runtimeRole);
     if(!authority)return;
      const active=ops.store.list('orchestration',tenant.id).some(job=>job.loadId===source.id&&!terminal.includes(job.status));
     const now=ops.now().toISOString();
    const handoff={contract:'AgentTriggerEventV1',from:'workflow-event',to:trigger.agent,correlationId:key,agent:trigger.agent,trigger:event.trigger,eventKind:event.kind,eventId:event.id,loadId:source.id};
    const queued=ops.store.insert('agenttrigger',tenant.id,{key,agent:trigger.agent,trigger:event.trigger,runtimeRole:trigger.runtimeRole,eventKind:event.kind,eventId:event.id,loadId:source.id,createdAt:now,status:active?'queued':'triggered',handoff});
    if(active)return;
    queued.status='triggered';
    ops.store.update('agenttrigger',queued.id,tenant.id,queued.version,{status:'triggered'});
    jobRecord(ops,actor,source,'orchestration',{plan:[authority],source:'authorized-workflow-event',model:null,registryVersion:'1',triggerKey:key,handoff:queued.handoff},'agenttrigger:create');
     created++;
    });
   }catch(error){continue}
  }
 }
 return created;
}
export function runGovernedLearningTick(ops){
 let created=0;
 for(const tenant of ops.store.db.prepare('SELECT id FROM tenants').all()){
  const carrier=ops.store.db.prepare('SELECT data FROM users WHERE tenant_id=?').all(tenant.id).map(row=>JSON.parse(row.data)).find(user=>user.active!==false&&user.role==='carrier');
  if(!carrier)continue;
  for(const improvement of ops.store.list('improvement',tenant.id).filter(item=>item.status==='approved')){
   const feedback=ops.store.list('feedback',tenant.id).filter(item=>item.loadId===improvement.loadId);
   if(!feedback.length)continue;
   const key='sage:knowledge:'+improvement.id;
   if(ops.store.list('agentknowledge',tenant.id).some(item=>item.key===key))continue;
   const proposal=ops.store.insert('agentknowledge',tenant.id,{
    key,agent:'SAGE',loadId:improvement.loadId,improvementId:improvement.id,
    feedbackIds:feedback.map(item=>item.id),status:'pending',
    knowledgeVersion:'1',payload:{title:improvement.title,rationale:improvement.rationale},
    provenance:{provider:'deterministic-local',model:null,live:false},
    proposedBy:carrier.id,createdAt:ops.now().toISOString(),decidedBy:null,decidedAt:null
   });
   ops.store.audit(carrier,'agentlearning:propose',proposal.id,'success',{improvementId:improvement.id,feedbackCount:feedback.length,status:'pending'},ops.now().toISOString());
   created++;
  }
 }
 return created;
}
export async function runRuntimeTick(ops,{workerId='local-'+randomUUID(),adapters,fault,timeoutMs=2000,leaseMs=30000,heartbeatMs=10000}={}){
 integer(leaseMs,100,60000);integer(heartbeatMs,25,Math.floor(leaseMs/2));
 let completed=0;
 for(const tenant of ops.store.db.prepare('SELECT id FROM tenants').all()){
  for(const kind of jobKinds){
   const now=ops.now().toISOString();
   // Preserve rowid ordering and the 20-job bound, but avoid decoding terminal jobs.
   const candidates=ops.store.db.prepare(`SELECT data FROM resources WHERE kind=? AND tenant_id=? AND (json_extract(data,'$.status')='pending' OR (json_extract(data,'$.status')='retry' AND json_extract(data,'$.nextAttemptAt')<=?) OR (json_extract(data,'$.status')='running' AND json_extract(data,'$.leaseUntil')<=?)) ORDER BY rowid LIMIT 20`).all(kind,tenant.id,now,now).map(row=>JSON.parse(row.data));
   for(const candidate of candidates){
    const claim=claimJob(ops,{tenantId:tenant.id,kind,jobId:candidate.id,workerId,adapters,leaseMs});if(!claim)continue;
    let heartbeatError;
    const heartbeat=setInterval(()=>{try{const result=heartbeatJob(ops,claim,{extendMs:leaseMs});if(!result.accepted){heartbeatError=result.reason;clearInterval(heartbeat)}}catch{heartbeatError='HEARTBEAT_FAILURE';clearInterval(heartbeat)}},heartbeatMs);
    heartbeat.unref();
    try{
     if(fault)await fault({stage:'after_claim',jobId:claim.jobId,checkpoint:claim.checkpoint});
     const current=held(ops,claim);requireValue(!current.error,'JOB_AUTHORITY','Job authority changed.',409);
     let output;
     if(kind==='orchestration')output=executeAdvisory(ops,claim);
     else{
      const context=connectorSnapshot(ops,current.actor,current.load,current.job);
      output={...await invokeConnector(current.job.capability,{...context,idempotencyKey:current.job.id+':'+current.job.runNumber},{adapters,timeoutMs}),snapshot:context.snapshot};
     }
     requireValue(!heartbeatError,'JOB_AUTHORITY','Worker heartbeat authority changed.',409);
     if(fault)await fault({stage:'before_complete',jobId:claim.jobId,checkpoint:claim.checkpoint});
     if(completeJob(ops,claim,output).accepted)completed++;
    }catch(error){failJob(ops,claim,error)}finally{clearInterval(heartbeat)}
   }
  }
 }
 return completed;
}
export function runtimeState(ops,actor,visibleLoads){
 const ids=new Set(visibleLoads.map(l=>l.id));
 const visible=ops.store.list('load',actor.tenantId).filter(l=>ids.has(l.id)&&can(actor,'load:view',l));
 const loads=new Map(visible.map(l=>[l.id,l]));
 const jobs=kind=>ops.store.list(kind,actor.tenantId).filter(j=>loads.has(j.loadId)&&can(actor,permission(j),loads.get(j.loadId))&&(j.capability!=='accounting'||can(actor,'billing:manage',loads.get(j.loadId))));
 const orchestrations=jobs('orchestration'),connectorjobs=jobs('connectorjob'),orchestrationIds=new Set(orchestrations.map(j=>j.id)),connectorIds=new Set(connectorjobs.map(j=>j.id));
 const agents=Object.entries(agentIdentityRegistry).map(([name,identity])=>{
  const runtime=agentRegistry[identity.runtimeRole];
  const activeJobs=orchestrations.filter(job=>job.plan?.some(step=>step.role===identity.runtimeRole)).length;
  const decisions=ops.store.list('agentdecision',actor.tenantId).filter(decision=>{
   return orchestrationIds.has(decision.jobId)&&decision.role===identity.runtimeRole;
  }).length;
   return {name,runtimeRole:identity.runtimeRole,scope:identity.scope,authorityLevel:identity.authorityLevel,authorityName:agentAuthorityLevels[identity.authorityLevel].name,lifecycle:identity.lifecycle,tool:runtime.tool,permissions:[...runtime.permissions],activeJobs,decisions};
 });
 return {orchestrations,connectorjobs,runtimeTools:can(actor,'governance:manage',safeScope(actor))?governedTools:[],
  agents,
   agentKnowledge:actor.role==='carrier'?ops.store.list('agentknowledge',actor.tenantId).filter(item=>loads.has(item.loadId)):[],
  agentTriggers:ops.store.list('agenttrigger',actor.tenantId).filter(item=>loads.has(item.loadId)).map(item=>({key:item.key,agent:item.agent,trigger:item.trigger,runtimeRole:item.runtimeRole,eventKind:item.eventKind,eventId:item.eventId,loadId:item.loadId,createdAt:item.createdAt,status:item.status,handoff:item.handoff??null})),
  agentdecisions:ops.store.list('agentdecision',actor.tenantId).filter(d=>orchestrationIds.has(d.jobId)&&agentRegistry[d.role]?.permissions.every(p=>can(actor,p,loads.get(d.loadId)))),
  connectorresults:ops.store.list('connectorresult',actor.tenantId).filter(r=>connectorIds.has(r.jobId)&&(!r.snapshot?.invoiceId||can(actor,'billing:manage',loads.get(r.loadId)))),
  governancepolicies:can(actor,'governance:manage',safeScope(actor))?ops.store.list('governancepolicy',actor.tenantId):[],
  runtimeDisclosure:'Bounded deterministic advisory agents and local-only adapters. No autonomous dispatch, payment, live GPS, messages, or model inference.'
 };
}
export const runtimeIntegritySQL=`
 CREATE UNIQUE INDEX IF NOT EXISTS one_active_advisory_job ON resources(tenant_id,json_extract(data,'$.loadId')) WHERE kind='orchestration' AND json_extract(data,'$.status') IN ('pending','running','retry');
 CREATE UNIQUE INDEX IF NOT EXISTS one_active_connector_job ON resources(tenant_id,json_extract(data,'$.loadId'),json_extract(data,'$.capability')) WHERE kind='connectorjob' AND json_extract(data,'$.status') IN ('pending','running','retry');
 CREATE UNIQUE INDEX IF NOT EXISTS one_carrier_governance_policy ON resources(tenant_id) WHERE kind='governancepolicy';
 CREATE UNIQUE INDEX IF NOT EXISTS one_agent_checkpoint_decision ON resources(tenant_id,json_extract(data,'$.jobId'),json_extract(data,'$.runNumber'),json_extract(data,'$.checkpoint')) WHERE kind IN ('agentdecision','connectorresult');
 CREATE TRIGGER IF NOT EXISTS runtime_evidence_no_update BEFORE UPDATE ON resources WHEN OLD.kind IN ('agentdecision','connectorresult') BEGIN SELECT RAISE(ABORT,'Runtime evidence is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS runtime_evidence_no_delete BEFORE DELETE ON resources WHEN OLD.kind IN ('agentdecision','connectorresult') BEGIN SELECT RAISE(ABORT,'Runtime evidence is immutable'); END;
`;
