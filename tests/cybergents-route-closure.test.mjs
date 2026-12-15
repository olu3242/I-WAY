// Independent internal conformance: actual I-WAY HTTP/domain paths and SQLite
// records, with synthetic principals and loads. No hosted protection is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixture,password} from './helpers/operations-fixture.mjs';
import {createOperationsFeatures} from '../domain/operations-features.mjs';
import {makeOperationsApp} from '../server/operations-app.mjs';
import {installCybergents} from '../server/operations-cybergents.mjs';

const code=expected=>error=>error.code===expected;
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).filter(key=>value[key]!==undefined).sort().map(key=>[key,canonical(value[key])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const install=f=>installCybergents(f.store,{tenantId:f.manager.tenantId,actorId:f.dispatcher.id,connectionId:'controlled-local-connection',agentId:'controlled-local-agent',fingerprint:'controlled-local-credential'});
const validated=f=>f.command(f.dispatcher,'load:validate',f.createLoad());
const assignment=(f,load)=>({action:'load:assign',resourceId:load.id,expectedVersion:load.version,idempotencyKey:randomUUID(),payload:{driverId:f.driver.id,vehicleId:f.vehicle.id,reason:'Synthetic alternative-route conformance'}});
const grant=(f,command)=>{const attempt=randomUUID();f.store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(attempt,f.manager.tenantId,f.dispatcher.id,digest(command),Date.now()+30000);f.store.db.prepare('INSERT INTO cybergents_admissions VALUES(?,?,?)').run(attempt,'1',randomUUID());return attempt;};
const unchanged=(f,load)=>{
 assert.deepEqual(f.store.get('load',load.id,f.manager.tenantId),load);
 assert.equal(f.store.list('assignment',f.manager.tenantId).filter(a=>a.loadId===load.id&&a.status==='active').length,0);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_receipts').get().n,0);
};
async function http(t,f){
 const server=makeOperationsApp({store:f.store,operations:f.ops});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeIdleConnections();}));
 const base='http://127.0.0.1:'+server.address().port;
 async function login(actor){
  const response=await fetch(base+'/api/ops/login',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({username:actor.username,password})});
  assert.equal(response.status,200);const result=await response.json();
  return {origin:base,'content-type':'application/json',cookie:response.headers.get('set-cookie').split(';')[0],'x-csrf-token':result.csrf};
 }
 return {base,login,post:(path,headers,body)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)})};
}

test('installed tenant cannot bypass mandatory assignment through direct domain execution',async t=>{
 const f=await fixture(t);const load=validated(f);install(f);
 const command=assignment(f,load);
 assert.throws(()=>f.ops.execute(f.dispatcher.id,command),code('CYBERGENTS_REQUIRED'));
 assert.throws(()=>f.ops.perform(f.dispatcher,command),code('CYBERGENTS_REQUIRED'));
 unchanged(f,load);
});

test('HTTP restart without connector credentials refuses installed protected assignment',async t=>{
 const f=await fixture(t);const load=validated(f);install(f);
 const app=await http(t,f),headers=await app.login(f.dispatcher);
 const response=await app.post('/api/ops/commands',headers,assignment(f,load));
 assert.equal(response.status,503);assert.equal((await response.json()).code,'CYBERGENTS_FENCE_UNAVAILABLE');unchanged(f,load);
});

test('generic HTTP administration cannot patch a protected load or create a parallel assignment path',async t=>{
 const f=await fixture(t);const load=validated(f);install(f);
 const app=await http(t,f),headers=await app.login(f.manager);
 const denied=await app.post('/api/ops/admin/items',headers,{kind:'load',id:load.id,expectedVersion:load.version,data:{name:'load',driverId:f.driver.id,vehicleId:f.vehicle.id,status:'assigned'}});
 assert.equal(denied.status,403);unchanged(f,load);
 const metadata=await app.post('/api/ops/admin/items',headers,{kind:'object',id:'load-metadata-only',expectedVersion:0,data:{name:'load',label:'Synthetic load metadata',pluralLabel:'Synthetic load metadata',active:true}});
 assert.equal(metadata.status,200);unchanged(f,load);
 const attempt=await app.post('/api/ops/commands',await app.login(f.dispatcher),assignment(f,load));assert.equal(attempt.status,503);unchanged(f,load);
});

test('independently approved capacity extension still encounters the protected assignment gate',async t=>{
 const f=await fixture(t,createOperationsFeatures()),load=validated(f);
 let recommendation=f.command(f.dispatcher,'capacity:recommend',load);
 recommendation=f.command(f.manager,'capacity:decide',recommendation,{decision:'approved',reason:'Synthetic independent application review'});
 install(f);
 assert.throws(()=>f.command(f.dispatcher,'capacity:apply',recommendation,{reason:'Synthetic alternate execution attempt'}),code('CYBERGENTS_REQUIRED'));
 unchanged(f,load);assert.equal(f.store.get('capacityproposal',recommendation.id,f.manager.tenantId).status,'approved');
});

test('execution-grant expiry uses enforcement time even when the business clock is frozen',async t=>{
 const f=await fixture(t,{now:()=>new Date(Date.now()-3600000)}),load=validated(f);install(f);
 const command=assignment(f,load),attempt=randomUUID();
 f.store.db.prepare('INSERT INTO cybergents_grants VALUES(?,?,?,?,?,0)').run(attempt,f.manager.tenantId,f.dispatcher.id,digest(command),Date.now()-1000);
 assert.throws(()=>f.ops.execute(f.dispatcher.id,command),code('CYBERGENTS_REQUIRED'));
 unchanged(f,load);
});

test('a fresh grant cannot authorize nontransactional direct perform or partial receipt failure',async t=>{
 const f=await fixture(t),load=validated(f);install(f);
 const command=assignment(f,load);delete command.idempotencyKey;const attempt=grant(f,command);
 assert.throws(()=>f.ops.perform(f.dispatcher,command),code('CYBERGENTS_REQUIRED'));
 unchanged(f,load);assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,0);
});

test('installed protected identities cannot be changed through generic domain mutators',async t=>{
 const f=await fixture(t),load=validated(f);install(f);
 assert.throws(()=>f.ops.change(f.dispatcher,load,{status:'assigned',driverId:f.driver.id,vehicleId:f.vehicle.id},'load:assign'),code('CYBERGENTS_REQUIRED'));
 assert.throws(()=>f.ops.create(f.dispatcher,'assignment',{loadId:load.id,driverId:f.driver.id,vehicleId:f.vehicle.id,status:'active'},'assignment:create'),code('CYBERGENTS_REQUIRED'));
 f.ops.extensions['synthetic:assign']=(ops,actor)=>ops.change(actor,load,{status:'assigned',driverId:f.driver.id,vehicleId:f.vehicle.id},'load:assign');
 assert.throws(()=>f.ops.execute(f.dispatcher.id,{action:'synthetic:assign',idempotencyKey:randomUUID(),payload:{}}),code('CYBERGENTS_REQUIRED'));
 unchanged(f,load);
});

test('receipt failure rolls back claim consumption and every protected business write',async t=>{
 const f=await fixture(t),load=validated(f);install(f);
 const command=assignment(f,load),attempt=grant(f,command),shipment=f.store.list('shipment',f.manager.tenantId)[0];
 f.store.db.exec("CREATE TRIGGER synthetic_receipt_failure BEFORE INSERT ON cybergents_receipts BEGIN SELECT RAISE(ABORT,'synthetic receipt outage'); END;");
 assert.throws(()=>f.ops.execute(f.dispatcher.id,command),code('STORAGE'));
 unchanged(f,load);assert.deepEqual(f.store.get('shipment',shipment.id,f.manager.tenantId),shipment);
 assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,0);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM commands WHERE key=?').get(command.idempotencyKey).n,0);
 f.store.db.exec('DROP TRIGGER synthetic_receipt_failure');
 const result=f.ops.execute(f.dispatcher.id,command);assert.equal(result.version,load.version+1);
 assert.deepEqual(f.ops.execute(f.dispatcher.id,command),result);
 assert.equal(f.store.list('assignment',f.manager.tenantId).length,1);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_receipts').get().n,1);
 assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,1);
});

test('independent processes consume one installed claim and return the same durable command outcome',async t=>{
 const f=await fixture(t),load=validated(f);install(f);
 const command=assignment(f,load),attempt=grant(f,command);
 const worker=()=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[fileURLToPath(new URL('./helpers/operations-worker.mjs',import.meta.url)),f.path,f.dispatcher.id,JSON.stringify(command)],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',chunk=>output+=chunk);child.on('error',reject);
  child.on('close',()=>{try{resolve(JSON.parse(output))}catch{reject(new Error('Synthetic concurrent worker result unavailable'))}});
 });
 const results=await Promise.all([worker(),worker()]);assert.deepEqual(results,[{ok:true},{ok:true}]);
 assert.equal(f.store.get('load',load.id,f.manager.tenantId).version,load.version+1);
 assert.equal(f.store.list('assignment',f.manager.tenantId).length,1);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM cybergents_receipts').get().n,1);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM commands WHERE key=?').get(command.idempotencyKey).n,1);
 assert.equal(f.store.db.prepare('SELECT used FROM cybergents_grants WHERE attempt_id=?').get(attempt).used,1);
});
