const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');

test('fechamento diário reúne turnos sem somar duas vezes o saldo de abertura',async()=>{
  const db=new PGlite();
  try{
    for(const name of fs.readdirSync(path.join(__dirname,'../migrations')).filter(name=>name.endsWith('.sql')).sort())await db.exec(fs.readFileSync(path.join(__dirname,'../migrations',name),'utf8'));
    await db.exec(`
      INSERT INTO business_units(id,name) VALUES('unit','Villa Cruz');
      INSERT INTO users(id,name,email,password_hash,role) VALUES('user','Ana','ana@example.test','hash','owner');
      INSERT INTO cash_sessions(id,unit_id,shift_name,opening_cents,opened_by,opened_at,closed_at,expected_cents,counted_cents,difference_cents,close_responsible_name) VALUES
        ('am','unit','Almoço',10000,'user','2026-11-30 10:00:00-03','2026-11-30 15:00:00-03',12000,11900,-100,'Ana'),
        ('pm','unit','Jantar',11900,'user','2026-11-30 18:00:00-03','2026-11-30 23:00:00-03',15000,14900,-100,'Ana');
      INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,category,description,payment_method,created_by,affects_drawer) VALUES
        ('cash','unit','am','inflow','2026-11-30 12:00:00-03',2000,'Venda','Dinheiro','Dinheiro','user',true),
        ('bank','unit','pm','inflow','2026-11-30 20:00:00-03',3000,'Venda','Pix','Pix','user',false);
      INSERT INTO sales(id,unit_id,sale_date,amount_cents,created_by) VALUES('sale','unit','2026-11-30',10000,'user');
      INSERT INTO daily_breakages(id,unit_id,breakage_date,quantity_kg,unit_cost_cents,created_by) VALUES('loss','unit','2026-11-30',1,500,'user');
    `);
    const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
    const start=source.indexOf("app.get('/api/cash/daily-closures'");
    const end=source.indexOf("app.get('/api/cash',",start);
    let handler;
    vm.runInNewContext(source.slice(start,end),{pool:db,validDate:value=>/^\d{4}-\d{2}-\d{2}$/.test(value),localToday:()=> '2026-11-30',routeUnit:async()=>({id:'unit'}),allow:()=>()=>{},fail:(res,status,message)=>res.status(status).json({error:message}),app:{get:(_url,_access,fn)=>{handler=fn;}}});
    let response;
    await handler({query:{from:'2026-11-30',to:'2026-11-30'}},{json:value=>{response=value;}},error=>{throw error;});
    const day=response.days[0];
    assert.equal(day.shifts.length,2);
    assert.equal(day.opening_cents,'10000');
    assert.equal(day.expected_cents,'15000');
    assert.equal(day.counted_cents,'14900');
    assert.equal(day.difference_cents,'-200');
    assert.equal(day.inflow_cents,'5000');
    assert.equal(day.payment_methods['Dinheiro · gaveta'].inflow_cents,'2000');
    assert.equal(day.payment_methods['Pix · banco'].inflow_cents,'3000');
    assert.equal(day.breakages_cents,'500');
    assert.equal(day.breakages_percent,5);
  }finally{await db.close();}
});
