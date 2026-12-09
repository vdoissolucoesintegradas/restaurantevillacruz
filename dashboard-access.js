'use strict';
const has=(grants,key)=>grants.has('dashboard.'+key);
function filterDashboard(data,grants){
 const any=(...keys)=>keys.some(k=>has(grants,k));
 const sales=any('sales-target','sales-metrics','daily-alerts');
 const out={unit:data.unit,period:data.period,finance_visible:any('cash-balance','open-payables','daily-alerts'),
  sales:sales?{amount:any('sales-target','sales-metrics')?data.sales.amount:null,target:has(grants,'sales-target')?data.sales.target:null,days:data.sales.days}:{},
  sales_month:any('monthly-sales','daily-sales')?data.sales_month:{},
  sales_indicators:has(grants,'sales-metrics')?data.sales_indicators:null,
  breakages:has(grants,'sales-metrics')?data.breakages:null,
  cash_cents:has(grants,'cash-balance')?data.cash_cents:null,
  payables_cents:has(grants,'open-payables')?data.payables_cents:null,
  due:any('open-payables','daily-alerts')?data.due:null,
  cash_open:has(grants,'daily-alerts')?data.cash_open:null,
  stock:has(grants,'daily-alerts')?data.stock:null};
 return out;
}
function filterResult(data,grants){
 const out={};
 if(has(grants,'today-result')||has(grants,'dre-comparison')){out.gross_revenue_cents=data.gross_revenue_cents;out.operating_result_cents=data.operating_result_cents;}
 if(has(grants,'expense-groups')||has(grants,'dre-comparison'))out.expense_groups=data.expense_groups;
 if(has(grants,'dre-comparison'))out.deductions_cents=data.deductions_cents;
 return out;
}
module.exports={filterDashboard,filterResult};
