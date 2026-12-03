const finalizers = ['cash', 'credit', 'debit', 'postpaid', 'pix'];
const movementKeys = ['gross', 'cancel_items', 'cancel_coupons', 'discount_items', 'discount_coupons', 'additions'];

function readCashReceipt(body, parseMoney, breakdown) {
  if (body.close_receipt === undefined) return {receipt:null, hasDifference:false};
  const input = body.close_receipt;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {error:'Revise o comprovante de fechamento.'};
  const receipt = {version:1, movement:{}, finalizers:[], cards:[]};
  for (const key of ['operator', 'supervisor', 'store', 'register', 'document']) {
    receipt[key] = String(input[key] || '').trim().slice(0,160);
  }
  if (!receipt.operator || !receipt.supervisor || input.acknowledged !== true) {
    return {error:'Informe atendente e supervisor e confirme a conferência do fechamento.'};
  }
  receipt.acknowledged = true;
  for (const key of movementKeys) {
    const row = input.movement?.[key];
    const amount = parseMoney(row?.amount);
    const quantity = Number(row?.quantity);
    if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 10000000) {
      return {error:'Revise quantidades e valores do movimento do operador.'};
    }
    receipt.movement[key] = {quantity, amount_cents:amount};
  }
  receipt.sales_count = Number(input.sales_count);
  if (!Number.isSafeInteger(receipt.sales_count) || receipt.sales_count < 0 || receipt.sales_count > 10000000) {
    return {error:'Informe uma quantidade válida de vendas.'};
  }
  receipt.sales_cents = breakdown.values[0];
  receipt.ticket_average_cents = receipt.sales_count ? Math.round(receipt.sales_cents / receipt.sales_count) : null;
  let hasDifference = false;
  for (const [index, key] of finalizers.entries()) {
    const typed = parseMoney(input.typed?.[key]);
    if (!Number.isSafeInteger(typed) || typed < 0) return {error:'Preencha os valores digitados de todas as finalizadoras.'};
    const calculated = breakdown.values[index + 1];
    const difference = typed - calculated;
    hasDifference ||= difference !== 0;
    receipt.finalizers.push({key, typed_cents:typed, calculated_cents:calculated, difference_cents:difference});
  }
  if (!Array.isArray(input.cards) || input.cards.length > 60) return {error:'Revise as operações de cartões (até 60 linhas).'};
  for (const card of input.cards) {
    const description = String(card.description || '').trim().slice(0,160);
    const amount = parseMoney(card.amount);
    if (!description || !Number.isSafeInteger(amount) || amount < 0) return {error:'Informe descrição e valor válido de cada operação de cartão.'};
    receipt.cards.push({description, amount_cents:amount});
  }
  receipt.cards_total_cents = receipt.cards.reduce((sum, card) => sum + card.amount_cents, 0);
  receipt.finalizer_difference_cents = receipt.finalizers.reduce((sum, row) => sum + row.difference_cents, 0);
  return {receipt, hasDifference};
}

module.exports = {readCashReceipt};
