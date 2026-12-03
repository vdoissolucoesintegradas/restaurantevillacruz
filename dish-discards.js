function registerDishDiscards({app,pool,routeUnit,fail,inTx,localToday,validDate,text,id,audit,periodIsClosed,breakageCost,imageType,upload}){
  app.get('/api/dish-discards',async(req,res,next)=>{
    try{
      const u=await routeUnit(req,res);if(!u)return;
      const from=req.query.from,to=req.query.to;
      if(!validDate(from)||!validDate(to)||from>to)return fail(res,400,'Informe o período da consulta.');
      const {rows}=await pool.query(`SELECT d.*,d.breakage_date::text AS day,
        ARRAY(SELECT p.id FROM dish_discard_photos p WHERE p.discard_id=d.id ORDER BY p.id) AS photos
        FROM dish_discards d WHERE d.unit_id=$1 AND d.breakage_date BETWEEN $2 AND $3
        ORDER BY d.breakage_date DESC,d.created_at DESC`,[u.id,from,to]);
      res.json(rows);
    }catch(e){next(e);}
  });
  app.get('/api/dish-discard-photos/:id',async(req,res,next)=>{
    try{
      const u=await routeUnit(req,res);if(!u)return;
      const {rows:[photo]}=await pool.query(`SELECT p.mime_type,p.image_bytes FROM dish_discard_photos p
        JOIN dish_discards d ON d.id=p.discard_id WHERE d.unit_id=$1 AND p.id=$2`,[u.id,req.params.id]);
      if(!photo)return fail(res,404,'Foto não encontrada.');
      res.set('Cache-Control','private, no-store').type(photo.mime_type).send(Buffer.from(photo.image_bytes));
    }catch(e){next(e);}
  });
  app.post('/api/dish-discards',upload,async(req,res,next)=>{
    try{
      const u=await routeUnit(req,res);if(!u)return;
      const d=req.body,day=d.breakage_date,name=text(d.dish_name,160),presentation=text(d.presentation,800);
      const [prepared,sold,discarded]=[d.prepared,d.sold,d.discarded].map(value=>/^\d{1,7}$/.test(value)?Number(value):NaN);
      if(!validDate(day)||day>localToday()||!name||!presentation||![prepared,sold,discarded].every(Number.isInteger)||discarded<1||sold+discarded>prepared)
        return fail(res,400,'Revise a data, o prato, a apresentação e as porções. Vendidas e descartadas, somadas, devem caber na quantidade preparada.');
      const weight=String(d.quantity_kg||'').replace(',','.');
      if(!/^\d{1,9}(?:\.\d{1,3})?$/.test(weight)||Number(weight)<=0)return fail(res,400,'Informe o peso descartado em kg, com até três casas decimais.');
      const photos=(req.files||[]).map(file=>({type:imageType(file.buffer),bytes:file.buffer}));
      if(photos.some(photo=>!photo.type))return fail(res,400,'Use fotos JPG, PNG ou WebP.');
      if(!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(d.request_id||''))return fail(res,400,'Reabra o formulário e tente novamente.');
      const result=await inTx(async c=>{
        if(await periodIsClosed(u.id,day,c))return {error:'O mês está fechado para lançamentos.'};
        const cost=await breakageCost(c,u.id,day);
        const saved=await c.query(`INSERT INTO dish_discards(id,unit_id,breakage_date,dish_name,prepared,sold,discarded,quantity_kg,unit_cost_cents,presentation,strategy,responsible,created_by,surplus_reason)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(id) DO NOTHING RETURNING id`,
          [d.request_id,u.id,day,name,prepared,sold,discarded,weight,cost.effective_cents,presentation,text(d.strategy,600),req.session.user.name,req.session.user.id,text(d.surplus_reason,400)]);
        if(!saved.rowCount){
          const existing=await c.query('SELECT id,unit_cost_cents FROM dish_discards WHERE id=$1 AND unit_id=$2 AND created_by=$3',[d.request_id,u.id,req.session.user.id]);
          return existing.rows[0]||{error:'Identificador de lançamento em uso.'};
        }
        for(const photo of photos)await c.query('INSERT INTO dish_discard_photos(id,discard_id,mime_type,image_bytes) VALUES($1,$2,$3,$4)',[id(),d.request_id,photo.type,photo.bytes]);
        await audit(c,req,u.id,'create','dish_discard',d.request_id,null,{day,name,prepared,sold,discarded,weight,photo_count:photos.length,unit_cost_cents:cost.effective_cents});
        return {id:d.request_id,unit_cost_cents:cost.effective_cents};
      });
      if(result.error)return fail(res,409,result.error);
      res.status(201).json(result);
    }catch(e){next(e);}
  });
  app.post('/api/dish-discards/:id/review',async(req,res,next)=>{
    try{
      const u=await routeUnit(req,res);if(!u)return;
      const result=await inTx(async c=>{
        const {rows:[row]}=await c.query('SELECT *,breakage_date::text AS day FROM dish_discards WHERE unit_id=$1 AND id=$2 FOR UPDATE',[u.id,req.params.id]);
        if(!row)return {error:'Registro não encontrado.'};
        let cents=row.unit_cost_cents;
        if(req.body.apply_cost===true&&cents==null){
          if(await periodIsClosed(u.id,row.day,c))return {error:'Reabra o mês para aplicar o custo.'};
          const cost=await breakageCost(c,u.id,row.day);
          if(cost.effective_cents==null)return {error:cost.warning};
          cents=cost.effective_cents;
        }
        const strategy=text(req.body.strategy??row.strategy,600),note=text(req.body.result_note??row.result_note,800);
        await c.query('UPDATE dish_discards SET strategy=$2,result_note=$3,unit_cost_cents=$4 WHERE id=$1',[row.id,strategy,note,cents]);
        await audit(c,req,u.id,'update','dish_discard',row.id,row,{strategy,result_note:note,unit_cost_cents:cents});
        return {id:row.id};
      });
      if(result.error)return fail(res,409,result.error);res.json(result);
    }catch(e){next(e);}
  });
}
module.exports={registerDishDiscards};
