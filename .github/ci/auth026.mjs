import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {createHash,createDecipheriv,createCipheriv,randomBytes} from 'node:crypto';
const expected='d144a96de5f82f70b51f10f8df17d643cbfdaf99',root=process.cwd(),stage=process.argv[2];
const key=Buffer.from(process.env.IWAY_AUTH026_CI_KEY??'','hex');
if(key.length!==32||!['verify','postgres','browser'].includes(stage))throw Error('Certification configuration unavailable');
const manifest=JSON.parse(fs.readFileSync('.github/ci/auth026-manifest.json')),sealed=fs.readFileSync('.github/ci/auth026.bundle.enc');
if(manifest.sourceSha!==expected||createHash('sha256').update(sealed).digest('hex')!==manifest.encryptedSha256)throw Error('Package integrity failure');
const decipher=createDecipheriv('aes-256-gcm',key,sealed.subarray(0,12));decipher.setAuthTag(sealed.subarray(12,28));
const plain=Buffer.concat([decipher.update(sealed.subarray(28)),decipher.final()]);
if(createHash('sha256').update(plain).digest('hex')!==manifest.bundleSha256)throw Error('Source package mismatch');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'iway-auth026-'));fs.chmodSync(temp,0o700);
const bundle=path.join(temp,'source.bundle');fs.writeFileSync(bundle,plain,{mode:0o600});
const source=path.join(temp,'source'),env={...process.env};for(const n of Object.keys(env))if(/TOKEN|SECRET|KEY/i.test(n))delete env[n];
const logs=[],results=[];
function run(label,cmd,args,cwd=source){
 const r=spawnSync(cmd,args,{cwd,env,encoding:'utf8',maxBuffer:64*1024*1024,timeout:25*60*1000});
 logs.push({label,exitCode:r.status,signal:r.signal,stdout:r.stdout??'',stderr:r.stderr??'',executionError:r.error?String(r.error.code??'execution_failed'):null});
 results.push({label,exitCode:r.status,signal:r.signal});
 console.log(JSON.stringify({sourceSha:expected,stage,label,exitCode:r.status,signal:r.signal}));
 return r.status===0;
}
let success=false;
try{
 if(!run('import exact approved source','git',['clone','--quiet','--branch','fix/auth-access-012-013-20261129','--single-branch',bundle,source],temp))throw Error('Source import failed');
 const head=spawnSync('git',['rev-parse','HEAD'],{cwd:source,encoding:'utf8'});
 if(head.stdout.trim()!==expected)throw Error('Source SHA differs');
 if(!run('locked dependencies','npm',['ci','--ignore-scripts']))throw Error('Dependency installation failed');
 if(stage==='verify'){
  if(!run('merge conflict scan','node',['scripts/check-merge-conflicts.mjs']))throw Error('Conflict scan failed');
  if(!run('npm run verify','npm',['run','verify']))throw Error('Repository verification failed');
  if(!run('Deno and native Edge regression','npm',['run','test:edge']))throw Error('Edge verification failed');
  if(!run('support route integration','node',['--test','tests/r2-app-support-integration.test.mjs']))throw Error('Support verification failed');
 }else if(stage==='postgres'){
  env.IWAY_BROWSER_DURABLE_OPT_IN='true';env.IWAY_DURABLE_LOCAL_OPT_IN='true';env.IWAY_LOCAL_PG_BIN='/usr/lib/postgresql/16/bin';env.IWAY_LOCAL_OPENSSL='/usr/bin/openssl';
  for(const file of ['tests/local/admin-user-grants.postgres.mjs','tests/local/setup-identity-monitor.postgres.mjs','tests/local/durable-operations-postgres.test.mjs'])if(!run(file,'node',['--test',file]))throw Error('Database verification failed');
 }else{
  if(!run('browser binaries','npx',['playwright','install','--with-deps','chromium','webkit']))throw Error('Browser installation failed');
  env.IWAY_BROWSER_DURABLE_OPT_IN='true';env.IWAY_LOCAL_PG_BIN='/usr/lib/postgresql/16/bin';env.IWAY_LOCAL_OPENSSL='/usr/bin/openssl';env.IWAY_BROWSER_EVIDENCE_DIR='dist/auth026-ci';
  if(!run('Chromium and WebKit acceptance','npx',['playwright','test','--config','playwright.auth-access.config.mjs']))throw Error('Browser verification failed');
 }
 const dirty=spawnSync('git',['status','--porcelain'],{cwd:source,encoding:'utf8'});
 if(dirty.stdout.trim())throw Error('Tracked source drift during verification');
 success=true;
}catch{console.log(JSON.stringify({sourceSha:expected,stage,status:'FAILED',details:'Confidential logs retained encrypted; no credentials or account evidence published'}));}
finally{
 const output=path.join(root,'certification-output',stage);fs.mkdirSync(output,{recursive:true});
 const summary={sourceSha:expected,ciCommitSha:process.env.GITHUB_SHA??null,stage,status:success?'PASS':'FAIL',finishedAt:new Date().toISOString(),results,scope:'Remote exact-source certification with synthetic identities and disposable PostgreSQL; no hosted acceptance or deployment'};
 fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(summary,null,2));
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv),ciphertext=Buffer.concat([cipher.update(JSON.stringify({summary,logs})),cipher.final()]);
 fs.writeFileSync(path.join(output,'logs.enc'),Buffer.concat([iv,cipher.getAuthTag(),ciphertext]));
 console.log(JSON.stringify(summary));fs.rmSync(temp,{recursive:true,force:true});
}
process.exitCode=success?0:1;
