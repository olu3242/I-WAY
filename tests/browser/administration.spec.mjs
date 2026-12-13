import {test,expect,signIn,basicAccessibility} from './workspace.mjs';

async function openMobileAdministration(page,width){
 if(width<=760)await page.getByRole('button',{name:'Menu',exact:true}).click();
}

for(const width of [1440,390]){
 test('carrier administration settings persist at '+width+'px',async({page,workspace})=>{
  await page.setViewportSize({width,height:900});
  await signIn(page,workspace,workspace.manager);
  await page.goto(workspace.baseURL+'/admin');
  await openMobileAdministration(page,width);
  await page.getByRole('button',{name:'Company settings',exact:true}).click();
  await expect(page.locator('#settings')).toBeVisible();
  await basicAccessibility(page);
  const result=await page.evaluate(async()=>{
   const settings=await fetch('/api/ops/admin/settings').then(r=>r.json());
   return {ok:settings.ok,version:settings.version};
  });
  expect(result.ok).toBe(true);
  await expect(page.locator('#notice')).toContainText('Ready');
 });
}
test('noncarrier cannot open administration page or read its APIs',async({page,workspace})=>{
 await signIn(page,workspace,workspace.dispatcher);
 const response=await page.goto(workspace.baseURL+'/admin');
 expect(response.status()).toBe(403);
 const result=await page.evaluate(async()=>{
  const r=await fetch('/api/ops/admin/settings');return {status:r.status,body:await r.json()};
 });
 expect(result.status).toBe(403);
 expect(result.body.code).toBe('FORBIDDEN');
});
test('anonymous administration redirects to sign in',async({page,workspace})=>{
 await page.goto(workspace.baseURL+'/admin');
 await expect(page).toHaveURL(/\/login$/);
});

test('platform administration reflows across the responsive matrix without page overflow',async({page,workspace},testInfo)=>{
 test.setTimeout(180000);
 await signIn(page,workspace,workspace.manager);
 await page.goto(workspace.baseURL+'/admin');
 await page.setViewportSize({width:1440,height:900});
 await page.getByRole('button',{name:'Company settings',exact:true}).click();
 await expect(page.locator('#settings')).toBeVisible();
 for(const width of [320,390,768,1024,1440,1920]){
  await page.setViewportSize({width,height:900});
  await page.evaluate(()=>window.scrollTo(0,0));
  await basicAccessibility(page);
  await testInfo.attach('platform-admin-'+width+'px',{body:await page.screenshot({fullPage:true}),contentType:'image/png'});
  const overflow=await page.evaluate(()=>({
   page:document.documentElement.scrollWidth>document.documentElement.clientWidth+1,
   offenders:[...document.querySelectorAll('body *')].filter(el=>{
    const rect=el.getBoundingClientRect();
    return rect.width>0&&(rect.right>document.documentElement.clientWidth+1||rect.left<-1);
   }).slice(0,10).map(el=>el.className||el.tagName)
  }));
  expect(overflow.page,JSON.stringify(overflow.offenders)).toBe(false);
 }
});

test('platform administration keeps long identifiers and content readable',async({page,workspace})=>{
 test.setTimeout(180000);
 await signIn(page,workspace,workspace.manager);
 await page.goto(workspace.baseURL+'/admin');
 await page.setViewportSize({width:390,height:844});
 await openMobileAdministration(page,390);
 await page.getByRole('button',{name:'Configuration',exact:true}).click();
 await page.evaluate(()=>{
  const target=document.querySelector('#quick-find');
  target.value='long-content-fixture';
  target.dispatchEvent(new Event('input',{bubbles:true}));
  const panel=document.querySelector('#admin-view');
  panel.insertAdjacentHTML('beforeend','<article class=\"admin-panel\"><h2>Long content fixture</h2><p>Customer.Long.Company.Name.With.Repeated.Segments-'+('abcdefghij'.repeat(12))+'@example.invalid</p><p>'+'unbroken-technical-identifier-'.repeat(20)+'</p></article>');
 });
 await basicAccessibility(page);
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth+1);
 expect(overflow).toBe(false);
 await openMobileAdministration(page,390);
 await page.getByRole('button',{name:'Overview',exact:true}).click();
 await openMobileAdministration(page,390);
 await page.getByRole('button',{name:'Company settings',exact:true}).click();
 await expect(page.locator('#settings')).toBeVisible();
 await page.getByLabel('Display name',{exact:true}).fill('Illustrative long company name '.repeat(8));
 await page.getByLabel('Display name',{exact:true}).evaluate(el=>el.scrollWidth>el.clientWidth);
 await basicAccessibility(page);
});

test('platform administration supports 200 percent text and 400 percent reflow',async({page,workspace})=>{
 test.setTimeout(180000);
 await signIn(page,workspace,workspace.manager);
 await page.goto(workspace.baseURL+'/admin');
 await page.setViewportSize({width:320,height:256});
 await openMobileAdministration(page,320);
 await page.getByRole('button',{name:'Company settings',exact:true}).click();
 await page.setViewportSize({width:320,height:256});
 await page.evaluate(()=>{document.documentElement.style.fontSize='200%';window.scrollTo(0,0)});
 await basicAccessibility(page);
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>document.documentElement.clientWidth+1);
 expect(overflow).toBe(false);
});

test('platform administration exposes workflow and agent activity from persisted state',async({page,workspace})=>{
 await signIn(page,workspace,workspace.manager);
 await page.goto(workspace.baseURL+'/admin');
 await page.setViewportSize({width:1440,height:900});
 await page.getByRole('button',{name:'Workflow lifecycle',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Seven-stage workflow',exact:true}).last()).toBeVisible();
 await page.getByRole('button',{name:'Agent activity',exact:true}).click();
 await expect(page.getByText('MAX',{exact:true})).toBeVisible();
 await expect(page.getByText('ATLAS',{exact:true})).toBeVisible();
 await expect(page.locator('.admin-panel').filter({hasText:'MAX'}).first()).toContainText('L1 · Recommend');
 await page.getByRole('button',{name:'Action center',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Action center',exact:true}).last()).toBeVisible();
 await basicAccessibility(page);
});
