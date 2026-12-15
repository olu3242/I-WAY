import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {OperationsStore} from '../server/operations-store.mjs';
import {createOperationsFeatures,runFeatureTick} from '../domain/operations-features.mjs';
import {Operations} from '../domain/operations.mjs';
import {makeOperationsApp} from '../server/operations-app.mjs';
import {createCybergentsConnector,installCybergents} from '../server/operations-cybergents.mjs';
import {fencingControlKeys} from '../server/operations-cybergents-fencing.mjs';
import {recoveryHandler} from '../server/operations-cybergents-recovery.mjs';

// Dependencies are injectable only through this server module, never through HTTP or persisted job payloads.
export async function startLocalOperations({databasePath,port=4180,intervalMs=1000,runTick=runFeatureTick,logger=console,cybergentsConfiguration}){
 if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Invalid local operations port');
 if(!Number.isInteger(intervalMs)||intervalMs<10||intervalMs>60000)throw new Error('Invalid local checkpoint interval');
 if(typeof databasePath!=='string'||!databasePath)throw new Error('A local operations database path is required');
 const store=new OperationsStore(resolve(databasePath));
 let cybergents;
 try{
  const controls=fencingControlKeys(cybergentsConfiguration?.fencingControl);
  recoveryHandler(cybergentsConfiguration?.recoveryControl,controls);
  cybergents=cybergentsConfiguration?createCybergentsConnector(cybergentsConfiguration):undefined;
  if(cybergentsConfiguration?.binding)installCybergents(store,cybergentsConfiguration.binding);
  if(cybergentsConfiguration&&!controls?.size)throw new Error('Mandatory downstream fencing control is not configured');
  if(cybergentsConfiguration&&store.db.prepare("SELECT DISTINCT b.connection_id FROM cybergents_bindings b JOIN cybergents_tenants t ON t.tenant_id=b.tenant_id WHERE t.mode='enforced' AND b.fenced=0").all().some(binding=>!controls.has(binding.connection_id)))throw new Error('Mandatory downstream fencing control is not configured for an installed binding');
 }catch(error){store.close();throw error;}
 const operations=new Operations(store,createOperationsFeatures()),server=makeOperationsApp({store,operations,cybergents,fencingControl:cybergentsConfiguration?.fencingControl,recoveryControl:cybergentsConfiguration?.recoveryControl,logSink:event=>logger.info?.(JSON.stringify(event))});
 let currentTick=null,stopping=false,worker=null,shutdownPromise=null,lastTelemetry=0;
 const triggerTick=()=>{
  if(stopping||currentTick)return;
  currentTick=Promise.resolve().then(()=>runTick(operations)).then(async()=>{
   if(cybergents){const recovered=await cybergents.reconcileOutcomes(store);if(recovered.failed)logger.error('Security outcome reconciliation requires operator review.');}
   if(cybergents&&Date.now()-lastTelemetry>=300000){await cybergents.publishTelemetry(store);lastTelemetry=Date.now();}
  })
   .catch(()=>logger.error('Local workflow checkpoint deferred; no partial write committed.'))
   .finally(()=>{currentTick=null});
 };
 const shutdown=()=>{
  if(shutdownPromise)return shutdownPromise;
  stopping=true;clearInterval(worker);
  const inFlight=currentTick??Promise.resolve();
  const httpClosed=new Promise((accept,reject)=>server.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):accept()));
  server.closeIdleConnections();
  shutdownPromise=(async()=>{
   // Adapters enforce their own timeouts. Keep persistence open until the captured checkpoint has finished.
   const results=await Promise.allSettled([httpClosed,inFlight]);
   store.close();
   const failed=results.find(result=>result.status==='rejected');
   if(failed)throw new Error('Local operations shutdown did not complete cleanly');
  })();
  return shutdownPromise;
 };
 try{
  await new Promise((accept,reject)=>{
   const onError=error=>reject(error);server.once('error',onError);
   server.listen(port,'127.0.0.1',()=>{server.off('error',onError);accept()});
  });
 }catch{
  store.close();throw new Error('Local operations server could not listen');
 }
 worker=setInterval(triggerTick,intervalMs);
 return {server,store,operations,shutdown};
}
async function main(){
 let cybergentsConfiguration;
 if(process.env.CG_BASE_URL){
  if(!process.env.CG_DECISIONS_KEY||!process.env.CG_OUTCOMES_KEY)throw new Error('Complete security connector credentials are required');
  const governance=process.env.CG_ASSIGNMENT_ID?{assignmentId:process.env.CG_ASSIGNMENT_ID,assignmentRevision:Number(process.env.CG_ASSIGNMENT_REVISION),assignmentRunId:process.env.CG_ASSIGNMENT_RUN_ID,deploymentId:process.env.CG_DEPLOYMENT_ID}:undefined;
  const binding=process.env.CG_INSTALL==='1'?{tenantId:process.env.CG_TENANT_ID,actorId:process.env.CG_ACTOR_ID,connectionId:process.env.CG_CONNECTION_ID,agentId:process.env.CG_AGENT_ID,fingerprint:process.env.CG_FINGERPRINT,governance}:undefined;
  cybergentsConfiguration={baseUrl:process.env.CG_BASE_URL,decisionsKey:process.env.CG_DECISIONS_KEY,outcomesKey:process.env.CG_OUTCOMES_KEY,discoveryKey:process.env.CG_DISCOVERY_KEY,binding,fencingControl:process.env.CG_FENCING_CONTROL_KEYS,recoveryControl:process.env.CG_RECOVERY_CONTROL_KEYS};
 }
 const app=await startLocalOperations({databasePath:process.env.IWAY_OPS_DB??'data/operations.sqlite',port:Number(process.env.IWAY_OPS_PORT??4180),cybergentsConfiguration});
 console.log('I-way local operations: http://127.0.0.1:'+app.server.address().port+' (not hosted-certified)');
 const stop=()=>{app.shutdown().then(()=>process.exit(0),()=>{console.error('Local operations shutdown failed');process.exit(1)})};
 for(const signal of ['SIGTERM','SIGINT'])process.on(signal,stop);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 main().catch(()=>{console.error('Local operations startup failed');process.exitCode=1});
}
