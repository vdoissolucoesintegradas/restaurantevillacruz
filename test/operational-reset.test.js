const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {PGlite}=require('@electric-sql/pglite');
const {resetOperationalDataOnce}=require('../operational-reset');

test('limpeza única preserva acesso e cadastros, zera saldos e cria cópia antes de apagar',async()=>{
  const db=new PGlite();
  const directory=path.resolve(__dirname,'..','work',`reset-test-${crypto.randomUUID()}`);
  const storedName=crypto.randomUUID();
  await fs.mkdir(directory,{recursive:true});
  try{
    for(const name of (await fs.readdir(path.join(__dirname,'../migrations'))).filter(name=>name.endsWith('.sql')).sort())await db.exec(await fs.readFile(path.join(__dirname,'../migrations',name),'utf8'));
    await db.exec(`INSERT INTO business_units(id,name) VALUES('unit','Villa Cruz');
      INSERT INTO users(id,name,email,password_hash,role) VALUES('user','Ana','ana@example.test','hash','owner');
      INSERT INTO user_units(user_id,unit_id) VALUES('user','unit');
      INSERT INTO bank_accounts(id,unit_id,name,opening_cents,opening_date) VALUES('bank','unit','Conta',2500,'2026-01-01');
      INSERT INTO products(id,unit_id,name,created_by) VALUES('dish','unit','Prato','user');
      INSERT INTO sales(id,unit_id,sale_date,amount_cents,created_by) VALUES('sale','unit','2026-11-30',1000,'user');
      INSERT INTO attachments(id,unit_id,entity_type,entity_id,original_name,stored_name,mime_type,size_bytes,created_by) VALUES('file','unit','sale','sale','nota.pdf','${storedName}','application/pdf',4,'user');`);
    await fs.writeFile(path.join(directory,storedName),'data');
    const adapter={connect:async()=>({query:(...args)=>db.query(...args),release(){}})};
    const id='villa-cruz-operational-2026-11-30-test';
    const first=await resetOperationalDataOnce(adapter,id,directory);
    assert.equal(first.alreadyDone,false);
    assert.equal(first.counts.sales,1);
    assert.equal((await db.query('SELECT count(*)::int n FROM sales')).rows[0].n,0);
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n,1);
    assert.equal((await db.query('SELECT count(*)::int n FROM products')).rows[0].n,1);
    assert.equal(Number((await db.query('SELECT opening_cents FROM bank_accounts')).rows[0].opening_cents),0);
    const backup=await fs.readFile(first.backupFile,'utf8');
    assert.equal(crypto.createHash('sha256').update(backup).digest('hex'),first.sha256);
    assert.match(backup,/"table":"sales"/);
    assert.match(backup,/"table":"bank_accounts"/);
    assert.equal(first.archivedAssets,1);
    assert.equal(await fs.readFile(path.join(directory,'reset-backups',id,'attachments',storedName),'utf8'),'data');
    const second=await resetOperationalDataOnce(adapter,id,directory);
    assert.equal(second.alreadyDone,true);
    assert.equal((await db.query('SELECT count(*)::int n FROM operational_reset_runs')).rows[0].n,1);
  }finally{
    await db.close();
    const root=path.resolve(__dirname,'..','work')+path.sep;
    if(directory.startsWith(root))await fs.rm(directory,{recursive:true,force:true});
  }
});
