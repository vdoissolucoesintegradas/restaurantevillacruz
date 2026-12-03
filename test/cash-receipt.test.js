const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {PGlite} = require('@electric-sql/pglite');
const {readCashReceipt} = require('../cash-receipt');
const {readCloseTotals} = require('../cash-day');

const parseMoney = value => {
  if (!/^\d+(?:[.,]\d{1,2})?$/.test(String(value ?? ''))) return null;
  return Math.round(Number(String(value).replace(',','.')) * 100);
};
const input = () => ({
  session_id:'shift', sales:'1775,54', cash:'231,22', credit:'699,33', debit:'584,68', postpaid:'0', pix:'260,31',
  counted_amount:'382,00',
  close_receipt:{
    operator:'Graciele', supervisor:'Supervisora', store:'Villa Cruz', register:'001', document:'DOC 123',
    sales_count:35, acknowledged:true,
    movement:Object.fromEntries(['gross','cancel_items','cancel_coupons','discount_items','discount_coupons','additions']
      .map(key=>[key,{quantity:0,amount:'0,00'}])),
    typed:{cash:'232,00',credit:'699,33',debit:'584,68',postpaid:'0',pix:'260,31'},
    cards:[{description:'Mastercard · Crédito à vista',amount:'635,04'}]
  }
});

test('fechamento preserva comprovante, exige justificativa e rejeita dados inválidos', async () => {
  const body=input(), breakdown=readCloseTotals(body,parseMoney);
  const result=readCashReceipt(body,parseMoney,breakdown);
  assert.equal(result.receipt.finalizer_difference_cents,78);
  assert.equal(result.receipt.ticket_average_cents,5073);
  assert.equal(result.receipt.cards_total_cents,63504);
  const offset=input();
  offset.close_receipt.typed.credit='698,55';
  const offsetResult=readCashReceipt(offset,parseMoney,breakdown);
  assert.equal(offsetResult.receipt.finalizer_difference_cents,0);
  assert.equal(offsetResult.hasDifference,true);
  const invalid=input();
  invalid.close_receipt.typed.cash='inválido';
  assert.ok(readCashReceipt(invalid,parseMoney,breakdown).error);
  invalid.close_receipt.typed.cash='232';
  invalid.close_receipt.acknowledged=false;
  assert.ok(readCashReceipt(invalid,parseMoney,breakdown).error);
  assert.equal(readCashReceipt({},parseMoney,breakdown).receipt,null);
  const db=new PGlite();
  try {
    for (const name of fs.readdirSync(path.join(__dirname,'../migrations')).filter(name=>name.endsWith('.sql')).sort()) {
      await db.exec(fs.readFileSync(path.join(__dirname,'../migrations',name),'utf8'));
    }
    await db.exec("INSERT INTO business_units(id,name) VALUES('unit','Villa Cruz'); INSERT INTO users(id,name,email,password_hash,role) VALUES('user','Gerente','gerente@test.local','hash','owner'); INSERT INTO cash_sessions(id,unit_id,shift_name,opening_cents,opened_by) VALUES('shift','unit','Almoço 1',15000,'user'); INSERT INTO cash_movements(id,unit_id,session_id,movement_type,amount_cents,category,description,created_by) VALUES('opening','unit','shift','opening',38200,'Abertura','Abertura','user');");
    let handler;
    const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
    const start=source.indexOf("app.post('/api/cash/close',"),end=source.indexOf('\n\n',start);
    const inTx=async fn=>{
      await db.exec('BEGIN');
      try {const result=await fn(db);await db.exec('COMMIT');return result;}
      catch(error){await db.exec('ROLLBACK');throw error;}
    };
    vm.runInNewContext(source.slice(start,end),{
      app:{post:(_route,_permission,fn)=>{handler=fn;}}, allow:()=>{}, routeUnit:async()=>({id:'unit'}),
      parseMoney, readCloseTotals, readCashReceipt, inTx, text:(value,max)=>String(value||'').trim().slice(0,max),
      audit:async()=>{},fail:(res,status,error)=>res.status(status).json({error})
    });
    const close=async body=>{
      let status=200,response;
      await handler({body,session:{user:{id:'user'}}},{
        status(value){status=value;return this;},json(value){response=value;}
      },error=>{throw error;});
      return {status,response};
    };
    assert.equal((await close(body)).status,400);
    assert.equal((await db.query("SELECT closed_at FROM cash_sessions WHERE id='shift'")).rows[0].closed_at,null);
    body.reason='Diferença de R$ 0,78 na conferência de dinheiro.';
    assert.equal((await close(body)).status,200);
    const saved=(await db.query("SELECT close_receipt FROM cash_sessions WHERE id='shift'")).rows[0].close_receipt;
    assert.equal(saved.operator,'Graciele');
    assert.equal(saved.finalizer_difference_cents,78);
    assert.equal((await close(body)).status,400);
    assert.equal((await db.query("SELECT count(*)::int count FROM cash_movements")).rows[0].count,1);
  } finally {await db.close();}
});
