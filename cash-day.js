const closeKeys = ['sales','cash','credit','debit','postpaid','pix'];

function readCloseTotals(body, parseMoney) {
  const values = closeKeys.map(key => parseMoney(body[key]));
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) {
    return {error:'Informe a venda e os cinco meios de pagamento. Use zero quando não houve recebimento.'};
  }
  return {values, difference:values.slice(1).reduce((sum, value) => sum + value, 0) - values[0]};
}

async function breakageCost(db, unitId, day) {
  const {rows} = await db.query(`
    WITH months AS (
      SELECT generate_series(date_trunc('month',$2::date) - interval '3 months',
                             date_trunc('month',$2::date) - interval '1 month', interval '1 month')::date AS month
    ), purchases AS (
      SELECT date_trunc('month',l.received_on)::date AS month,
             l.quantity_received * CASE WHEN lower(trim(p.base_unit)) IN ('g','gr','grama','gramas') THEN 0.001 ELSE 1 END kg,
             COALESCE(l.purchase_quantity*l.package_cost_cents,l.quantity_received*l.unit_cost_cents) cents
      FROM stock_lots l JOIN products p ON p.id=l.product_id AND p.unit_id=l.unit_id
      WHERE l.unit_id=$1 AND l.cost_normalized AND l.quantity_received>0
        AND lower(trim(p.item_type)) IN ('ingrediente','ingredientes','insumo','insumos','alimento','alimentos')
        AND lower(trim(p.base_unit)) IN ('kg','quilo','quilos','quilograma','quilogramas','g','gr','grama','gramas')
        AND l.received_on >= (SELECT min(month) FROM months) AND l.received_on < date_trunc('month',$2::date)
    )
    SELECT m.month::text, COALESCE(sum(p.kg),0)::text kg, COALESCE(round(sum(p.cents)),0)::text cents,
           count(p.kg)::int lots,
           round(sum(sum(p.cents)) OVER () / NULLIF(sum(sum(p.kg)) OVER (),0))::text average
    FROM months m LEFT JOIN purchases p ON p.month=m.month AND p.cents>0
    GROUP BY m.month ORDER BY m.month`, [unitId,day]);
  const setting = await db.query(`SELECT setting_value FROM app_settings WHERE unit_id=$1 AND setting_key='breakage_cost'
    ORDER BY effective_from DESC LIMIT 1`, [unitId]);
  const override = Number(setting.rows[0]?.setting_value || 0);
  const covered = rows.filter(row => row.lots > 0).length;
  const automatic = covered === 3 ? Number(rows[0].average) : null;
  const warning = automatic === null
    ? `Histórico insuficiente: há compras de ingredientes com peso e custo em ${covered} dos 3 meses. Complete os recebimentos ou informe um custo manual nas Configurações.`
    : '';
  return {months:rows.map(({average,...row}) => row), automatic_cents:automatic, override_cents:override,
    effective_cents:override || automatic, warning};
}

module.exports = {readCloseTotals, breakageCost};
