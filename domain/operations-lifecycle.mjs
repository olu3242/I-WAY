import {fields,text,requireValue} from './operations-errors.mjs';
import {shippingDocumentReadiness} from './operations-documents.mjs';
// Compatibility projection: existing execution and billing status contracts stay stable.
export function lifecycleState(load){
 if(load.closedAt)return 'closed';
 if(load.status==='validated'&&load.readyAt)return 'ready';
 return ({accepted:'dispatched',picked_up:'dispatched',void:'cancelled'})[load.status]??load.status;
}

export const sevenStageRegistry=Object.freeze([
 Object.freeze({id:'initiate',label:'Initiate',owner:'Carrier'}),
 Object.freeze({id:'review',label:'Review',owner:'Dispatcher'}),
 Object.freeze({id:'approve',label:'Approve',owner:'Carrier manager'}),
 Object.freeze({id:'execute',label:'Execute',owner:'Carrier / Fleet / Driver'}),
 Object.freeze({id:'close',label:'Close',owner:'Operations'}),
 Object.freeze({id:'feedback',label:'Feedback',owner:'Participant'}),
 Object.freeze({id:'improve',label:'Improve',owner:'Authorized owner'})
]);

export function lifecycleProjection(ops,actor,visibleLoads){
 const loads=visibleLoads.flatMap(load=>{
  try{return [ops.read('load',load.id,actor)]}catch{return []}
 });
 return loads.map(load=>{
  const workflows=ops.store.list('workflow',actor.tenantId).filter(workflow=>workflow.loadId===load.id);
  const approvals=ops.store.list('approval',actor.tenantId).filter(approval=>approval.loadId===load.id);
  const invoice=ops.store.list('invoice',actor.tenantId).find(record=>record.loadId===load.id);
  const feedback=ops.store.list('feedback',actor.tenantId).filter(record=>record.loadId===load.id);
  const improvements=ops.store.list('improvement',actor.tenantId).filter(record=>record.loadId===load.id);
  const pending=workflows.some(workflow=>['pending','waiting_approval','approved','retry'].includes(workflow.status));
  const activeApproval=approvals.find(approval=>approval.status==='pending'||approval.status==='approved');
  const stages=sevenStageRegistry.map(stage=>{
   let status='not_started',timestamp=null,detail='No persisted transition.';
   if(stage.id==='initiate'){
    status='completed';timestamp=load.createdAt??null;detail='Load record created.';
   }else if(stage.id==='review'){
    if(['validated','assigned','accepted','picked_up','in_transit','delivered','closed'].includes(load.status)||pending){status='completed';timestamp=workflows.at(-1)?.createdAt??null;detail='Validated or review evidence exists.'}
   }else if(stage.id==='approve'){
    if(activeApproval){status=activeApproval.status==='pending'?'pending':'completed';timestamp=activeApproval.decidedAt??activeApproval.createdAt??null;detail='Persisted approval record.'}
   }else if(stage.id==='execute'){
    if(['assigned','accepted','picked_up','in_transit','delivered','closed'].includes(load.status)){status=['delivered','closed'].includes(load.status)?'completed':'active';const pickup=load.stops.find(stop=>stop.type==='pickup'&&stop.completedAt);const delivery=load.stops.find(stop=>stop.type==='delivery'&&stop.completedAt);timestamp=delivery?.completedAt??pickup?.completedAt??null;detail='Recorded load execution state.'}
   }else if(stage.id==='close'){
    if(load.closedAt){status='completed';timestamp=load.closedAt;detail='Shipment closure and evidence recorded.'}
    else if(load.status==='delivered'){status='pending';timestamp=load.deliveredAt??null;detail='Delivered; closure remains subject to verification.'}
   }else if(stage.id==='feedback'){
    if(feedback.length){status='completed';timestamp=feedback.at(-1).createdAt??feedback.at(-1).at??null;detail='Persisted participant feedback.'}
    else if(['delivered','closed'].includes(load.status)){status='blocked';detail='No feedback record is persisted.'}
   }else if(stage.id==='improve'){
    if(improvements.length){status='completed';timestamp=improvements.at(-1).decidedAt??improvements.at(-1).createdAt??null;detail='Persisted improvement decision.'}
    else if(['delivered','closed'].includes(load.status)){status='blocked';detail='No improvement record is persisted.'}
   }
   return {...stage,status,timestamp,detail};
  });
  return {loadId:load.id,reference:load.reference,loadStatus:lifecycleState(load),invoiceStatus:invoice?.status??null,stages};
 });
}
export function createLifecycleExtensions(){
 const transition=(ops,actor,load,patch,action,reason='')=>{
  const updated=ops.change(actor,load,patch,action,reason);
  const shipment=ops.store.list('shipment',actor.tenantId).find(s=>s.loadId===load.id);
  requireValue(!!shipment,'SHIPMENT_MISSING','Shipment record is required.',409);
  ops.change(actor,shipment,{status:updated.status,readyAt:updated.readyAt??null,closedAt:updated.closedAt??null,driverId:updated.driverId,fleetId:updated.fleetId},'shipment:transition',reason);
  return updated;
 };
 return {
  'load:ready':(ops,actor,c)=>{
   fields(c.payload??{},[]);const load=ops.read('load',c.resourceId,actor,'load:dispatch');ops.version(load,c.expectedVersion);
   requireValue(load.status==='validated'&&!load.readyAt,'TRANSITION','Only validated shipments can become ready.',409);
   return transition(ops,actor,load,{readyAt:ops.now().toISOString()},c.action);
  },
  'load:unassign':(ops,actor,c)=>{
   fields(c.payload??{},['reason']);const reason=text(c.payload.reason,300),load=ops.read('load',c.resourceId,actor,'load:dispatch');ops.version(load,c.expectedVersion);
   requireValue(['assigned','accepted'].includes(load.status),'TRANSITION','Only assignments before pickup may be cancelled.',409);
   for(const assignment of ops.store.list('assignment',actor.tenantId).filter(a=>a.loadId===load.id&&a.status==='active'))ops.change(actor,assignment,{status:'ended',endedAt:ops.now().toISOString()},'assignment:end',reason);
   return transition(ops,actor,load,{status:'validated',driverId:null,vehicleId:null,fleetId:null},c.action,reason);
  },
  'load:close':(ops,actor,c)=>{
   fields(c.payload??{},['reason']);const reason=text(c.payload.reason,300),load=ops.read('load',c.resourceId,actor,'load:dispatch');ops.version(load,c.expectedVersion);
   requireValue(load.status==='delivered'&&!load.closedAt,'TRANSITION','Only delivered shipments may be closed once.',409);
   requireValue(!ops.store.list('exception',actor.tenantId).some(e=>e.loadId===load.id&&e.status==='open'),'OPEN_EXCEPTION','Resolve operational exceptions before closure.',409);
   const evidence=shippingDocumentReadiness(ops,actor,load);
   requireValue(evidence.ready,'CLOSURE_DOCUMENTS','Validated BOL and acknowledged delivery evidence are required.',409);
   return transition(ops,actor,load,{closedAt:ops.now().toISOString(),closedBy:actor.id,closureEvidence:{documentIds:evidence.documentIds,podIds:evidence.podIds}},c.action,reason);
  }
 };
}
