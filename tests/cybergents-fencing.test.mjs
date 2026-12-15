import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture,password} from './helpers/operations-fixture.mjs';
import {makeOperationsApp} from '../server/operations-app.mjs';
import {installCybergents,lookupCybergentsReceipt} from '../server/operations-cybergents.mjs';
import {applyCybergentsFence,fencingSignature,validFencingEpoch} from '../server/operations-cybergents-fencing.mjs';
import {OperationsStore} from '../server/operations-store.mjs';
import {startLocalOperations} from '../scripts/operations-start.mjs';
const connection=randomUUID(),secret='synthetic-fencing-control-secret-32-bytes-only',keyId='synthetic-control-key';
const keys={[connection]:{keyId,secret}};
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>[key,canonical(value[key])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const code=expected=>error=>error.code===expected;
const body=(agent='controlled-agent-a',epoch='2')=>({contract:3,requestId:randomUUID(),nonce:randomUUID(),workspaceId:randomUUID(),connectionId:connection,agentId:agent,epoch,incidentRef:'INC-SYNTHETIC',action:'hold'});
const bind=(f,actor=f.dispatcher,agent='controlled-agent-a')=>installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:actor.id,connectionId:connection,agentId:agent,fingerprint:'opaque-synthetic-credential'});
const command=(f,load)=>({action:'load:assign',resourceId:load.id,expectedVersion:load.version,idempotencyKey:randomUUID(),payload:{driverId:f.driver.id,vehicleId:f.vehicle.id,reason:'Synthetic coordinated fencing test'}});
const grant=(f,c,actor=f.dispatcher,epoch='1')=>{const attempt=randomUUID();f.store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(attempt,actor.tenantId,actor.id,digest(c),Date.now()+30000);f.store.db.prepare('INSERT INTO cybergents_admissions VALUES(?,?,?)').run(attempt,epoch,randomUUID());return attempt;};
async function app(t,f,fencingControl=keys){const server=makeOperationsApp({store:f.store,operations:f.ops,fencingControl});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();}));return{url:'http://127.0.0.1:'+server.address().port};}
async function send(url,value,{timestamp=String(Math.floor(Date.now()/1000)),signature,headers={}}={}){return fetch(url+'/api/ops/security/fence',{method:'POST',headers:{'content-type':'application/json','cg-fence-key-id':keyId,'cg-fence-timestamp':timestamp,'cg-fence-signature':signature??fencingSignature('CG-FENCE/3',keyId,secret,timestamp,value),...headers},body:JSON.stringify(value)});}

test('fencing endpoint requires strict connection-scoped MAC rather than cookie or origin authority',async t=>{
 const f=await fixture(t);bind(f);const {url}=await app(t,f),value=body();
 for(const options of [{signature:'a'.repeat(43)},{timestamp:String(Math.floor(Date.now()/1000)-31)},{headers:{'cg-fence-key-id':'wrong-key'}}])assert.equal((await send(url,value,options)).status,401);
 const unauthenticated=await fetch(url+'/api/ops/security/fence',{method:'POST',headers:{origin:url,'content-type':'application/json',cookie:'iway_ops=not-authority'},body:JSON.stringify(value)});assert.equal(unauthenticated.status,401);
 const wrongScope={...value,connectionId:randomUUID()};assert.equal((await send(url,wrongScope)).status,401);
 assert.equal(f.store.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,0);assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_fence_receipts').get().n,0);
});

test('actual signed fencing commits monotonically, signs readback, and retries exact requests without duplicate audit',async t=>{
 const f=await fixture(t);bind(f);const load=f.command(f.dispatcher,'load:validate',f.createLoad()),c=command(f,load),attempt=grant(f,c),{url}=await app(t,f),value=body();
 const response=await send(url,value);assert.equal(response.status,200);const ack=await response.json(),timestamp=response.headers.get('cg-fence-timestamp');assert.equal(response.headers.get('cg-fence-signature'),fencingSignature('CG-FENCE-ACK/3',keyId,secret,timestamp,ack));
 assert.equal(ack.epoch,'2');assert.equal(ack.bindings[0].epoch,'2');assert.equal(ack.bindings[0].held,true);assert.equal(ack.bindings[0].invalidatedGrants,1);assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,1);
 assert.throws(()=>f.ops.execute(f.dispatcher.id,c),code('CYBERGENTS_FENCED'));assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,load.version);assert.equal(lookupCybergentsReceipt(f.store,f.manager.tenantId,f.dispatcher.id,c.idempotencyKey),null);
 const audit=f.store.db.prepare("SELECT count(*) n FROM audit WHERE action='security:fence'").get().n;
 const replay=await(await send(url,value)).json();assert.deepEqual({...replay,observedAt:ack.observedAt,bindings:replay.bindings.map((binding,index)=>({...binding,auditSequence:ack.bindings[index].auditSequence}))},ack);assert.ok(replay.bindings[0].auditSequence>=ack.bindings[0].auditSequence);assert.equal(f.store.db.prepare("SELECT count(*) n FROM audit WHERE action='security:fence'").get().n,audit);
 assert.equal((await send(url,{...value,epoch:'3'})).status,409);assert.equal((await send(url,{...value,requestId:randomUUID()})).status,409);
 const higher=await(await send(url,body('controlled-agent-a','4'))).json();assert.equal(higher.bindings[0].epoch,'4');const lower=await(await send(url,body('controlled-agent-a','2'))).json();assert.equal(lower.epoch,'2');assert.equal(lower.bindings[0].epoch,'4');
 assert.throws(()=>f.store.db.exec("UPDATE cybergents_bindings SET enforcement_epoch='1'"),/cannot be lowered/);assert.throws(()=>f.store.db.exec('UPDATE cybergents_bindings SET fenced=0'),/cannot be lowered/);assert.throws(()=>bind(f),code('CYBERGENTS_FENCED'));
});

test('one held binding does not remove an unrelated binding or its valid admitted operation',async t=>{
 const f=await fixture(t);bind(f);bind(f,f.otherDispatcher,'controlled-agent-b');const affected=f.command(f.dispatcher,'load:validate',f.createLoad());
 const affectedCommand=command(f,affected);grant(f,affectedCommand);
 const ownLoad=f.ops.execute(f.manager.id,{action:'load:create',idempotencyKey:randomUUID(),payload:{reference:'SYNTHETIC-OTHER',customer:'Synthetic customer',dispatcherId:f.otherDispatcher.id,commodity:'Synthetic packages',weightLb:1000,rateCents:0,charges:[],factored:false,stops:[{type:'pickup',location:'Synthetic pickup',at:'2026-11-02T14:00:00.000Z'},{type:'delivery',location:'Synthetic delivery',at:'2026-11-03T16:00:00.000Z'}]}});
 const validated=f.command(f.otherDispatcher,'load:validate',ownLoad),unaffectedCommand=command(f,validated);grant(f,unaffectedCommand,f.otherDispatcher);
 const ack=applyCybergentsFence(f.store,body());assert.equal(ack.bindings.length,1);assert.equal(ack.bindings[0].actorId,f.dispatcher.id);
 assert.throws(()=>f.ops.execute(f.dispatcher.id,affectedCommand),code('CYBERGENTS_FENCED'));
 const result=f.ops.execute(f.otherDispatcher.id,unaffectedCommand);assert.equal(result.status,'assigned');assert.equal(f.store.db.prepare('SELECT fenced,enforcement_epoch FROM cybergents_bindings WHERE actor_id=?').get(f.otherDispatcher.id).fenced,0);assert.ok(lookupCybergentsReceipt(f.store,f.manager.tenantId,f.otherDispatcher.id,unaffectedCommand.idempotencyKey));
});

test('mutation before acknowledged fencing stays one completed effect and receipt reconciliation remains available',async t=>{
 const f=await fixture(t);bind(f);const load=f.command(f.dispatcher,'load:validate',f.createLoad()),c=command(f,load),attempt=grant(f,c),result=f.ops.execute(f.dispatcher.id,c),receipt=lookupCybergentsReceipt(f.store,f.manager.tenantId,f.dispatcher.id,c.idempotencyKey);
 const ack=applyCybergentsFence(f.store,body());assert.equal(ack.bindings[0].invalidatedGrants,0);assert.ok(receipt.audit_sequence<ack.bindings[0].auditSequence);assert.equal(receipt.attempt_id,attempt);assert.deepEqual(f.ops.execute(f.dispatcher.id,c),result);assert.deepEqual(lookupCybergentsReceipt(f.store,f.manager.tenantId,f.dispatcher.id,c.idempotencyKey),receipt);assert.equal(f.store.list('assignment',f.manager.tenantId).length,1);
});

function worker(file,args){return new Promise((resolve,reject)=>{const child=spawn(process.execPath,[fileURLToPath(new URL(file,import.meta.url)),...args],{windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',chunk=>output+=chunk);child.on('error',reject);child.on('close',()=>{try{resolve(JSON.parse(output))}catch{reject(new Error('Synthetic fencing worker result unavailable'))}});});}
test('independent-process admission versus fence has an auditable SQLite winner without post-ack execution',async t=>{
 const f=await fixture(t);bind(f);const load=f.command(f.dispatcher,'load:validate',f.createLoad()),c=command(f,load);grant(f,c);
 const [mutation,fence]=await Promise.all([worker('./helpers/operations-worker.mjs',[f.path,f.dispatcher.id,JSON.stringify(c)]),worker('./helpers/cybergents-fence-worker.mjs',[f.path,JSON.stringify(body())])]);assert.equal(fence.ok,true);
 const receipt=lookupCybergentsReceipt(f.store,f.manager.tenantId,f.dispatcher.id,c.idempotencyKey);
 if(mutation.ok){assert.ok(receipt);assert.ok(receipt.audit_sequence<fence.ack.bindings[0].auditSequence);assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,load.version+1);}else{assert.equal(mutation.code,'CYBERGENTS_FENCED');assert.equal(receipt,null);assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,load.version);}
 assert.equal(f.store.db.prepare('SELECT fenced FROM cybergents_bindings').get().fenced,1);assert.throws(()=>f.ops.execute(f.dispatcher.id,{...c,idempotencyKey:randomUUID()}),code('CYBERGENTS_FENCED'));
});

test('legacy local grants without final-admission proof and malformed or overflowed epochs fail closed',async t=>{
 const f=await fixture(t);bind(f);const load=f.command(f.dispatcher,'load:validate',f.createLoad()),c=command(f,load),attempt=randomUUID();f.store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(attempt,f.manager.tenantId,f.dispatcher.id,digest(c),Date.now()+30000);assert.throws(()=>f.ops.execute(f.dispatcher.id,c),code('CYBERGENTS_REQUIRED'));
 for(const epoch of ['0','01','-1','9223372036854775808','18446744073709551617',1,null])assert.equal(validFencingEpoch(epoch),false);assert.equal(validFencingEpoch('9223372036854775807'),true);
 assert.throws(()=>applyCybergentsFence(f.store,body('controlled-agent-a','9223372036854775808')),code('CYBERGENTS_FENCE_REQUEST'));
 const reopened=new OperationsStore(f.path);try{assert.equal(reopened.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,1);}finally{reopened.close();}
});

test('missing mandatory local control blocks fresh HTTP execution and CG-enabled startup while completed receipts stay readable',async t=>{
 const f=await fixture(t);bind(f);const load=f.command(f.dispatcher,'load:validate',f.createLoad()),c=command(f,load);grant(f,c);const {url}=await app(t,f,null);
 const login=await fetch(url+'/api/ops/login',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({username:f.dispatcher.username,password})});assert.equal(login.status,200);const session=await login.json(),headers={origin:url,'content-type':'application/json',cookie:login.headers.get('set-cookie').split(';')[0],'x-csrf-token':session.csrf};
 const send=value=>fetch(url+'/api/ops/commands',{method:'POST',headers,body:JSON.stringify(value)});
 const denied=await send(c);assert.equal(denied.status,503);assert.equal((await denied.json()).code,'CYBERGENTS_FENCE_UNAVAILABLE');assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,load.version);
 await assert.rejects(()=>startLocalOperations({databasePath:f.path,port:0,cybergentsConfiguration:{baseUrl:'http://127.0.0.1:1',decisionsKey:'synthetic',outcomesKey:'synthetic'}}),/Mandatory downstream fencing control/);
 await assert.rejects(()=>startLocalOperations({databasePath:f.path,port:0,cybergentsConfiguration:{baseUrl:'http://127.0.0.1:1',decisionsKey:'synthetic',outcomesKey:'synthetic',fencingControl:{[randomUUID()]:{keyId,secret}}}}),/Mandatory downstream fencing control/);
 const committed=f.ops.execute(f.dispatcher.id,c);assert.equal((await send(c)).status,200);assert.equal((await send({...c,payload:{...c.payload,reason:'Changed historical input'}})).status,409);assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,committed.version);assert.equal(f.store.list('assignment',f.manager.tenantId).length,1);
});
