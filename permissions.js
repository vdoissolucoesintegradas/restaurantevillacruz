'use strict';
// Permissões por usuário. O perfil define o padrão; o administrador pode ajustar cada usuário.
// "roles" de cada chave reproduz exatamente o que as rotas liberavam antes de existirem permissões por usuário.
const A = 'admin', O = 'owner', F = 'finance', P = 'operations', U = 'auditor';
const ALL = [A, O, F, P, U];

// [módulo, rótulo na tela, [[chave, rótulo, perfis com a chave por padrão], ...]]
const MODULES = [
  ['reconciliation','Conferência', [['reconciliation.view','Consultar conferências e pendências',[A,O,F,U]],['reconciliation.manage','Registrar conferência bancária',[A,O,F]]]],
  ['overview', 'Tela inicial, checklist e pendências', [['overview.view', 'Acessar a tela inicial', ALL], ['tasks.manage', 'Gerir tarefas e pendências', [A, O, F, P]], ['daily_closure.manage', 'Fechar o dia gerencial', [A, O, F]], ['daily_closure.reopen', 'Reabrir fechamento diário', [A, O]]]],
  ['sales', 'Faturamento e CMV', [['sales.view', 'Ver', ALL], ['sales.create', 'Lançar', [A, O, F, P]], ['sales.edit', 'Editar', [A, O, F]], ['sales.delete', 'Excluir e restaurar', [A, O, F]]]],
  ['expenses', 'Despesas e notas', [['expenses.view', 'Ver', [A, O, F, U]], ['expenses.create', 'Registrar e gerar recorrências', [A, O, F]], ['expenses.edit', 'Editar', [A, O, F]], ['expenses.delete', 'Excluir e restaurar', [A, O, F]], ['expenses.pay', 'Registrar pagamentos', [A, O, F]]]],
  ['cash', 'Caixa da loja', [['cash.view', 'Ver', ALL], ['cash.analyze', 'Ver diferenças e previsão', [A, O, F, U]], ['cash.move', 'Lançar movimentos', [A, O, F, P]], ['cash.shift', 'Abrir e fechar caixa', [A, O, F]], ['cash.edit', 'Editar movimentos', [A, O, F]], ['cash.delete', 'Excluir e restaurar movimentos', [A, O, F]]]],
  ['banks', 'Bancos e fluxo financeiro', [['banks.view', 'Ver', [A, O, F, U]], ['banks.move', 'Depositar, sacar, transferir e receber', [A, O, F]], ['banks.edit', 'Editar lançamentos', [A, O, F]], ['banks.delete', 'Excluir (estornar) lançamentos', [A, O, F]], ['banks.manage', 'Gerir contas e o banco de cada forma de pagamento', [A, O]]]],
  ['inventory', 'Estoque', [['inventory.view', 'Ver', ALL], ['inventory.create', 'Cadastrar, receber e movimentar', [A, O, F, P]], ['inventory.edit', 'Editar produtos', [A, O, F, P]]]],
  ['suppliers', 'Fornecedores', [['suppliers.view', 'Ver', ALL], ['suppliers.create', 'Cadastrar', [A, O, F, P]]]],
  ['purchases', 'Pedidos de compra', [['purchases.view', 'Ver', [A, O, F, P, U]], ['purchases.create', 'Criar pedidos', [A, O, F, P]], ['purchases.receive', 'Registrar recebimentos', [A, O, F, P]]]],
  ['dre', 'DRE', [['dre.view', 'Ver', [A, O, F, U]]]],
  ['reports', 'Relatórios', [['reports.view', 'Ver', [A, O, F, U]], ['reports.manage', 'Orçamento e fechamento de mês', [A, O, F]], ['reports.save', 'Salvar consultas', [A, O, F, P]], ['reports.reopen', 'Reabrir mês fechado', [A, O]]]],
  ['import', 'Importar Excel', [['import.use', 'Importar planilhas e carga histórica', [A, O, F]]]],
  ['attachments', 'Documentos', [['attachments.view', 'Ver', [A, O, F, U]], ['attachments.upload', 'Anexar', [A, O, F, P]]]],
  ['audit', 'Auditoria', [['audit.view', 'Ver', [A, O, U]]]],
  ['settings', 'Configurações', [['settings.manage', 'Alterar configurações, categorias, formas de pagamento e naturezas de despesa', [A, O]]]]
];


// Existing custom lists keep their previous access until an administrator saves the detailed model.
const GRANULAR_MARKER = 'access.granular';
const FRACTIONAL=[['cash.open','Abrir caixa','cash.shift'],['cash.close','Fechar caixa','cash.shift'],['expenses.payment_edit','Editar pagamentos','expenses.pay'],['expenses.payment_delete','Excluir pagamentos','expenses.pay'],['tasks.view','Consultar checklist','overview.view'],['pending.view','Consultar fechamento e pendências','overview.view']];
for(const [key,label,source]of FRACTIONAL){const group=MODULES.find(([module])=>module===source.split('.')[0]||(source==='overview.view'&&module==='overview'));const original=group[2].find(([k])=>k===source);group[2].push([key,label,original[2]]);}

const MENUS = [
 ['overview','Tela inicial','overview.view'],['pending','Fechamento diário e pendências','pending.view'],
 ['sales','CMV e faturamento','sales.view'],['inventory-waste','Quebras e desperdício','inventory.view'],
 ['cash','Lançamento de caixa','cash.view'],['expenses','Lançamento de notas','expenses.view'],
 ['expenses.objects','Notas: objetos de negócio','expenses.view'],['expenses.despesas','Notas: despesas','expenses.view'],
 ['dre','Gerencial / DRE','dre.view'],['banks','Bancos','banks.view'],['flow','Fluxo financeiro','banks.view'],
 ['reports','Gerencial: relatórios','reports.view'],['report-all','Todos os relatórios','reports.view'],
 ['reconciliation','Conferência','reconciliation.view'],['inventory','Estoque','inventory.view'],
 ['inventory-costs','Custos por fornecedor','inventory.view'],['suppliers','Fornecedores','suppliers.view'],
 ['purchases','Pedidos de compra','purchases.view'],['attachments','Documentos','attachments.view'],
 ['audit','Auditoria','audit.view'],['product-audit','Auditoria de produtos','audit.view'],
 ['import','Importar Excel','import.use'],['settings','Configurações','settings.manage']
];
const WIDGETS = [
 ['buy-sell','Compras, vendas e quebras','expenses.view'],['monthly-sales','Faturamento do mês'],
 ['sales-target','Meta atingida'],['sales-metrics','Vendas e quebras do dia'],
 ['cash-balance','Saldo do caixa','expenses.view'],['open-payables','Contas em aberto','expenses.view'],
 ['daily-alerts','Alertas do dia'],['daily-checklist','Checklist de abertura e fechamento'],
 ['today-result','Resultado do mês','expenses.view'],['sales-channels','Faturamento por canal'],
 ['daily-sales','Faturamento diário'],['dre-comparison','Comparativo gerencial','expenses.view'],
 ['expense-groups','Despesas por grupo','expenses.view'],['cash-forecast','Previsão de caixa','expenses.view']
];
const legacyRoles = key => MODULES.flatMap(([, ,items])=>items).find(([k])=>k===key)?.[2]||[];
const DEPENDENCIES = Object.fromEntries(MENUS.map(([page,,key])=>['menu.'+page,[key,...(page.startsWith('expenses.')?['menu.expenses']:[])]]));
for(const [widget] of WIDGETS)DEPENDENCIES['dashboard.'+widget]=['overview.view','menu.overview'];
MODULES.unshift(['menus','Menus e telas',MENUS.map(([page,label,key])=>['menu.'+page,'Mostrar: '+label,legacyRoles(key)])],
 ['dashboard','Blocos da tela inicial',WIDGETS.map(([widget,label,source])=>['dashboard.'+widget,label,source?legacyRoles(source):ALL])]);

const PERMISSIONS = {};
for (const [module, , items] of MODULES) for (const [key, label, roles] of items) PERMISSIONS[key] = { module, label, roles };
PERMISSIONS[GRANULAR_MARKER]={module:'internal',label:'Modelo detalhado',roles:ALL};
const KEYS = Object.keys(PERMISSIONS);

// [método, caminho, chave]. Rotas que não aparecem aqui seguem apenas o allow(...) do servidor.
const RULES = [
  ['GET','/api/reconciliation','reconciliation.view'], ['POST','/api/reconciliation','reconciliation.manage'],
  ['GET','/api/products/:id/history','inventory.view'], ['GET','/api/cash/movements/:id/history','cash.view'],
  ['GET','/api/dashboard/result','overview.view'], ['GET','/api/dashboard/forecast','dashboard.cash-forecast'], ['GET','/api/dashboard/series','overview.view'], ['GET','/api/dashboard/tasks','dashboard.daily-checklist'], ['GET','/api/dashboard/buy-sell','dashboard.buy-sell'], ['GET', '/api/dashboard', 'overview.view'], ['GET', '/api/operations/tasks', 'tasks.view'],
  ['POST', '/api/operations/tasks', 'tasks.manage'], ['POST', '/api/operations/tasks/:id', 'tasks.manage'],
  ['GET', '/api/management/command', 'pending.view'], ['GET', '/api/management/pending', 'pending.view'],
  ['POST', '/api/management/pending/:id', 'tasks.manage'], ['POST', '/api/management/days/:date/close', 'daily_closure.manage'],
  ['POST', '/api/management/days/:date/reopen', 'daily_closure.reopen'],
  ['GET', '/api/sales', 'sales.view'], ['GET', '/api/sales/comparison', 'sales.view'], ['GET', '/api/reports/sales.csv', 'sales.view'],
  ['POST', '/api/sales', 'sales.create'], ['PATCH', '/api/sales/:id', 'sales.edit'], ['DELETE', '/api/sales/:id', 'sales.delete'], ['POST', '/api/sales/:id/restore', 'sales.delete'],
  ['POST', '/api/categories', 'inventory.create'], ['POST', '/api/catalog/options', 'inventory.create'],
  ['GET', '/api/suppliers', 'suppliers.view'], ['POST', '/api/suppliers', 'suppliers.create'],
  ['GET', '/api/products', 'inventory.view'], ['GET', '/api/products/:id/lots', 'inventory.view'], ['GET', '/api/stock/cost-history', 'inventory.view'], ['GET', '/api/stock/movements', 'inventory.view'], ['GET', '/api/reports/stock.csv', 'inventory.view'],
  ['GET', '/api/waste/dishes', 'inventory.view'], ['GET', '/api/waste/dish-cost', 'inventory.view'], ['GET', '/api/waste/default-cost', 'inventory.view'], ['GET', '/api/waste/dishes/:id/photos/:filename', 'inventory.view'], ['POST', '/api/waste/dishes', 'inventory.create'], ['PATCH', '/api/waste/dishes/:id', 'inventory.edit'],
  ['POST', '/api/products', 'inventory.create'], ['POST', '/api/products/:id/lots', 'inventory.create'], ['POST', '/api/stock/movements', 'inventory.create'], ['POST', '/api/stock/counts', 'inventory.create'],
  ['PUT', '/api/products/:id', 'inventory.edit'],
  ['GET','/api/dish-discards','expenses.view'], ['GET','/api/dish-discard-photos/:id','expenses.view'],
  ['POST','/api/dish-discards','expenses.create'], ['POST','/api/dish-discards/:id/review','expenses.create'],
  ['GET', '/api/expenses', 'expenses.view'], ['GET', '/api/expenses/recurrences', 'expenses.view'], ['GET', '/api/reports/expenses.csv', 'expenses.view'],
  ['POST', '/api/expenses', 'expenses.create'], ['POST', '/api/expenses/recurrences', 'expenses.create'], ['POST', '/api/expenses/recurrences/:id/draft', 'expenses.create'], ['POST', '/api/expenses/:id/review', 'expenses.create'],
  ['PATCH', '/api/expenses/:id', 'expenses.edit'], ['DELETE', '/api/expenses/:id', 'expenses.delete'], ['POST', '/api/expenses/:id/restore', 'expenses.delete'],
  ['POST', '/api/expenses/:id/payments', 'expenses.pay'], ['PATCH', '/api/expenses/:id/payments/:paymentId', 'expenses.payment_edit'], ['DELETE', '/api/expenses/:id/payments/:paymentId', 'expenses.payment_delete'],
  ['GET', '/api/purchase-orders', 'purchases.view'], ['GET', '/api/suppliers/performance', 'purchases.view'],
  ['POST', '/api/purchase-orders', 'purchases.create'], ['POST', '/api/purchase-orders/:id/receive', 'purchases.receive'],
  ['POST', '/api/payment-methods', 'settings.manage'], ['PATCH', '/api/payment-methods/:id', 'settings.manage'],
  ['POST', '/api/expense-natures', 'settings.manage'], ['PATCH', '/api/expense-natures/:id', 'settings.manage'], ['DELETE', '/api/expense-natures/:id', 'settings.manage'],
  ['GET','/api/launch-responsibles','cash.view'], ['POST','/api/launch-responsibles','cash.move'], ['PATCH','/api/launch-responsibles/:id','settings.manage'], ['DELETE','/api/launch-responsibles/:id','settings.manage'],
  ['GET', '/api/cash', 'cash.view'], ['GET', '/api/cash/daily-closures', 'cash.analyze'], ['GET', '/api/cash/discrepancies', 'cash.analyze'], ['GET', '/api/cash/forecast', 'cash.analyze'], ['GET', '/api/reports/cash.csv', 'cash.analyze'],
  ['POST', '/api/settings/cash-discrepancy-alerts', 'settings.manage'],
  ['POST', '/api/cash/open', 'cash.open'], ['POST', '/api/cash/close', 'cash.close'], ['POST', '/api/cash/movements', 'cash.move'],
  ['PATCH', '/api/cash/movements/:id', 'cash.edit'], ['DELETE', '/api/cash/movements/:id', 'cash.delete'], ['POST', '/api/cash/movements/:id/restore', 'cash.delete'],
  ['GET', '/api/bank/accounts', 'banks.view'], ['GET', '/api/bank/flow', 'banks.view'],
  ['POST', '/api/bank/accounts', 'banks.manage'], ['PATCH', '/api/bank/accounts/:id', 'banks.manage'],
  ['POST', '/api/bank/movements', 'banks.move'], ['PATCH', '/api/bank/movements/:id', 'banks.edit'], ['POST', '/api/bank/movements/:id/reverse', 'banks.delete'],
  ['GET', '/api/dre', 'dre.view'], ['GET', '/api/reports/dre.csv', 'dre.view'],
  ['GET', '/api/reports/run', 'reports.view'], ['GET', '/api/reports/run.csv', 'reports.view'], ['GET', '/api/reports/saved', 'reports.view'], ['GET', '/api/budgets', 'reports.view'], ['GET', '/api/period-closures', 'reports.view'],
  ['POST', '/api/budgets', 'reports.manage'], ['POST', '/api/period-closures', 'reports.manage'], ['POST', '/api/reports/saved', 'reports.save'], ['POST', '/api/period-closures/:month/reopen', 'reports.reopen'],
  ['GET', '/api/audit', 'audit.view'], ['GET', '/api/audit/users', 'audit.view'], ['GET', '/api/products/audit', 'audit.view'],
  ['POST', '/api/settings', 'settings.manage'], ['POST', '/api/settings/supplier-form-fields', 'settings.manage'], ['POST', '/api/settings/login-logo', 'settings.manage'], ['DELETE', '/api/settings/login-logo', 'settings.manage'],
  ['POST', '/api/import/preview', 'import.use'], ['POST', '/api/import/legacy/preview', 'import.use'], ['POST', '/api/import/legacy/commit', 'import.use'], ['GET', '/api/import/batches', 'import.use'], ['POST', '/api/import/:id/reconcile', 'import.use'], ['POST', '/api/import/:id/commit', 'import.use'],
  ['POST', '/api/attachments', 'attachments.upload'], ['GET', '/api/attachments', 'attachments.view']
];
const COMPILED = RULES.map(([method, path, key]) => ({ method, key, re: new RegExp('^' + path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z]+/g, '[^/]+') + '/?$') }));

function permissionFor(method, fullPath) {
  const m = String(method || '').toUpperCase();
  for (const r of COMPILED) if (r.method === m && r.re.test(fullPath)) return r.key;
  return null;
}
function expandLegacy(list){
 const grants=new Set(list.filter(k=>PERMISSIONS[k]));
 if(grants.has(GRANULAR_MARKER))return grants;
 for(const [key,,source]of FRACTIONAL)if(grants.has(source))grants.add(key);
 for(const [page,,source]of MENUS)if(grants.has(source))grants.add('menu.'+page);
 if(grants.has('overview.view'))for(const [widget,,source]of WIDGETS)if(!source||grants.has(source))grants.add('dashboard.'+widget);
 grants.add(GRANULAR_MARKER);return grants;
}
const defaultsFor=role=>[...expandLegacy(KEYS.filter(k=>!k.startsWith('menu.')&&!k.startsWith('dashboard.')&&k!==GRANULAR_MARKER&&k!=='cash.shift'&&PERMISSIONS[k].roles.includes(role)))];
function effectivePermissions(role,stored){
 if(role==='admin')return new Set(KEYS);
 return Array.isArray(stored)?expandLegacy(stored):new Set(defaultsFor(role));
}
function normalizePermissions(input,role){
 if(input===null||input===undefined||input==='')return null;
 const list=Array.isArray(input)?input:String(input).split(',');
 const grants=new Set(list.map(String).filter(k=>PERMISSIONS[k]));
 // Old clients preserve their existing semantics. New clients send the model marker.
 const expanded=grants.has(GRANULAR_MARKER)?grants:expandLegacy([...grants]);
 for(const key of expanded)for(const dep of DEPENDENCIES[key]||[])expanded.add(dep);
 expanded.delete('cash.shift');expanded.add(GRANULAR_MARKER);
 const clean=[...expanded].sort(),base=defaultsFor(role).sort();
 return clean.length===base.length&&clean.every((k,i)=>k===base[i])?null:clean;
}
function catalog() {
  return {
    marker: GRANULAR_MARKER, dependencies: DEPENDENCIES,
    modules: MODULES.map(([module, label, items]) => ({ module, label, items: items.filter(([key])=>key!=='cash.shift').map(([key, itemLabel]) => ({ key, label: itemLabel })) })),
    defaults: Object.fromEntries(['admin', 'owner', 'finance', 'operations', 'auditor'].map(r => [r, [...effectivePermissions(r, null)]]))
  };
}

module.exports = { PERMISSIONS, KEYS, RULES, permissionFor, effectivePermissions, normalizePermissions, defaultsFor, catalog, expandLegacy, MENUS, WIDGETS, GRANULAR_MARKER };
