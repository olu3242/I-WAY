const notice=document.querySelector('#notice');
const view=document.querySelector('#admin-view');
const sidebar=document.querySelector('#admin-sidebar');
const menu=document.querySelector('#admin-menu');
const quickFind=document.querySelector('#quick-find');
const dialog=document.querySelector('#record-dialog');
let csrf='',settingsVersion=0,settings={},audit=[],items=[],operationsState={},currentView='overview',activeKind='permission-set';
const kinds=[
 ['permission-set','Permission sets'],['field-security','Field security'],['validation-rule','Validation rules'],
 ['related-tab','Related tabs'],['page-layout','Page layouts'],['business-unit','Business units'],['location','Locations'],
 ['object','Objects'],['field','Fields'],['relationship','Relationships'],['list-view','List views']
];
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const human=value=>String(value??'').replaceAll('_',' ').replaceAll(':',' · ');
const date=value=>value?new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(new Date(value)):'Not recorded';
function say(text,error=false){
 notice.className='admin-notice '+(error?'error-message':'success-message');
 notice.textContent=text;
 notice.setAttribute('role',error?'alert':'status');
 notice.setAttribute('aria-live',error?'assertive':'polite');
 notice.setAttribute('aria-atomic','true');
 notice.focus({preventScroll:true});
}
async function api(path,method='GET',body){
 const r=await fetch(path,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:body===undefined?undefined:JSON.stringify(body)});
 if(r.status===401){location.assign('/login');throw Error('Sign in required')}
 const x=await r.json();
 if(!r.ok||x.ok===false)throw Error(x.code||x.error||'Request failed');
 return x;
}
function recordHeader(title,description,actions=''){
 return '<header class="admin-record-header"><div><p class="admin-eyebrow">Platform Administration</p><h1>'+esc(title)+'</h1><p>'+esc(description)+'</p></div><div class="admin-actions">'+actions+'</div></header>';
}
function metric(label,value){
 return '<article class="admin-metric"><p>'+esc(label)+'</p><strong>'+esc(value)+'</strong></article>';
}
function status(value,error=false,warning=false){
 return '<span class="admin-status '+(error?'admin-status-error':warning?'admin-status-warning':'admin-status-success')+'">'+esc(human(value))+'</span>';
}
async function refreshItems(){
 const response=await api('/api/ops/admin/items?kind='+encodeURIComponent(activeKind));
 items=response.items||[];
 render();
}
async function refreshAudit(){
 const response=await api('/api/ops/admin/audit');
 audit=response.events||[];
}
async function refresh(){
 try{
  const session=await api('/api/ops/state');csrf=session.csrf;
   operationsState=session;
  document.querySelector('#admin-identity').textContent=session.actor.name+' · '+human(session.actor.role);
  const response=await api('/api/ops/admin/settings');
  settingsVersion=response.version;settings=response.settings||{};
  await refreshItems();await refreshAudit();render();
  notice.className='admin-notice';notice.removeAttribute('role');notice.setAttribute('role','status');notice.textContent='Ready';
 }catch(error){say(error.message,true)}
}
function overview(){
 const configurationCount=items.length;
 const kindCounts=kinds.map(([id,label])=>[label,0]);
 return recordHeader('Platform overview','Authoritative company, configuration and audit state.')+
 '<section class="admin-metrics" aria-label="Administration totals">'+
 metric('Configuration records',configurationCount)+metric('Audit events',audit.length)+
 metric('Currency',settings.currency||'Not recorded')+metric('Company version',settingsVersion)+'</section>'+
 '<div class="admin-grid">'+
 '<section class="admin-panel"><div class="admin-panel-header"><h2>Administrative priorities</h2></div>'+
 '<ul class="admin-list"><li><strong>Configuration review</strong><br><span class="muted">'+configurationCount+' records are available for '+esc(kinds.find(([id])=>id===activeKind)?.[1]||'selected configuration')+'.</span></li>'+
 '<li><strong>Recent audit activity</strong><br><span class="muted">'+(audit.length?audit.length+' events recorded in this tenant.':'No audit events recorded.')+'</span></li>'+
 '<li><strong>Workspace operations</strong><br><span class="muted">Return to Operations for loads, assets, workflow and financial work.</span></li></ul></section>'+
 '<aside class="admin-panel"><h2>Company record</h2><dl class="admin-details">'+
 detail('Legal name',settings.legalName||'Not recorded')+detail('Display name',settings.displayName||'Not recorded')+
 detail('Time zone',settings.timeZone||'Not recorded')+detail('DOT number',settings.dotNumber||'Not recorded')+'</dl></aside></div>';
}
function detail(label,value){
 return '<div class="admin-detail"><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>';
}
function company(){
 return recordHeader('Company settings','Tenant identity and operational defaults.')+
 '<div class="admin-grid-equal"><section class="admin-panel"><h2>Details</h2><form id="settings" class="admin-company-form">'+
 '<label for="legalName">Legal name<input id="legalName" name="legalName" value="'+esc(settings.legalName||'')+'" required maxlength="200"></label>'+
 '<label for="displayName">Display name<input id="displayName" name="displayName" value="'+esc(settings.displayName||'')+'" maxlength="200"></label>'+
 '<label for="timeZone">Time zone<input id="timeZone" name="timeZone" value="'+esc(settings.timeZone||'')+'" required></label>'+
 '<label for="currency">Currency<input id="currency" name="currency" value="'+esc(settings.currency||'')+'" required pattern="[A-Z]{3}" maxlength="3"></label>'+
 '<label for="dotNumber">DOT number<input id="dotNumber" name="dotNumber" value="'+esc(settings.dotNumber||'')+'" pattern="[0-9]{1,12}"></label>'+
 '<div class="admin-actions"><button class="admin-button admin-button-primary" type="submit">Save company settings</button></div></form></section>'+
 '<aside class="admin-panel"><h2>Effective access</h2><dl class="admin-details">'+
 detail('Scope','Tenant-scoped')+detail('Authorization','Carrier administration')+detail('Configuration version',settingsVersion)+'</dl></aside></div>';
}
function configuration(){
 const filter=quickFind.value.trim().toLowerCase();
 const filtered=items.filter(item=>[item.id,item.name,JSON.stringify(item)].join(' ').toLowerCase().includes(filter));
 const rows=filtered.map(item=>{
  const technical=item.id||'';
  return '<tr><td><strong>'+esc(item.name||item.id||'Unnamed record')+'</strong></td><td><span class="admin-technical">'+esc(technical)+
   (technical?' <button type="button" class="admin-copy" data-copy="'+esc(technical)+'" aria-label="Copy identifier '+esc(technical)+'">Copy</button>':'')+
   '</span></td><td>'+status('Version '+item.version,item.version<0,false)+'</td><td><button type="button" class="admin-record-button" data-edit="'+esc(item.id)+'">Open record</button></td></tr>';
 }).join('');
 return recordHeader(kinds.find(([id])=>id===activeKind)?.[1]||'Configuration','Records, effective access and audit history.')+
 '<div class="admin-tabs" role="tablist" aria-label="Configuration types">'+kinds.map(([id,label])=>'<button type="button" role="tab" data-kind="'+id+'" aria-selected="'+(id===activeKind?'true':'false')+'">'+esc(label)+'</button>').join('')+'</div>'+
 '<section class="admin-panel"><div class="admin-panel-header"><h2>List view</h2><button type="button" class="admin-button admin-button-primary" id="new-record">New</button></div>'+
 '<div class="admin-table-wrap" tabindex="0" role="region" aria-label="Configuration records"><table><thead><tr><th>Name</th><th>Technical identifier</th><th>State</th><th>Action</th></tr></thead><tbody>'+rows+'</tbody></table></div>'+
 (filtered.length?'':'<p class="admin-empty">No configuration records match this view.</p>')+'</section>';
}
function auditView(){
 const filter=quickFind.value.trim().toLowerCase();
 const filtered=audit.filter(event=>[event.kind,event.operation,event.resourceId,event.version].join(' ').toLowerCase().includes(filter));
 const rows=filtered.map(event=>'<li><strong>'+esc(human(event.operation||event.kind||'Administration event'))+'</strong><br>'+esc(human(event.kind||'Record'))+
 '<time>'+esc(date(event.at))+'</time></li>').join('');
 return recordHeader('Audit history','Append-only administration events for this tenant.')+
 '<div class="admin-grid-equal"><section class="admin-panel"><h2>History</h2>'+(rows?'<ol class="admin-timeline">'+rows+'</ol>':'<p class="admin-empty">No administration audit events are available.</p>')+'</section>'+
 '<aside class="admin-panel"><h2>Retention</h2><dl class="admin-details">'+detail('Scope','Tenant')+detail('Record count',filtered.length)+detail('Source','Administration audit service')+'</dl></aside></div>';
}
function workflowView(){
 const projections=operationsState.lifecycle||[];
 const filter=quickFind.value.trim().toLowerCase();
 const filtered=projections.filter(item=>[item.reference,item.loadStatus,item.invoiceStatus].join(' ').toLowerCase().includes(filter));
 return recordHeader('Seven-stage workflow','Authoritative stage evidence by persisted shipment state.')+
 '<div class="admin-grid-equal">'+filtered.map(item=>'<section class="admin-panel"><div class="admin-panel-header"><h2>'+esc(item.reference||item.loadId)+'</h2>'+status(human(item.loadStatus))+'</div>'+
 '<ol class="admin-lifecycle">'+item.stages.map(stage=>'<li class="admin-lifecycle-stage '+esc(stage.status)+'"><div><strong>'+esc(stage.label)+'</strong><span>'+esc(human(stage.owner))+'</span></div><p>'+esc(stage.detail)+'</p>'+ (stage.timestamp?'<time>'+esc(date(stage.timestamp))+'</time>':'')+'<span class="admin-status '+(stage.status==='completed'?'admin-status-success':stage.status==='pending'||stage.status==='active'?'admin-status-warning':'')+'">'+esc(human(stage.status))+'</span></li>').join('')+'</ol>'+
 '<p class="muted small">Invoice: '+esc(item.invoiceStatus||'Not prepared')+'</p></section>').join('')+'</div>'+
 (filtered.length?'':'<p class="admin-empty">No shipment lifecycle records are visible.</p>');
}
function agentsView(){
 const agents=operationsState.agents||[];
 const triggers=operationsState.agentTriggers||[];
 const knowledge=operationsState.agentKnowledge||[];
 return recordHeader('Agent activity','Actual runtime identities mapped to existing governed capabilities.')+
 '<section class="admin-grid-equal">'+agents.map(agent=>'<article class="admin-panel"><div class="admin-panel-header"><h2>'+esc(agent.name)+'</h2>'+status('Runtime mapped')+'</div>'+
 '<dl class="admin-details">'+detail('Runtime role',agent.runtimeRole)+detail('Scope',agent.scope)+detail('Authority level','L'+agent.authorityLevel+' · '+agent.authorityName)+detail('Lifecycle',agent.lifecycle)+detail('Tool',agent.tool)+detail('Active jobs',agent.activeJobs)+detail('Persisted decisions',agent.decisions)+'</dl>'+
 '<p class="muted small">No autonomous action is permitted from this view.</p></article>').join('')+'</section>'+
 '<section class="admin-panel"><h2>Persisted triggers</h2>'+ (triggers.length?'<ul class="admin-list">'+triggers.map(trigger=> '<li><strong>'+esc(trigger.agent)+' · '+esc(human(trigger.trigger))+'</strong><br><span class="muted">'+esc(trigger.eventKind)+' · '+esc(trigger.eventId)+' · '+esc(human(trigger.status))+'</span><br><span class="small muted">Correlation: '+esc(trigger.handoff?.correlationId||trigger.key)+'</span></li>').join('')+'</ul>':'<p class="admin-empty">No authorized workflow triggers have fired.</p>')+'</section>'+
 '<section class="admin-panel"><h2>Governed learning</h2>'+ (knowledge.length?'<ul class="admin-list">'+knowledge.map(item=>'<li><strong>'+esc(item.agent)+' · '+esc(item.status)+'</strong><br><span class="muted">'+esc(item.knowledgeVersion)+' · '+esc(item.improvementId)+' · '+esc(item.feedbackIds.length+' feedback records')+'</span></li>').join('')+'</ul>':'<p class="admin-empty">No governed knowledge proposals are available.</p>')+'</section>'+
 (!agents.length?'<p class="admin-empty">No authorized runtime agent evidence is visible.</p>':'');
}
function actionsView(){
 const approvals=(operationsState.approvals||[]).filter(item=>item.status==='pending');
 const exceptions=(operationsState.exceptions||[]).filter(item=>item.status==='open');
 const workflows=(operationsState.workflows||[]).filter(item=>['pending','waiting_approval','retry','failed'].includes(item.status));
 const improvements=(operationsState.improvements||[]).filter(item=>item.status==='pending');
 const agentItems=(operationsState.agentDecisions||operationsState.agentdecisions||[]).slice(-20);
 const rows=[
  ...approvals.map(item=>({title:'Approval request',detail:'Load '+esc(item.loadId),status:'Pending',key:item.id})),
  ...exceptions.map(item=>({title:'Operational exception',detail:human(item.type)+' · '+esc(item.reason||''),status:'Open',key:item.id})),
  ...workflows.map(item=>({title:'Workflow '+human(item.checkpoint||item.status),detail:'Load '+esc(item.loadId||''),status:human(item.status),key:item.id})),
  ...improvements.map(item=>({title:'Improvement proposal',detail:esc(item.title||''),status:'Pending approval',key:item.id})),
  ...agentItems.map(item=>({title:'Agent decision '+esc(item.role||''),detail:esc(item.explanation||item.tool||''),status:'Advisory',key:item.id}))
 ];
 return recordHeader('Action center','Consolidated authorized approvals, exceptions, workflow holds and agent recommendations.')+
 '<section class="admin-panel"><div class="admin-panel-header"><h2>Pending actions</h2>'+status(rows.length+' items',false,rows.length>0)+'</div>'+
 (rows.length?'<div class="admin-table-wrap" tabindex="0" role="region" aria-label="Action center items"><table><thead><tr><th>Action</th><th>Context</th><th>Status</th><th>Technical identifier</th></tr></thead><tbody>'+rows.map(row=>'<tr><td><strong>'+esc(row.title)+'</strong></td><td>'+esc(row.detail)+'</td><td>'+status(row.status,false,row.status==='Pending'||row.status==='Open')+'</td><td><span class="admin-technical">'+esc(row.key||'')+'</span></td></tr>').join('')+'</tbody></table></div>':'<p class="admin-empty">No pending actions are available.</p>')+'</section>';
}
function render(){
 if(currentView==='company')view.innerHTML=company();
 else if(currentView==='configuration')view.innerHTML=configuration();
 else if(currentView==='audit')view.innerHTML=auditView();
 else if(currentView==='workflow')view.innerHTML=workflowView();
 else if(currentView==='agents')view.innerHTML=agentsView();
 else if(currentView==='actions')view.innerHTML=actionsView();
 else view.innerHTML=overview();
}
document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>{
 currentView=button.dataset.view;
 document.querySelectorAll('[data-view]').forEach(item=>item.setAttribute('aria-current',item===button?'page':'false'));
 if(innerWidth<=760){sidebar.classList.remove('is-open');menu.setAttribute('aria-expanded','false')}
 render();
}));
menu.addEventListener('click',()=>{
 const open=sidebar.classList.toggle('is-open');
 menu.setAttribute('aria-expanded',String(open));
});
quickFind.addEventListener('input',()=>{if(currentView==='configuration'||currentView==='audit')render()});
view.addEventListener('click',async event=>{
 const kindButton=event.target.closest('[data-kind]');
 if(kindButton){activeKind=kindButton.dataset.kind;await refreshItems();return}
 const edit=event.target.closest('[data-edit]');
 if(edit){
  const item=items.find(x=>x.id===edit.dataset.edit);
  if(!item)return;
  document.querySelector('#record-id').value=item.id;document.querySelector('#version').value=item.version;
  const {id,version,...data}=item;document.querySelector('#data').value=JSON.stringify(data,null,2);
  document.querySelector('#record-dialog-title').textContent='Update '+(item.name||item.id);
  dialog.showModal();
 }
 const copy=event.target.closest('[data-copy]');
 if(copy){
  try{await navigator.clipboard.writeText(copy.dataset.copy);say('Technical identifier copied.')}catch{say('Copy is unavailable in this browser.',true)}
 }
 if(event.target.closest('#new-record')){
  document.querySelector('#record-id').value='';document.querySelector('#version').value='0';document.querySelector('#data').value='{}';
  document.querySelector('#record-dialog-title').textContent='Create configuration';
  dialog.showModal();document.querySelector('#record-id').focus();
 }
});
view.addEventListener('submit',async event=>{
 if(event.target.id!=='settings')return;
 event.preventDefault();
 try{
  const data=Object.fromEntries(new FormData(event.target));for(const key of Object.keys(data))if(!data[key])delete data[key];
  await api('/api/ops/admin/settings','POST',{settings:data,expectedVersion:settingsVersion});
  await refresh();say('Company settings saved.');
 }catch(error){say(error.message,true)}
});
document.querySelector('#record-dialog-close').addEventListener('click',()=>dialog.close());
document.querySelector('#record-dialog-cancel').addEventListener('click',()=>dialog.close());
document.querySelector('#editor').addEventListener('submit',async event=>{
 event.preventDefault();
 try{
  const data=JSON.parse(document.querySelector('#data').value);
  await api('/api/ops/admin/items','POST',{kind:activeKind,id:document.querySelector('#record-id').value,expectedVersion:Number(document.querySelector('#version').value),data});
  dialog.close();await refreshItems();await refreshAudit();render();say('Configuration saved.');
 }catch(error){say(error.message,true)}
});
document.querySelector('#delete').addEventListener('click',async()=>{
 const id=document.querySelector('#record-id').value;if(!id)return;
 if(!confirm('Delete this configuration?'))return;
 try{
  await api('/api/ops/admin/delete','POST',{kind:activeKind,id,expectedVersion:Number(document.querySelector('#version').value)});
  dialog.close();await refreshItems();await refreshAudit();render();say('Configuration deleted.');
 }catch(error){say(error.message,true)}
});
document.querySelector('#admin-signout').addEventListener('click',async event=>{
 event.preventDefault();
 try{await api('/api/ops/logout','POST',{});location.assign('/login')}catch(error){say(error.message,true)}
});
refresh();
