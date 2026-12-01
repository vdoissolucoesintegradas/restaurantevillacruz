const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// Transactional records only. Access, settings and reference catalogs are retained.
const TABLES = [
  'approval_requests', 'attachments', 'audit_log', 'bank_movements',
  'bank_reconciliations', 'budget_plans', 'cash_movements', 'cash_sessions',
  'daily_breakages', 'daily_management_closures', 'expense_installments',
  'expense_payments', 'expenses', 'financial_requests', 'import_batches',
  'management_pending_events', 'management_pending_items', 'operational_tasks',
  'period_closures', 'prepared_dish_waste', 'purchase_order_items',
  'purchase_orders', 'sale_receipts', 'sales', 'stock_count_lines',
  'stock_counts', 'stock_lots', 'stock_movements'
];

async function resetOperationalDataOnce(pool, runId, uploadDir) {
  if (!runId) return null;
  if (!/^villa-cruz-operational-[a-z0-9-]{8,50}$/.test(runId)) throw new Error('Identificador da limpeza inválido.');
  const root = path.resolve(uploadDir);
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH && root !== path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH)) throw new Error('O diretório de backup não está no volume Railway.');
  const client = await pool.connect();
  const backupDir = path.join(root, 'reset-backups');
  const temporaryFile = path.join(backupDir, `${runId}.tmp`);
  const backupFile = path.join(backupDir, `${runId}.jsonl`);
  let handle;
  let committed = false;
  const assets = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(648273911)');
    const previous = await client.query('SELECT id,counts,backup_file FROM operational_reset_runs WHERE id=$1', [runId]);
    if (previous.rowCount) { await client.query('COMMIT'); return { alreadyDone: true, ...previous.rows[0] }; }
    await client.query(`LOCK TABLE ${[...TABLES,'bank_accounts'].join(', ')} IN ACCESS EXCLUSIVE MODE`);
    await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
    handle = await fs.open(temporaryFile, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    async function write(line) { const output = `${JSON.stringify(line)}\n`; await handle.write(output); hash.update(output); }
    await write({ type: 'manifest', runId, tables: [...TABLES,'bank_accounts'], createdAt: new Date().toISOString() });
    const counts = {};
    for (const table of [...TABLES,'bank_accounts']) {
      let offset = 0;
      while (true) {
        const result = await client.query(`SELECT * FROM ${table} ORDER BY 1 LIMIT 500 OFFSET $1`, [offset]);
        for (const row of result.rows) {
          await write({ table, row });
          if (table === 'attachments' && /^[a-f0-9-]{36}$/i.test(row.stored_name || '')) assets.push({ from: path.join(root,row.stored_name), to: path.join(backupDir,runId,'attachments',row.stored_name) });
          if (table === 'prepared_dish_waste') for (const photo of row.photos || []) if (/^[a-f0-9-]{36}\.(jpg|png|webp)$/i.test(photo.filename || '')) assets.push({ from: path.join(root,'prepared-dishes',photo.filename), to: path.join(backupDir,runId,'prepared-dishes',photo.filename) });
        }
        offset += result.rowCount;
        if (result.rowCount < 500) break;
      }
      counts[table] = offset;
    }
    await handle.sync();
    await handle.close(); handle = null;
    await fs.rename(temporaryFile, backupFile);
    const sha256 = hash.digest('hex');
    await client.query(`TRUNCATE TABLE ${TABLES.join(', ')} RESTRICT`);
    await client.query('UPDATE bank_accounts SET opening_cents=0,opening_date=CURRENT_DATE,updated_at=now()');
    await client.query('INSERT INTO operational_reset_runs(id,counts,backup_file,backup_sha256) VALUES($1,$2::jsonb,$3,$4)', [runId,JSON.stringify(counts),backupFile,sha256]);
    await client.query('COMMIT'); committed = true;
    let archivedAssets = 0;
    let missingAssets = 0;
    let archiveErrors = 0;
    for (const asset of assets) {
      try { await fs.mkdir(path.dirname(asset.to),{recursive:true,mode:0o700}); await fs.rename(asset.from,asset.to); archivedAssets++; }
      catch (error) { if(error.code==='ENOENT') missingAssets++; else archiveErrors++; }
    }
    return { alreadyDone: false, id: runId, counts, backupFile, sha256, archivedAssets, missingAssets, archiveErrors };
  } catch (error) {
    if (!committed) await client.query('ROLLBACK').catch(()=>{});
    if (handle) await handle.close().catch(()=>{});
    await fs.unlink(temporaryFile).catch(()=>{});
    throw error;
  } finally { client.release(); }
}

module.exports = { resetOperationalDataOnce, TABLES };
