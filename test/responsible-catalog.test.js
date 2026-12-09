const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');
const {permissionFor}=require('../permissions');
test('responsáveis: a migração não altera cadastros; excluir preserva o histórico e recadastrar reativa',async()=>{
 const db=new PGlite();
 try {
  await db.exec(`CREATE TABLE business_units(id text primary key,name text);
   CREATE TABLE launch_responsibles(id text primary key,unit_id text,name text,job_role text,phone text,active boolean DEFAULT true,UNIQUE(unit_id,name,job_role));
   CREATE TABLE history(id text,responsible_id text REFERENCES launch_responsibles(id));
   INSERT INTO business_units VALUES('villa','Villa Cruz'),('other','Other');
   INSERT INTO launch_responsibles(id,unit_id,name,job_role) VALUES('caio','villa','Caio Saldanha','Gerente'),('buyer','villa','Maria','Comprador'),('amanda','villa','Amanda','Colaboradora'),('other','other','Other','Gerente');
   INSERT INTO history VALUES('old','buyer');`);
  await db.exec(fs.readFileSync(path.join(__dirname,'../migrations/044-responsible-deleted-at.sql'),'utf8'));
  assert.equal((await db.query("SELECT count(*)::int n FROM launch_responsibles WHERE unit_id='villa' AND active AND deleted_at IS NULL")).rows[0].n,3,'a migração não desativa ninguém');

  const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
  const start=source.indexOf("app.post('/api/launch-responsibles'");
  const end=source.indexOf('async function launchResponsible(',start);
  const handlers={};const audits=[];let next=1;
  vm.runInNewContext(source.slice(start,end),{app:{post:(_u,_a,fn)=>handlers.post=fn,patch:(_u,_a,fn)=>handlers.patch=fn,delete:(_u,_a,fn)=>handlers.delete=fn},allow:()=>()=>{},routeUnit:async()=>({id:'villa'}),inTx:async fn=>fn(db),audit:async(...args)=>audits.push(args),fail:(res,status,error)=>res.status(status).json({error}),text:(v,n)=>String(v??'').trim().slice(0,n),id:()=>'new'+next++});
  let status=200,body;const res={status:s=>{status=s;return res;},json:d=>body=d};
  const call=async(handler,req)=>{status=200;body=undefined;await handler({canManageResponsibleCatalog:true,...req},res,e=>{throw e;});};

  await call(handlers.delete,{params:{id:'buyer'},canManageResponsibleCatalog:false});assert.equal(status,403);
  await call(handlers.delete,{params:{id:'other'}});assert.equal(status,404,'outra unidade');
  await call(handlers.delete,{params:{id:'buyer'}});assert.equal(body.ok,true);
  assert.deepEqual((await db.query("SELECT active,deleted_at IS NOT NULL deleted FROM launch_responsibles WHERE id='buyer'")).rows[0],{active:false,deleted:true});
  assert.equal((await db.query('SELECT responsible_id FROM history')).rows[0].responsible_id,'buyer','histórico continua ligado');

  await call(handlers.post,{body:{name:'Maria',job_role:'Comprador',phone:'51999'}});
  assert.equal(status,201);assert.equal(body.id,'buyer','recadastro reativa o mesmo registro');
  assert.deepEqual((await db.query("SELECT active,deleted_at,phone FROM launch_responsibles WHERE id='buyer'")).rows[0],{active:true,deleted_at:null,phone:'51999'});
  await call(handlers.post,{body:{name:'Maria',job_role:'Comprador'}});assert.equal(status,409,'cadastro ativo repetido');
  await call(handlers.post,{body:{name:'João',job_role:'Cozinheiro'}});assert.equal(status,201);assert.equal(body.name,'João');

  assert.equal(permissionFor('DELETE','/api/launch-responsibles/x1'),'settings.manage');
 } finally {await db.close();}
});
