const fs=require('fs/promises'),path=require('path'),express=require('express');const {chromium}=require('playwright');const assert=require('node:assert/strict');
const permissions=require('../permissions');const {filterDashboard}=require('../dashboard-access');
const cat=permissions.catalog();const desired=[cat.marker,'overview.view','menu.overview','dashboard.monthly-sales','dashboard.daily-checklist'];
let caio={id:'caio',name:'Caio Saldanha',email:'caio@example.test',role:'operations',permissions:null,active:true};
const admin={id:'admin',name:'Leandro',email:'leandro@example.test',role:'admin',permissions:null,active:true};
const core={sales:{amount:'100000',target:'150000',days:1},sales_month:{amount:'8300000',days:15},sales_indicators:{gross_cents:'100000'},cash_cents:'500000',payables_cents:'700000',due:{overdue:2,due_soon:1},stock:{expired:0},breakages:{amount_cents:'1000'}};
(async()=>{const app=express();app.use(express.static(path.join(__dirname,'../public')));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});const failures=[];try{
for(const width of [1440,768,390,320]){
 const page=await browser.newPage({viewport:{width,height:1000}});const errors=[];page.on('pageerror',error=>errors.push(error.message));let saved=null;
 await page.route('**/api/**',async route=>{const req=route.request(),url=new URL(req.url());let data=[];
 if(url.pathname==='/api/auth/me')data={csrf:'x',user:{...admin,permissions:[...permissions.effectivePermissions('admin',null)]},units:[{id:'unit',name:'Villa Cruz'}]};
 else if(url.pathname==='/api/admin/permissions')data=cat;
 else if(url.pathname==='/api/admin/users')data=[admin,{id:'template',name:'Modelo de operação',role:'operations',active:true,effective_permissions:[cat.marker,'cash.view','menu.cash','cash.open']},{...caio,effective_permissions:[...permissions.effectivePermissions(caio.role,caio.permissions)]}];
 else if(url.pathname==='/api/admin/users/caio'){saved=req.postDataJSON();caio={...caio,permissions:permissions.normalizePermissions(saved.permissions,saved.role)};data=caio;}
 else if(url.pathname==='/api/dashboard')data=core;
 else if(url.pathname==='/api/dashboard/result')data={gross_revenue_cents:'0',operating_result_cents:'0',expense_groups:{}};
 else if(url.pathname==='/api/dashboard/forecast')data={};
 await route.fulfill({json:data});});
 await page.goto('http://127.0.0.1:'+server.address().port+'/?page=users');
 await page.locator('[data-do="user-edit"][data-id="caio"]').click();
 await page.locator('[data-perm-copy]').selectOption('template');assert(await page.locator('input[value="cash.open"]').isChecked());await page.locator('[data-perm-preset="read"]').click();assert(!(await page.locator('input[value="cash.open"]').isChecked()));assert(await page.locator('input[value="cash.view"]').isChecked());
 await page.locator('[data-perm-filter]').selectOption('dashboard');
 await page.locator('[data-perm-preset="none"]').click();
 await page.locator('input[name="perm"][value="dashboard.monthly-sales"]').check();
 await page.locator('input[name="perm"][value="dashboard.daily-checklist"]').check();
 assert(await page.locator('input[value="menu.overview"]').isChecked());assert(!(await page.locator('input[value="sales.view"]').isChecked()));
 await page.locator('[data-perm-search]').fill('checklist');assert(await page.locator('input[value="dashboard.daily-checklist"]').isVisible());assert(!(await page.locator('input[value="dashboard.monthly-sales"]').isVisible()));await page.locator('[data-perm-search]').fill('');
 for(const zoom of [.8,1,1.25,1.5]){await page.evaluate(z=>document.body.style.zoom=z,zoom);const metrics=await page.evaluate(()=>{const rect=document.querySelector('.modal-backdrop .modal').getBoundingClientRect();const action=document.querySelector('#user-form .form-actions button').getBoundingClientRect();return{width:innerWidth,scroll:document.documentElement.scrollWidth,left:rect.left,right:rect.right,buttonLeft:action.left,buttonRight:action.right}});assert(metrics.scroll<=width,'page overflow '+JSON.stringify(metrics));assert(metrics.left>=-1&&metrics.right<=width+1,'modal overflow '+JSON.stringify(metrics));assert(metrics.buttonLeft>=-1&&metrics.buttonRight<=width+1,'button clipped');}
 await page.evaluate(()=>document.body.style.zoom=1);await page.screenshot({path:'work/permissions-'+width+'.png',fullPage:true});
 await page.locator('#user-form .form-actions button').click();await page.waitForFunction(()=>!document.querySelector('#user-form'));assert(saved);assert.deepEqual([...saved.permissions].sort(),[...desired].sort());assert.deepEqual(errors,[]);console.log('Editor, search, dependencies, save and zoom passed',width);await page.close();
}
const page=await browser.newPage({viewport:{width:1440,height:1000}});const raw=[];await page.route('**/api/**',async route=>{const url=new URL(route.request().url());let data=[];const grants=permissions.effectivePermissions(caio.role,caio.permissions);
 if(url.pathname==='/api/auth/me')data={csrf:'x',user:{...caio,permissions:[...grants]},units:[{id:'unit',name:'Villa Cruz'}]};
 else if(url.pathname==='/api/dashboard')data=filterDashboard(core,grants);
 else if(url.pathname==='/api/dashboard/tasks')data=[{id:'t1',title:'Conferir abertura',stage:'abertura',status:'pending',priority:'normal'}];
 else if(['/api/sales','/api/dre','/api/cash','/api/expenses','/api/bank/accounts','/api/dashboard/series','/api/dashboard/result','/api/dashboard/forecast'].includes(url.pathname))raw.push(url.pathname);
 await route.fulfill({json:data});});
 await page.goto('http://127.0.0.1:'+server.address().port+'/?page=banks');await page.locator('[data-dashboard-block="monthly-sales"]').waitFor();assert(await page.locator('[data-dashboard-block="daily-checklist"]').isVisible());assert.equal(await page.locator('[data-dashboard-block="cash-balance"]').count(),0);assert.equal(await page.locator('.dashboard-sales-metrics').count(),0);assert.equal(await page.locator('[data-action="new-sale"]').count(),0);assert(await page.locator('[data-page="banks"]').evaluate(e=>e.classList.contains('hidden')));assert.deepEqual(raw,[]);await page.screenshot({path:'work/permissions-caio-dashboard.png',fullPage:true});console.log('Restricted dashboard: only selected blocks, no financial module requests, direct navigation blocked');await page.close();
}finally{await browser.close();server.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
