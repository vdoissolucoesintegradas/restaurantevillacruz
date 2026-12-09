const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');const {PGlite}=require('@electric-sql/pglite');const {createExpensePaymentService}=require('../expense-payments');
const today='2026-12-08';
test('notas: valor de cada parcela é editável e a soma precisa bater com o total',async()=>{
 const db=new PGlite();try{
 for(const name of fs.readdirSync(path.join(__dirname,'../migrations')).filter(n=>n.endsWith('.sql')).sort())await db.exec(fs.readFileSync(path.join(__dirname,'../migrations',name),'utf8'));
 await db.exec("INSERT INTO business_units(id,name) VALUES('u','Villa Cruz');INSERT INTO users(id,name,email,password_hash,role) VALUES('usr','Ana','ana@test.local','hash','owner');INSERT INTO suppliers(id,unit_id,name,created_by) VALUES('supplier','u','Fornecedor','usr');");
 const parseMoney=v=>{const n=Number(String(v).replace(',','.'));return Number.isFinite(n)?Math.round(n*100):null;},text=(v,n)=>String(v||'').trim().slice(0,n),validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(v||''),audit=async()=>{};
 const deps={parseMoney,text,validDate,localToday:()=>today,crypto,id:()=>crypto.randomUUID(),periodIsClosed:async()=>false,audit};const service=createExpensePaymentService(deps);
 const inTx=async fn=>{await db.exec('BEGIN');try{const r=await fn(db);await db.exec('COMMIT');return r;}catch(e){await db.exec('ROLLBACK');throw e;}};
 const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8'),patchStart=source.indexOf("app.patch('/api/expenses/:id',"),end=source.indexOf('\n});',patchStart)+4;
 const handlers={};
 vm.runInNewContext(source.slice(source.indexOf("const businessObjectValues"),source.indexOf("function normalizeExpenseDueStatusOverride"))+source.slice(source.indexOf("function expenseSchedule"),end),{...deps,...service,launchResponsible:async()=>({}),pool:db,inTx,app:{post:(_p,_a,h)=>handlers.post=h,patch:(_p,_a,h)=>handlers.patch=h},allow:()=>()=>{},routeUnit:async()=>({id:'u'}),fail:(res,status,message)=>res.status(status).json({error:message}),normalizeExpenseDueStatusOverride:()=>null,paymentMethodLabel:async(_u,v)=>v});
 const call=async(handler,body,params={})=>{let status=200,response;await handler({body,params,session:{user:{id:'usr',name:'Ana'}},can:()=>true},{status(n){status=n;return this;},json(v){response=v;return this;}},e=>{throw e;});return {status,body:response};};
 const base={supplier_id:'supplier',description:'Compra',issue_date:today,accrual_date:today,total:'100,00',business_object:'INSUMOS',settlement_source:'pending',payment_method:'Boleto',installment_count:3,installment_dates:['2027-01-07','2027-02-06','2027-03-08']};
 const amountsOf=async id=>(await db.query('SELECT amount_cents FROM expense_installments WHERE expense_id=$1 ORDER BY installment_number',[id])).rows.map(r=>Number(r.amount_cents));

 const even=await call(handlers.post,base);assert.equal(even.status,201);
 assert.deepEqual(await amountsOf(even.body.id),[3333,3333,3334],'sem valores informados continua dividindo igualmente');

 const custom=await call(handlers.post,{...base,installment_amounts:['50,00','30,00','20,00']});assert.equal(custom.status,201);
 assert.deepEqual(await amountsOf(custom.body.id),[5000,3000,2000]);

 const short=await call(handlers.post,{...base,installment_amounts:['50,00','30,00','19,99']});
 assert.equal(short.status,400);assert.match(short.body.error,/soma das parcelas/);
 assert.equal((await call(handlers.post,{...base,installment_amounts:['100,00','0','0']})).status,400,'parcela zerada');
 assert.equal((await call(handlers.post,{...base,installment_amounts:['50,00','50,00']})).status,400,'quantidade diferente');

 assert.ok(handlers.patch,'rota de edição carregada');
 const edited=await call(handlers.patch,{...base,installment_amounts:['10,00','40,00','50,00']},{id:custom.body.id});
 assert.equal(edited.status,200,JSON.stringify(edited.body));
 assert.deepEqual(await amountsOf(custom.body.id),[1000,4000,5000]);
 const editedTotal=await call(handlers.patch,{...base,total:'120,00',installment_amounts:['40,00','40,00','40,00']},{id:custom.body.id});
 assert.equal(editedTotal.status,200,JSON.stringify(editedTotal.body));
 assert.deepEqual(await amountsOf(custom.body.id),[4000,4000,4000]);
 assert.equal((await call(handlers.patch,{...base,total:'120,00',installment_amounts:['40,00','40,00','39,00']},{id:custom.body.id})).status,400);
 assert.deepEqual(await amountsOf(custom.body.id),[4000,4000,4000],'edição recusada não mexe nas parcelas');
 }finally{await db.close();}
});
