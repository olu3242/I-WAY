import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './helpers/operations-fixture.mjs';
import {makeOperationsApp} from '../server/operations-app.mjs';
import {installCybergents} from '../server/operations-cybergents.mjs';
import {applyCybergentsFence} from '../server/operations-cybergents-fencing.mjs';
import {controlHeaders,isRecoveryAcknowledgement,recoveryBindingsDigest,verifyControl} from '../server/vendor/cybergents/operations-protocol.mjs';
const workspaceId=randomUUID(),connectionId=randomUUID(),agentId='synthetic-reviewed-agent';
const key={keyId:'synthetic-recovery-key',secret:'synthetic-reviewed-recovery-secret-at-least-32',workspaceId};
const request=(action='inspect',patch={})=>({protocol:1,kind:'recovery',action,requestId:randomUUID(),nonce:randomUUID(),workspaceId,connectionId,agentId,proposalHash:'a'.repeat(64),...patch});
async function setup(t){
 const f=await fixture(t);
 installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.dispatcher.id,connectionId,agentId,fingerprint:'old-synthetic-identity'});
 applyCybergentsFence(f.store,{contract:3,requestId:randomUUID(),nonce:randomUUID(),workspaceId,connectionId,agentId,epoch:'2',incidentRef:'INC-SYNTHETIC',action:'hold'});
 const server=makeOperationsApp({store:f.store,operations:f.ops,recoveryControl:{[connectionId]:key}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();}));
 const send=async(body,override={})=>fetch('http://127.0.0.1:'+server.address().port+'/api/ops/security/recovery',{method:'POST',headers:{...controlHeaders('CG-RECOVERY/1',key.keyId,key.secret,body),...override},body:JSON.stringify(body)});
 const release=()=>request('release',{expectedEpoch:'2',epoch:'3',fingerprint:'new-synthetic-identity',approvedUntil:new Date(Date.now()+120000).toISOString(),bindingsDigest:recoveryBindingsDigest([{tenantId:f.manager.tenantId,actorId:f.dispatcher.id,generation:f.store.db.prepare('SELECT recovery_generation FROM cybergents_bindings WHERE actor_id=?').get(f.dispatcher.id).recovery_generation}])});
 return{...f,send,release};
}
test('reviewed recovery authenticates workspace/connection and never accepts cookie authority or a raw hold clear',async t=>{
 const f=await setup(t),body=request();
 assert.equal((await f.send(body,{'cg-control-signature':'a'.repeat(43)})).status,401);
 assert.equal((await f.send({...body,workspaceId:randomUUID()})).status,401);
 assert.throws(()=>f.store.db.prepare('UPDATE cybergents_bindings SET fenced=0,enforcement_epoch=?').run('3'),/Fencing authority/);
 assert.equal(f.store.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,1);
});
test('release advances epoch, burns old grants, removes old assignment authority and returns a signed durable readback',async t=>{
 const f=await setup(t),body=f.release();
 const inspection=await(await f.send(request())).json();assert.equal(inspection.bindings[0].held,true);
 f.store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(randomUUID(),f.manager.tenantId,f.dispatcher.id,'b'.repeat(64),Date.now()+30000);
 const response=await f.send(body),ack=await response.json();assert.equal(response.status,200);
 assert.equal(isRecoveryAcknowledgement(ack,body),true);
 assert.equal(verifyControl('CG-RECOVERY-ACK/1',key.keyId,key.secret,response.headers.get('cg-control-timestamp'),response.headers.get('cg-control-signature'),ack),true);
 assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants').get().used,1);
 assert.deepEqual({...f.store.db.prepare('SELECT enforcement_epoch,fenced,fingerprint,assignment_id FROM cybergents_bindings').get()},{enforcement_epoch:'3',fenced:0,fingerprint:body.fingerprint,assignment_id:null});
 const count=f.store.db.prepare("SELECT count(*) n FROM audit WHERE action='security:reviewed_recovery'").get().n;
 assert.equal((await f.send(body)).status,200);assert.equal(f.store.db.prepare("SELECT count(*) n FROM audit WHERE action='security:reviewed_recovery'").get().n,count);
});
test('stale, expired, conflicting and superseded releases fail closed without reversing containment',async t=>{
 const f=await setup(t);
 assert.equal((await f.send({...f.release(),expectedEpoch:'1'})).status,409);
 assert.equal((await f.send({...f.release(),approvedUntil:new Date(Date.now()-1000).toISOString()})).status,403);
 const body=f.release();assert.equal((await f.send(body)).status,200);
 assert.equal((await f.send({...body,fingerprint:'other-synthetic-identity'})).status,409);
 applyCybergentsFence(f.store,{contract:3,requestId:randomUUID(),nonce:randomUUID(),workspaceId,connectionId,agentId,epoch:'4',incidentRef:'INC-NEW',action:'hold'});
 assert.equal((await f.send(body)).status,409);assert.equal(f.store.db.prepare('SELECT fenced,enforcement_epoch FROM cybergents_bindings').get().enforcement_epoch,'4');
});
test('restored tenant inspection quarantines sibling bindings before one reviewed recovery may resume',async t=>{
 const f=await setup(t);
 installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.manager.id,connectionId:randomUUID(),agentId:'synthetic-sibling',fingerprint:'synthetic-sibling-identity'});
 f.store.db.prepare("UPDATE cybergents_tenants SET mode='suspended'").run();
 assert.equal((await f.send(request())).status,200);
 const sibling=f.store.db.prepare('SELECT fenced,enforcement_epoch FROM cybergents_bindings WHERE actor_id=?').get(f.manager.id);
 assert.deepEqual({...sibling},{fenced:1,enforcement_epoch:'2'});
 assert.equal((await f.send(f.release())).status,200);
 assert.equal(f.store.db.prepare('SELECT fenced FROM cybergents_bindings WHERE actor_id=?').get(f.manager.id).fenced,1);
});
