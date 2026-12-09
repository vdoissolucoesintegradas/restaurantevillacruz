const express = require('express');
const path = require('node:path');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');
const { effectivePermissions } = require('../permissions');

const outputDir = process.argv[2] || path.join(__dirname, '..', 'visual-checks');
const today = '2026-11-15';
const command = {
  snapshot: { business_date: today, sales: { entries: 0, amount_cents: '0', channels: 0 }, pending_receipts: { entries: 3, amount_cents: '124500' }, open_cash: { id: 'cash-1', shift_name: 'Jantar', opened_at: '2026-11-15T18:00:00-03:00' }, cash_closures: { entries: 0, absolute_difference_cents: '0' }, unclassified_expenses: 2 },
  closure: null, day_status: 'open', data_quality: { sales: 'missing', dre: 'partial', receipts: 'pending' }, pending: { total: 2, critical: 1, in_progress: 1 }, updated_at: '2026-11-15T22:10:00-03:00'
};
const pending = [
  { id: 'p1', item_type: 'overdue_expenses', severity: 'critical', title: '4 contas vencidas', detail: 'Saldo vencido registrado. Confira credores, pagamentos e prazos.', origin_page: 'expenses', assigned_to: 'Marina Financeiro', due_on: today, status: 'in_progress', events: [{ event_type: 'opened', to_status: 'open', note: 'Pendência detectada pelo sistema.', created_at: '2026-11-15T12:00:00-03:00', created_by_name: 'Ana' }, { event_type: 'assigned', from_status: 'open', to_status: 'in_progress', note: 'Conferência iniciada.', created_at: '2026-11-15T15:00:00-03:00', created_by_name: 'Ana' }] },
  { id: 'p2', item_type: 'missing_sales', severity: 'high', title: 'Faturamento de 15/11/2026 não informado', detail: 'A ausência de lançamento é tratada como dado ausente, não como faturamento igual a zero.', origin_page: 'sales', assigned_to: null, due_on: today, status: 'open', events: [{ event_type: 'opened', to_status: 'open', note: 'Pendência detectada pelo sistema.', created_at: '2026-11-15T20:00:00-03:00', created_by_name: 'Ana' }] }
];

function response(url) {
  if (url.includes('/api/auth/csrf')) return { token: 'visual-csrf' };
  if (url.includes('/api/auth/me')) return { csrf: 'visual-csrf', user: { id: 'u1', name: 'Ana Gestora', role: 'owner', roleLabel: 'Proprietária/Gestora', mustChangePassword: false, permissions: [...effectivePermissions('owner', null)] }, units: [{ id: 'unit-1', name: 'Villa Cruz' }] };
  if (url.includes('/api/management/command')) return command;
  if (url.includes('/api/management/pending')) return pending;
  if (url.includes('/api/dashboard')) return { sales: { amount: '0', target: '0', days: 0 }, sales_month: { amount: '19422583', days: 15 }, finance_visible: true, payables_cents: '3002948', cash_cents: '714488', stock: { low_stock: 2, expired: 0, expires_soon: 1 }, due: { overdue: 4, due_soon: 3 } };
  if (url.includes('/api/operations/tasks')) return [];
  if (url.includes('/api/cash/forecast')) return { projected_sales_cents: '0', projected_outflow_cents: '2532027', projected_net_cents: '-2532027', previous_sales_cents: '19422583', previous_outflow_cents: '17000000', previous_net_cents: '2422583' };
  if (url.includes('/api/cash')) return { movements: [], open_session: command.snapshot.open_cash, balance_cents: '714488', balance_source: 'open', carried_cents: '0' };
  if (url.includes('/api/sales')) return [];
  if (url.includes('/api/dre')) return { period: { start: '2026-11-01', end: today }, gross_revenue_cents: '0', deductions_cents: '0', net_revenue_cents: '0', operating_result_cents: '-3002948', expense_groups: { cmv: '0', operating: '3002948', unclassified: '0' }, classified: true, validation: { label: 'Resultado parcial · não validado', missing: ['faturamento confirmado no período', 'regra de CMV validada pela gestão/contabilidade'] }, methodology: 'Receita por faturamento e despesas por competência.' };
  if(url.includes('/api/breakages'))return {rows:[],period_sales_cents:'100000'};
  if(url.includes('/api/breakage-cost'))return {effective_cents:4000};
  if(url.includes('/api/waste/default-cost'))return {unit_cost_cents:4000};
  if(url.includes('/api/reports/run'))return {rows:[]};
  return [];
}


(async()=>{const app=express();app.use(express.static(path.join(__dirname,'../public')));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});try{for(const width of [1440,768,390,320]){const page=await browser.newPage({viewport:{width,height:1000}});page.on('pageerror',e=>console.log('PAGEERROR',e.message));await page.route('**/api/**',route=>route.fulfill({json:response(route.request().url())}));await page.goto('http://127.0.0.1:'+server.address().port);await page.locator('[data-page="inventory-waste"]').evaluate(e=>e.click());await page.locator('#loss-entry-type').waitFor();for(const type of ['dish','daily']){await page.locator('#loss-entry-type').selectOption(type);await page.locator('.loss-extra').evaluate(e=>e.open=true);await page.locator('.loss-history').evaluateAll(es=>es.forEach(e=>e.open=true));const metrics=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,button:[...document.querySelectorAll('.loss-entry-panel button')].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent,right:e.getBoundingClientRect().right}))}));console.log(type,JSON.stringify(metrics));if(metrics.scroll>width)throw Error('overflow');}for(const zoom of [0.8,1,1.25,1.5]){await page.evaluate(z=>document.body.style.zoom=z,zoom);const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);if(overflow)throw Error('zoom overflow '+width+' '+zoom);}await page.evaluate(()=>document.body.style.zoom=1);await page.locator('#loss-entry-type').selectOption('dish');await page.locator('#dish-waste-form [name="dish_name"]').fill('Arroz de teste');await page.locator('#dish-waste-form [name="quantity"]').fill('1.5');await page.locator('#dish-waste-form [name="reason"]').fill('Não vendido');const save=page.waitForRequest(r=>r.method()==='POST'&&r.url().includes('/api/waste/dishes'));await page.locator('#dish-waste-form button').click();await save;await page.locator('#loss-entry-type').waitFor();await page.locator('#loss-entry-type').selectOption('daily');await page.locator('#breakage-form [name="quantity_kg"]').fill('2');const dailySave=page.waitForRequest(r=>r.method()==='POST'&&r.url().includes('/api/breakages'));await page.locator('#breakage-form button').click();await dailySave;await page.locator('#loss-entry-type').waitFor();console.log('Saved both forms and checked zooms',width);await page.screenshot({path:'work/losses-'+width+'.png',fullPage:true});await page.close();}}finally{await browser.close();server.close();}})().catch(e=>{console.error(e);process.exitCode=1});
