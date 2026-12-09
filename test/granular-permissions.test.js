const {test}=require('node:test');const assert=require('node:assert/strict');
const {effectivePermissions,normalizePermissions,catalog,permissionFor,GRANULAR_MARKER}=require('../permissions');
const {filterDashboard,filterResult}=require('../dashboard-access');
test('permissões antigas mantêm menus e blocos equivalentes, sem ampliar dados financeiros',()=>{
 const old=effectivePermissions('operations',['overview.view','cash.view']);
 assert(old.has('menu.overview'));assert(old.has('dashboard.monthly-sales'));assert(old.has('dashboard.daily-checklist'));
 assert(!old.has('dashboard.open-payables'));assert(!old.has('expenses.view'));
 const split=effectivePermissions('finance',['cash.shift','expenses.pay']);
 assert(split.has('cash.open'));assert(split.has('cash.close'));assert(split.has('expenses.payment_edit'));assert(split.has('expenses.payment_delete'));
});
test('dashboard parcial não concede acesso a vendas, DRE, bancos nem outros blocos',()=>{
 const saved=normalizePermissions([GRANULAR_MARKER,'dashboard.daily-checklist','dashboard.monthly-sales'],'operations');
 const grants=effectivePermissions('operations',saved);
 for(const key of ['overview.view','menu.overview','dashboard.daily-checklist','dashboard.monthly-sales'])assert(grants.has(key));
 for(const key of ['sales.view','dre.view','banks.view','dashboard.sales-target','dashboard.open-payables','tasks.manage'])assert(!grants.has(key));
 assert(!grants.has(permissionFor('GET','/api/sales')));assert(!grants.has(permissionFor('GET','/api/dre')));
 assert(grants.has(permissionFor('GET','/api/dashboard/tasks')));
});
test('revogar um bloco ou menu permanece revogado ao salvar e restaurar a sessão',()=>{
 const saved=normalizePermissions([GRANULAR_MARKER,'overview.view','cash.view','menu.overview'],'finance');
 const grants=effectivePermissions('finance',saved);assert(!grants.has('dashboard.cash-balance'));assert(!grants.has('menu.cash'));
 assert(!grants.has('cash.open'));assert(!grants.has('cash.close'));
 assert(effectivePermissions('admin',[]).has('menu.cash'));
});
test('abrir e fechar caixa, registrar, editar e excluir pagamentos têm controles distintos',()=>{
 assert.equal(permissionFor('POST','/api/cash/open'),'cash.open');assert.equal(permissionFor('POST','/api/cash/close'),'cash.close');
 assert.equal(permissionFor('POST','/api/expenses/e/payments'),'expenses.pay');assert.equal(permissionFor('PATCH','/api/expenses/e/payments/p'),'expenses.payment_edit');assert.equal(permissionFor('DELETE','/api/expenses/e/payments/p'),'expenses.payment_delete');
});
test('o servidor remove informações de blocos não liberados do dashboard',()=>{
 const data={sales:{amount:'123',target:'999',days:1},sales_month:{amount:'456',days:2},sales_indicators:{gross_cents:'900'},breakages:{amount_cents:'80'},payables_cents:'700',cash_cents:'600',cash_open:{shift_name:'Almoço'},due:{overdue:1},stock:{expired:2}};
 const grants=effectivePermissions('operations',normalizePermissions([GRANULAR_MARKER,'dashboard.monthly-sales'],'operations'));
 const result=filterDashboard(data,grants);assert.deepEqual(result.sales_month,data.sales_month);
 for(const key of ['sales_indicators','breakages','cash_cents','payables_cents','due','stock','cash_open'])assert.equal(result[key],null);
 assert.deepEqual(result.sales,{});assert.equal(result.finance_visible,false);
 assert.deepEqual(filterResult({gross_revenue_cents:'100',operating_result_cents:'20',expense_groups:{personnel:'80'},deductions_cents:'5'},new Set(['dashboard.today-result'])),{gross_revenue_cents:'100',operating_result_cents:'20'});
 assert.deepEqual(filterResult({expense_groups:{personnel:'80'},gross_revenue_cents:'100'},new Set(['dashboard.expense-groups'])),{expense_groups:{personnel:'80'}});
});
test('catálogo inclui cada menu e todos os blocos, com dependências explícitas',()=>{
 const cat=catalog();assert.equal(cat.marker,GRANULAR_MARKER);assert(cat.modules.find(m=>m.module==='menus').items.length>=20);assert.equal(cat.modules.find(m=>m.module==='dashboard').items.length,14);
 assert.deepEqual(cat.dependencies['dashboard.daily-checklist'],['overview.view','menu.overview']);
});
test('gráficos autorizados retornam apenas agregados, sem notas, IDs nem canais bloqueados',async()=>{
 const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');const {PGlite}=require('@electric-sql/pglite');const db=new PGlite();
 try{
 await db.exec(`CREATE TABLE sales(unit_id text,sale_date date,channel text,amount_cents bigint,status text,notes text);
 INSERT INTO sales VALUES('unit','2026-12-01','Salão',100,'confirmed','Privado'),('unit','2026-12-02','Salão',200,'confirmed','Privado'),('unit','2026-12-02','Delivery',50,'confirmed','Privado'),('other','2026-12-02','Outro',9000,'confirmed','Privado'),('unit','2026-12-03','Salão',800,'draft','Privado');`);
 const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');const start=source.indexOf("app.get('/api/dashboard/series'"),end=source.indexOf("app.get('/api/dashboard',",start);let handler;
 vm.runInNewContext(source.slice(start,end),{pool:db,validDate:v=>/^\d{4}-\d{2}-\d{2}$/.test(v),localToday:()=> '2026-12-09',routeUnit:async()=>({id:'unit'}),fail:(res,status,message)=>res.status(status).json({error:message}),app:{get:(_path,fn)=>{handler=fn;}}});
 const run=async keys=>{let body,status=200;const grants=new Set(keys);await handler({query:{from:'2026-12-01',to:'2026-12-09'},can:k=>grants.has(k)},{json:data=>{body=data;},status:value=>{status=value;return {json:data=>{body=data;}};}},error=>{throw error;});return{body,status};};
 const daily=await run(['dashboard.daily-sales']);assert.equal(daily.status,200);assert.deepEqual(daily.body.map(r=>r.amount_cents),['100','250']);assert(daily.body.every(r=>r.channel===null&&!('notes'in r)&&!('unit_id'in r)));
 const channels=await run(['dashboard.sales-channels']);assert.equal(channels.body.length,2);assert(channels.body.every(r=>r.sale_date==='2026-12-01'));assert.equal(channels.body.find(r=>r.channel==='Salão').amount_cents,'300');
 assert.equal((await run([])).status,403);
 }finally{await db.close();}
});
