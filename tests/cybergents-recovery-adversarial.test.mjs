import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {fixture} from './helpers/operations-fixture.mjs';
import {makeOperationsApp} from '../server/operations-app.mjs';
import {OperationsStore} from '../server/operations-store.mjs';
import {Operations} from '../domain/operations.mjs';
import {installCybergents} from '../server/operations-cybergents.mjs';
import {applyCybergentsFence} from '../server/operations-cybergents-fencing.mjs';
import {backupOperations,restoreOperations} from '../server/operations-recovery.mjs';
import {controlHeaders,recoveryBindingsDigest} from '../server/vendor/cybergents/operations-protocol.mjs';

const key={workspaceId:randomUUID(),keyId:'synthetic-adversarial-control',secret:'synthetic-adversarial-control-secret-at-least-32'};
const connectionId=randomUUID(),agentId='synthetic-restore-adversarial';
function command(action='inspect',patch={}){return{protocol:1,kind:'recovery',action,requestId:randomUUID(),nonce:randomUUID(),workspaceId:key.workspaceId,connectionId,agentId,proposalHash:'a'.repeat(64),...patch};}
function release(inspection,patch={}){return command('release',{expectedEpoch:inspection.bindings[0].epoch,epoch:String(BigInt(inspection.bindings[0].epoch)+1n),bindingsDigest:recoveryBindingsDigest(inspection.bindings),fingerprint:'synthetic-rotated-after-inspection',approvedUntil:new Date(Date.now()+120000).toISOString(),...patch});}
async function serve(store){
 const server=makeOperationsApp({store,operations:new Operations(store),recoveryControl:{[connectionId]:key}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 return{send:body=>fetch(`http://127.0.0.1:${server.address().port}/api/ops/security/recovery`,{method:'POST',headers:controlHeaders('CG-RECOVERY/1',key.keyId,key.secret,body),body:JSON.stringify(body)}),close:()=>new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();})};
}
function hold(f,epoch='2'){
 applyCybergentsFence(f.store,{contract:3,action:'hold',requestId:randomUUID(),nonce:randomUUID(),workspaceId:key.workspaceId,connectionId,agentId,epoch,incidentRef:'INC-SYNTHETIC-ADVERSARIAL'});
}

test('actual pre-release backup restoration cannot replay a still-fresh signed old review or resurrect business admission',async t=>{
 const f=await fixture(t);installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.dispatcher.id,connectionId,agentId,fingerprint:'synthetic-pre-restoration'});
 const load=f.command(f.dispatcher,'load:validate',f.createLoad());hold(f);
 const original=await serve(f.store);let restored,receiver;
 try{
  const inspected=await(await original.send(command())).json();assert.equal(inspected.bindings[0].held,true);
  const staleRelease=release(inspected),backupDirectory=join(f.root,'pre-release-backup'),targetDirectory=join(f.root,'restored-before-release');
  const backup=await backupOperations({sourcePath:f.path,backupDirectory});
  assert.equal((await original.send(staleRelease)).status,200);assert.equal(f.store.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,0);
  await restoreOperations({backupDirectory,targetDirectory,expectedManifestSha256:backup.manifestSha256});restored=new OperationsStore(join(targetDirectory,'operations.sqlite'));receiver=await serve(restored);
  const row=restored.db.prepare('SELECT enforcement_epoch,fenced FROM cybergents_bindings').get();assert.equal(row.fenced,1);
  // Same command, fresh outer MAC and still-current authorization: the receiver
  // generation must distinguish rollback even if numeric epochs coincide.
  assert.equal((await receiver.send(staleRelease)).status,409);
  assert.equal(restored.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,1);
  const attempt={action:'load:assign',resourceId:load.id,expectedVersion:load.version,idempotencyKey:randomUUID(),payload:{driverId:f.driver.id,vehicleId:f.vehicle.id,reason:'Synthetic forbidden restored assignment'}};
  assert.throws(()=>new Operations(restored).execute(f.dispatcher.id,attempt),error=>['CYBERGENTS_SUSPENDED','CYBERGENTS_FENCED','CYBERGENTS_REQUIRED'].includes(error.code));
  assert.deepEqual(restored.get('load',load.id,f.manager.tenantId),load);assert.equal(restored.list('assignment',f.manager.tenantId).length,0);
  const fresh=await(await receiver.send(command())).json();assert.equal(fresh.bindings[0].held,true);assert.notEqual(fresh.bindings[0].generation,inspected.bindings[0].generation);
  assert.notEqual(recoveryBindingsDigest(fresh.bindings),staleRelease.bindingsDigest);
  assert.equal((await receiver.send(release(fresh))).status,200);
  assert.equal(restored.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,0);
  // Clearing a reviewed local hold still never substitutes for final admission.
  assert.throws(()=>new Operations(restored).execute(f.dispatcher.id,{...attempt,idempotencyKey:randomUUID()}));
  assert.deepEqual(restored.get('load',load.id,f.manager.tenantId),load);assert.equal(restored.list('assignment',f.manager.tenantId).length,0);
 }finally{if(receiver)await receiver.close();if(restored)restored.close();await original.close();}
});

test('native release rejects partial, additional and wrong-generation binding scopes before changing any hold',async t=>{
 const f=await fixture(t);installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.dispatcher.id,connectionId,agentId,fingerprint:'synthetic-first-binding'});installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.manager.id,connectionId,agentId,fingerprint:'synthetic-second-binding'});hold(f);
 const receiver=await serve(f.store);
 try{
  const inspected=await(await receiver.send(command())).json();assert.equal(inspected.bindings.length,2);
  const scopes=[inspected.bindings.slice(0,1),[...inspected.bindings,{tenantId:randomUUID(),actorId:randomUUID(),generation:randomUUID()}],inspected.bindings.map((b,i)=>({...b,generation:i===0?randomUUID():b.generation}))];
  for(const bindings of scopes){assert.equal((await receiver.send(release(inspected,{bindingsDigest:recoveryBindingsDigest(bindings)}))).status,409);assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_bindings WHERE fenced=0').get().n,0);}
  const valid=release(inspected);assert.equal((await receiver.send(valid)).status,200);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_bindings WHERE fenced=0').get().n,2);
  hold(f,'4');assert.equal((await receiver.send(valid)).status,409);assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_bindings WHERE fenced=0').get().n,0);
 }finally{await receiver.close();}
});
