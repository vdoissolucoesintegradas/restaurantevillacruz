const {readCashReceipt}=require('./cash-receipt');
require('dotenv').config();
const {productDetails,cashDetails,saveDetails,registerTraceability}=require('./traceability');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const ExcelJS = require('exceljs');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const {readCloseTotals,breakageCost}=require('./cash-day');
const app = express();
const isProd = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT || 3000);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c timezone=America/Sao_Paulo', ssl: process.env.PGSSLMODE === 'verify-full' ? { rejectUnauthorized: true } : undefined, max: 10 });
let dummyPasswordHash;
const roles = ['admin', 'owner', 'finance', 'operations', 'auditor'];
const businessObjectValues=['INSUMOS','DESCARTÁVEIS','LIMPEZA','MANUTENÇÃO','UTENSÍLIOS','INVESTIMENTO'];
function expenseCategorySplit(body, total, old = {}) {
  const primary = body.business_object === undefined ? old.business_object : text(body.business_object,80).toLocaleUpperCase('pt-BR');
  if (body.business_object !== undefined && !businessObjectValues.includes(primary)) return {error:'Selecione uma categoria de nota válida.'};
  const secondary = body.secondary_business_object === undefined
    ? old.secondary_business_object || null
    : text(body.secondary_business_object,80).toLocaleUpperCase('pt-BR') || null;
  const secondaryAmount = body.secondary_business_object === undefined
    ? (old.secondary_business_object_cents == null ? null : Number(old.secondary_business_object_cents))
    : parseMoney(body.secondary_business_object_amount);
  if (!secondary && secondaryAmount === null && parseMoney(body.business_object_amount) === null) return {primary, secondary:null, secondaryAmount:null};
  if (!businessObjectValues.includes(primary) || !businessObjectValues.includes(secondary) || primary === secondary)
    return {error:'Selecione duas categorias de nota diferentes.'};
  const primaryAmount = body.secondary_business_object === undefined && body.business_object_amount === undefined
    ? Number(old.total_cents) - secondaryAmount
    : parseMoney(body.business_object_amount);
  if (!Number.isSafeInteger(primaryAmount) || !Number.isSafeInteger(secondaryAmount) || primaryAmount <= 0 || secondaryAmount <= 0 || primaryAmount + secondaryAmount !== total)
    return {error:'A soma dos valores das categorias deve ser igual ao valor final da NF.'};
  return {primary, secondary, secondaryAmount};
}
function normalizeExpenseDueStatusOverride(value){const raw=text(value,20).toLocaleUpperCase('pt-BR');if(!raw)return null;if(['X','VENCE_HOJE','VENCEU'].includes(raw))return raw;const match=raw.match(/^DAYS:(\d{1,3})$/),days=match?Number(match[1]):0;return days>=1&&days<=365?`DAYS:${days}`:undefined;}
const roleLabels = { admin: 'Administrador', owner: 'Proprietário/Gestor', finance: 'Financeiro', operations: 'Operação', auditor: 'Consulta/Auditoria' };
const responsibleCatalogEmail = (process.env.RESPONSIBLE_CATALOG_EMAIL?.trim() || process.env.ADMIN_EMAIL?.trim() || '').toLowerCase();
function canManageResponsibleCatalog(email, grants) {
  return Boolean(responsibleCatalogEmail && email?.toLowerCase() === responsibleCatalogEmail && grants.has('settings.manage'));
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: (Number(process.env.MAX_UPLOAD_MB) || 10) * 1024 * 1024, files: 1 } });
const legacyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: (Number(process.env.MAX_UPLOAD_MB) || 10) * 1024 * 1024, files: 6 } });
const { parseLegacyWorkbooks, settleInstallment } = require('./legacy-import');
const permissions = require('./permissions');
const {filterDashboard,filterResult}=require('./dashboard-access');
const loginLogoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const loginLogoTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

function fail(res, status, message) { return res.status(status).json({ error: message }); }
function id() { return crypto.randomUUID(); }
function receiveLoginLogo(req, res, next) {
  loginLogoUpload.single('file')(req, res, error => {
    if (error instanceof multer.MulterError) return fail(res, 413, 'A logo deve ter no máximo 5 MB.');
    if (error) return next(error);
    next();
  });
}
function brandingDir() { return path.join(path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'data', 'uploads')), 'branding'); }
async function readLoginLogo() {
  const directory = brandingDir();
  try {
    const metadata = JSON.parse(await fs.readFile(path.join(directory, 'login-logo.json'), 'utf8'));
    const extension = loginLogoTypes[metadata.mime_type];
    if (!extension || !new RegExp(`^login-logo-[0-9a-f-]+\\.${extension}$`).test(metadata.file_name || '')) return null;
    const filePath = path.join(directory, metadata.file_name);
    await fs.access(filePath);
    return { ...metadata, file_path: filePath };
  } catch { return null; }
}
function detectLoginLogoType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
function parseMoney(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) : null;
  if (value === null || value === undefined || String(value).trim() === '') return null;
  let s = String(value).trim().replace(/R\$|\s/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
function parseQty(value) { const n = Number(String(value ?? '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; }
function validDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`)); }
function normalizeDate(v) { const s=String(v??'').trim(); if(validDate(s))return s; const m=s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/); if(!m)return null; const iso=`${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`; return validDate(iso)?iso:null; }
function localToday() { return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()); }
function localDateAfter(days) { return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(Date.now()+days*86400000)); }
function text(v, max = 250) { return String(v ?? '').trim().slice(0, max); }
function jsonable(v) { return v === undefined ? null : v; }
async function periodIsClosed(unitId,date,queryable=pool){if(!validDate(date))return false;const month=date.slice(0,7)+'-01';const result=await queryable.query("SELECT 1 FROM period_closures WHERE unit_id=$1 AND month_start=$2::date AND status='closed'",[unitId,month]);return result.rowCount>0;}

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(648273910)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const files = (await fs.readdir(path.join(__dirname, 'migrations'))).filter(f => f.endsWith('.sql')).sort();
    for (const file of files) {
      const exists = await client.query('SELECT 1 FROM schema_migrations WHERE version=$1', [file]);
      if (!exists.rowCount) {
        await client.query(await fs.readFile(path.join(__dirname, 'migrations', file), 'utf8'));
        await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [file]);
      }
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
function uiPath(req) {
  try { const raw = req.get && req.get('X-Caminho'); if (!raw) return null; return decodeURIComponent(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || null; } catch { return null; }
}
async function audit(client, req, unitId, action, entityType, entityId, beforeData, afterData, reason = null) {
  await client.query(`INSERT INTO audit_log(id,unit_id,user_id,action,entity_type,entity_id,reason,before_data,after_data,request_id,ui_path)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)`, [id(), unitId, req.session.user.id, action, entityType, entityId || null, reason, JSON.stringify(jsonable(beforeData)), JSON.stringify(jsonable(afterData)), req.id, uiPath(req)]);
}
async function inTx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const value = await fn(client); await client.query(value && value.error ? 'ROLLBACK' : 'COMMIT'); return value; }
  catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => { req.id = crypto.randomUUID(); res.setHeader('X-Request-Id', req.id); next(); });
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], styleSrcAttr: ["'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: '1mb' }));
app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true, tableName: 'app_sessions' }),
  name: 'villa.sid', secret: process.env.SESSION_SECRET,
  resave: false, saveUninitialized: false, rolling: true,
  cookie: { httpOnly: true, secure: isProd, sameSite: 'lax', maxAge: 8 * 60 * 60 * 1000 }
}));

function requireAuth(req, res, next) {
  if (!req.session.user) return fail(res, 401, 'Faça login para continuar.');
  next();
}
function allow(...allowed) {
  return (req, res, next) => {
    if (!req.session.user) return fail(res, 401, 'Faça login para continuar.');
    if (req.permitted) return next();
    if (!allowed.includes(req.session.user.role)) return fail(res, 403, 'Seu perfil não permite esta ação.');
    next();
  };
}
function csrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const sent = req.get('X-CSRF-Token') || '';
  const expected = req.session.csrf || '';
  const sentBytes = Buffer.from(sent);
  const expectedBytes = Buffer.from(expected);
  if (!/^[0-9a-f]{64}$/.test(sent) || sentBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(sentBytes, expectedBytes)) return fail(res, 403, 'Sessão expirada ou token de segurança inválido. Atualize a página.');
  next();
}
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.use('/api', csrf);
app.get('/api/public/login-logo', async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const logo = await readLoginLogo();
    if (logo) { res.type(logo.mime_type); return res.sendFile(logo.file_path); }
    res.type('image/png');
    res.sendFile(path.join(__dirname, 'public', 'villa-cruz-logo.png'));
  } catch (e) { next(e); }
});

const authLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: 'draft-7', legacyHeaders: false, handler: (req, res) => fail(res, 429, 'Não foi possível autenticar agora. Aguarde alguns minutos e tente novamente.') });
app.get('/api/auth/csrf', (req, res) => { req.session.csrf ||= crypto.randomBytes(32).toString('hex'); res.json({ token: req.session.csrf }); });
app.post('/api/auth/login', authLimit, async (req, res, next) => {
  try {
    const rawEmail = req.body?.email;
    const rawPassword = req.body?.password;
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    const validEmail = email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const validPassword = password.length > 0 && Buffer.byteLength(password, 'utf8') <= 72;
    const userResult = validEmail ? await pool.query('SELECT id,name,email,password_hash,role,active,must_change_password,permissions FROM users WHERE email=$1', [email]) : { rows: [] };
    const user = userResult.rows[0];
    const passwordMatches = await bcrypt.compare(validPassword ? password : 'invalid-credential', user?.password_hash || dummyPasswordHash);
    const ok = validEmail && validPassword && user?.active && passwordMatches;
    if (!ok) return fail(res, 401, 'E-mail ou senha inválidos.');
    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.user = { id: user.id, name: user.name, role: user.role, roleLabel: roleLabels[user.role], mustChangePassword: user.must_change_password };
      req.session.csrf = crypto.randomBytes(32).toString('hex');
      const grants = permissions.effectivePermissions(user.role, user.permissions);
      req.session.save(err2 => err2 ? next(err2) : res.json({ user: { ...req.session.user, permissions: [...grants], canManageResponsibleCatalog: canManageResponsibleCatalog(user.email, grants) }, csrf: req.session.csrf }));
    });
  } catch (e) { next(e); }
});
app.post('/api/auth/change-password', authLimit, requireAuth, async (req, res, next) => {
  try {
    if (!req.session.user.mustChangePassword) return fail(res, 403, 'A troca obrigatória de senha não está pendente nesta sessão.');
    const currentPassword = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
    const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
    const confirmation = typeof req.body?.confirm_password === 'string' ? req.body.confirm_password : '';
    if (newPassword.length < 12 || Buffer.byteLength(newPassword, 'utf8') > 72) return fail(res, 400, 'A nova senha deve ter pelo menos 12 caracteres e no máximo 72 bytes em UTF-8.');
    if (newPassword !== confirmation) return fail(res, 400, 'A confirmação da senha não confere.');
    const found = await pool.query('SELECT password_hash,active FROM users WHERE id=$1', [req.session.user.id]);
    if (!found.rowCount || !found.rows[0].active) return fail(res, 401, 'Conta indisponível. Entre novamente.');
    if (!await bcrypt.compare(currentPassword, found.rows[0].password_hash)) return fail(res, 400, 'A senha atual está incorreta.');
    if (await bcrypt.compare(newPassword, found.rows[0].password_hash)) return fail(res, 400, 'Escolha uma senha diferente da senha atual.');
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const updated = await pool.query('UPDATE users SET password_hash=$1,must_change_password=false,updated_at=now() WHERE id=$2 AND password_hash=$3 AND must_change_password=true RETURNING id', [passwordHash, req.session.user.id, found.rows[0].password_hash]);
    if (!updated.rowCount) return fail(res, 409, 'A senha já foi alterada. Entre novamente com a nova senha.');
    await pool.query("DELETE FROM app_sessions WHERE sess->'user'->>'id'=$1", [req.session.user.id]);
    await audit(pool, req, 'villa-cruz', 'change', 'user_password', req.session.user.id, null, { must_change_password: false });
    const user = { ...req.session.user, mustChangePassword: false };
    req.session.regenerate(err => {
      if (err) return next(err);
      req.session.user = user;
      req.session.csrf = crypto.randomBytes(32).toString('hex');
      req.session.save(err2 => err2 ? next(err2) : res.json({ user, csrf: req.session.csrf }));
    });
  } catch (e) { next(e); }
});
app.get('/api/auth/me', requireAuth, async (req, res, next) => {
  try {
    const units = await pool.query(`SELECT b.id,b.name FROM business_units b JOIN user_units u ON u.unit_id=b.id WHERE u.user_id=$1 AND b.active ORDER BY b.name`, [req.session.user.id]);
    const me = (await pool.query('SELECT role,permissions,appearance,email FROM users WHERE id=$1', [req.session.user.id])).rows[0] || {};
    const grants = permissions.effectivePermissions(me.role || req.session.user.role, me.permissions);
    res.json({ user: { ...req.session.user, role: me.role || req.session.user.role, appearance: me.appearance || {}, permissions: [...grants], canManageResponsibleCatalog: canManageResponsibleCatalog(me.email, grants) }, units: units.rows, csrf: req.session.csrf });
  } catch (e) { next(e); }
});
app.patch('/api/auth/color-mode', requireAuth, async (req, res, next) => {
  try {
    const mode = req.body?.mode;
    if (mode !== 'light' && mode !== 'dark') return fail(res, 400, 'Selecione Claro ou Escuro.');
    await pool.query(
      "UPDATE users SET appearance=jsonb_set(COALESCE(appearance,'{}'::jsonb),'{mode}',to_jsonb($1::text)),updated_at=now() WHERE id=$2",
      [mode, req.session.user.id]
    );
    res.json({ mode });
  } catch (e) { next(e); }
});
app.patch('/api/auth/zoom', requireAuth, async (req, res, next) => {
  try {
    const zoom = req.body?.zoom;
    if (!Number.isInteger(zoom) || zoom < 75 || zoom > 110 || zoom % 5 !== 0) {
      return fail(res, 400, 'Escolha um zoom entre 75% e 110%, em passos de 5%.');
    }
    await pool.query(
      "UPDATE users SET appearance=jsonb_set(COALESCE(appearance,'{}'::jsonb),'{zoom}',to_jsonb($1::integer)),updated_at=now() WHERE id=$2",
      [zoom, req.session.user.id]
    );
    res.json({ zoom });
  } catch (e) { next(e); }
});
app.patch('/api/auth/appearance', requireAuth, async (req, res, next) => {
  try {
    const appearance=req.body?.appearance;
    if(!appearance||typeof appearance!=='object'||Array.isArray(appearance))return fail(res,400,'Preferência visual inválida.');
    const mode=appearance.mode==='dark'?'dark':'light',preset=text(appearance.preset,24),accent=text(appearance.accent,7),nav=text(appearance.nav,7);
    if(!/^#[0-9a-f]{6}$/i.test(accent)||!/^#[0-9a-f]{6}$/i.test(nav)||!['villa','vermelho','confianca','equilibrio','amarelo','energia','criatividade','preto','branco','grafite-neutro','azul-profundo','oceano','vinho','floresta','grafite','lavanda','custom'].includes(preset))return fail(res,400,'Defina um tema e cores válidas.');
    let progressColors;
    if(appearance.progressColors!==undefined){
      if(!Array.isArray(appearance.progressColors)||appearance.progressColors.length!==4||!appearance.progressColors.every(color=>typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)))return fail(res,400,'Informe exatamente quatro cores válidas para as barras de evolução.');
      progressColors=appearance.progressColors;
    }
    const colorKeys=['page','panel','soft','control','text','muted','border','header','nav'],colors={};
    if(appearance.colors!==undefined&&(!appearance.colors||typeof appearance.colors!=='object'||Array.isArray(appearance.colors)))return fail(res,400,'A paleta visual é inválida.');
    for(const colorMode of ['light','dark']){
      const palette=appearance.colors?.[colorMode];
      if(palette===undefined)continue;
      if(!palette||typeof palette!=='object'||Array.isArray(palette))return fail(res,400,'A paleta visual é inválida.');
      colors[colorMode]={};
      for(const key of colorKeys){
        if(palette[key]===undefined)continue;
        const color=text(palette[key],7);
        if(!/^#[0-9a-f]{6}$/i.test(color))return fail(res,400,'Use códigos de cor hexadecimais válidos.');
        colors[colorMode][key]=color;
      }
    }
    const value={mode,preset,accent,nav,...(Object.keys(colors).length?{colors}:{}),...(progressColors?{progressColors}:{})};
    await pool.query("UPDATE users SET appearance=$1::jsonb || jsonb_strip_nulls(jsonb_build_object('zoom',appearance->'zoom')),updated_at=now() WHERE id=$2",[JSON.stringify(value),req.session.user.id]);
    res.json({appearance:value});
  } catch(e){next(e);}
});
app.post('/api/auth/logout', requireAuth, (req, res, next) => req.session.destroy(e => e ? next(e) : res.clearCookie('villa.sid', { httpOnly: true, sameSite: 'lax', secure: isProd }).json({ ok: true })));
app.post('/api/auth/password-link/reset', authLimit, async (req, res, next) => {
  try {
    const token=typeof req.body?.token==='string'?req.body.token:'',password=typeof req.body?.new_password==='string'?req.body.new_password:'',confirmation=typeof req.body?.confirm_password==='string'?req.body.confirm_password:'';
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))return fail(res,400,'Este link não é válido. Peça um novo link ao administrador.');
    if(password.length<12||Buffer.byteLength(password,'utf8')>72)return fail(res,400,'A nova senha deve ter pelo menos 12 caracteres e no máximo 72 bytes em UTF-8.');
    if(password!==confirmation)return fail(res,400,'A confirmação da senha não confere.');
    const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const row=(await pool.query(`SELECT t.id token_id,u.id user_id,u.password_hash,u.active FROM password_reset_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at>clock_timestamp() AND u.deleted_at IS NULL`,[tokenHash])).rows[0];
    if(!row||!row.active)return fail(res,410,'Este link expirou ou já foi usado. Peça um novo link ao administrador.');
    if(await bcrypt.compare(password,row.password_hash))return fail(res,400,'Escolha uma senha diferente da senha atual.');
    const passwordHash=await bcrypt.hash(password,12);
    await inTx(async c=>{
      const user=(await c.query('SELECT active,password_hash FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[row.user_id])).rows[0];
      const valid=await c.query('SELECT id FROM password_reset_tokens WHERE id=$1 AND used_at IS NULL AND expires_at>clock_timestamp()',[row.token_id]);
      if(!user?.active||!valid.rowCount)throw Object.assign(new Error('Este link expirou ou já foi usado. Peça um novo link ao administrador.'),{status:410});
      if(user.password_hash!==row.password_hash&&await bcrypt.compare(password,user.password_hash))throw Object.assign(new Error('Escolha uma senha diferente da senha atual.'),{status:400});
      const changed=await c.query('UPDATE users SET password_hash=$1,must_change_password=false,updated_at=now() WHERE id=$2 RETURNING id',[passwordHash,row.user_id]);
      await c.query('UPDATE password_reset_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL',[row.user_id]);
      await c.query("DELETE FROM app_sessions WHERE sess->'user'->>'id'=$1",[row.user_id]);
      const unit=await c.query('SELECT unit_id FROM user_units WHERE user_id=$1 ORDER BY unit_id LIMIT 1',[row.user_id]);
      if(unit.rowCount)await c.query(`INSERT INTO audit_log(id,unit_id,user_id,action,entity_type,entity_id,reason,before_data,after_data,request_id) VALUES($1,$2,NULL,'change','user_password',$3,'Senha atualizada por link temporário.',$4::jsonb,$5::jsonb,$6)`,[id(),unit.rows[0].unit_id,row.user_id,JSON.stringify({must_change_password:true}),JSON.stringify({must_change_password:false}),req.id]);
      return changed.rows[0];
    });
    res.json({ok:true});
  } catch(e) { if(e.status)return fail(res,e.status,e.message);next(e); }
});

async function unitFor(req) {
  const requested = text(req.query.unit_id || req.body?.unit_id, 100);
  const q = await pool.query(`SELECT b.id,b.name FROM business_units b JOIN user_units u ON u.unit_id=b.id WHERE u.user_id=$1 AND b.active AND ($2='' OR b.id=$2) ORDER BY b.name LIMIT 1`, [req.session.user.id, requested]);
  return q.rows[0] || null;
}
async function routeUnit(req, res) { const unit = await unitFor(req); if (!unit) fail(res, 403, 'Unidade não autorizada.'); return unit; }
async function paymentMethodLabel(unitId, value) { const raw=text(value,80); if(!raw)return null; const result=await pool.query('SELECT name FROM payment_methods WHERE unit_id=$1 AND (id=$2 OR lower(name)=lower($2)) ORDER BY active DESC LIMIT 1',[unitId,raw]); return result.rows[0]?.name||raw; }
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  requireAuth(req, res, () => {
    if (req.session.user.mustChangePassword) return fail(res, 428, 'Troque sua senha para continuar.');
    next();
  });
});
app.use('/api', async (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  try {
    const row = (await pool.query('SELECT role,active,permissions,email FROM users WHERE id=$1', [req.session.user.id])).rows[0];
    if (!row || !row.active) return fail(res, 401, 'Faça login para continuar.');
    req.session.user.role = row.role; req.session.user.roleLabel = roleLabels[row.role];
    req.permissions = permissions.effectivePermissions(row.role, row.permissions);
    req.canManageResponsibleCatalog = canManageResponsibleCatalog(row.email, req.permissions);
    req.can = key => req.permissions.has(key);
    const key = permissions.permissionFor(req.method, req.baseUrl + req.path);
    if (key) { if (!req.can(key)) return fail(res, 403, 'Seu acesso não permite esta ação.'); req.permitted = true; }
    next();
  } catch (e) { next(e); }
});

app.get('/api/units', async (req, res, next) => {
  try { const r = await pool.query(`SELECT b.id,b.name FROM business_units b JOIN user_units u ON u.unit_id=b.id WHERE u.user_id=$1 AND b.active ORDER BY b.name`, [req.session.user.id]); res.json(r.rows); }
  catch (e) { next(e); }
});

// Dashboard read models return only explicitly allowed blocks, without granting module access.
app.use('/api/dashboard/result',(req,res,next)=>{
 if(!['today-result','dre-comparison','expense-groups'].some(k=>req.can('dashboard.'+k)))return fail(res,403,'Este bloco da tela inicial não está liberado.');
 const json=res.json.bind(res);res.json=data=>json(res.statusCode>=400?data:filterResult(data,req.permissions));next();
});
app.get('/api/dashboard/series',async(req,res,next)=>{try{
 const channels=req.can('dashboard.sales-channels'),daily=req.can('dashboard.daily-sales');
 if(!channels&&!daily)return fail(res,403,'Os gráficos de faturamento não estão liberados.');
 const u=await routeUnit(req,res);if(!u)return;
 const from=validDate(req.query.from)?req.query.from:localToday().slice(0,7)+'-01',to=validDate(req.query.to)?req.query.to:localToday();
 if(from>to)return fail(res,400,'Revise o período.');
 const result=await pool.query(`SELECT ${daily?'sale_date::text':"date_trunc('month',sale_date)::date::text AS sale_date"},${channels?'channel':"NULL::text AS channel"},sum(amount_cents)::text amount_cents,'confirmed'::text status FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $2 AND $3 GROUP BY ${daily?'sale_date':"date_trunc('month',sale_date)"}${channels?',channel':''} ORDER BY sale_date`,[u.id,from,to]);
 res.json(result.rows);
}catch(error){next(error);}});
app.get('/api/dashboard', async (req, res, next) => {
  try {
    const unit = await routeUnit(req, res); if (!unit) return;
    const from = validDate(req.query.from) ? req.query.from : localToday();
    const to = validDate(req.query.to) ? req.query.to : from;
    const monthFrom = `${from.slice(0, 7)}-01`;
    const [sales, salesMonth, payables, cash, stock, due, salesIndicators, breakageIndicators] = await Promise.all([
      pool.query(`SELECT COALESCE(sum(amount_cents),0)::text AS amount,COALESCE(sum(target_cents),0)::text AS target,count(*)::int AS days FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 AND status='confirmed'`, [unit.id, from, to]),
      pool.query(`SELECT COALESCE(sum(amount_cents),0)::text AS amount,count(*)::int AS days FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 AND status='confirmed'`, [unit.id, monthFrom, from]),
      pool.query(`SELECT COALESCE(sum(e.total_cents-COALESCE(p.paid,0)),0)::text AS amount FROM expenses e LEFT JOIN (SELECT expense_id,sum(paid_cents) paid FROM expense_installments GROUP BY expense_id) p ON p.expense_id=e.id WHERE e.unit_id=$1 AND e.status='open'`, [unit.id]),
      cashOnHand(pool, unit.id).then(c => ({ rows: [{ amount: c.cents,open_session:c.source==='open'?{shift_name:c.shift_name}:null }] })),
      pool.query(`SELECT (SELECT count(*) FROM products p WHERE p.unit_id=$1 AND p.active AND p.minimum_quantity>0 AND COALESCE((SELECT sum(l.quantity_remaining) FROM stock_lots l WHERE l.product_id=p.id AND l.unit_id=p.unit_id),0)<=p.minimum_quantity)::int low_stock,(SELECT count(*) FROM stock_lots WHERE unit_id=$1 AND quantity_remaining>0 AND expires_on<CURRENT_DATE)::int expired,(SELECT count(DISTINCT p.id) FROM products p JOIN stock_lots l ON l.product_id=p.id AND l.unit_id=p.unit_id WHERE p.unit_id=$1 AND p.active AND p.expiry_alert_days>0 AND l.quantity_remaining>0 AND l.expires_on BETWEEN CURRENT_DATE AND CURRENT_DATE+p.expiry_alert_days)::int expires_soon`, [unit.id]),
      pool.query(`SELECT count(*) FILTER(WHERE due_date<CURRENT_DATE)::int overdue,count(*) FILTER(WHERE due_date BETWEEN CURRENT_DATE AND CURRENT_DATE+7)::int due_soon FROM expenses WHERE unit_id=$1 AND status='open'`, [unit.id]),
      pool.query(`SELECT COALESCE(sum(amount_cents) FILTER (WHERE status IN ('confirmed','void')),0)::text gross_cents, COALESCE(sum(amount_cents) FILTER (WHERE status='void'),0)::text cancellations_cents, COALESCE(sum(amount_cents) FILTER (WHERE status='confirmed'),0)::text net_cents, count(*) FILTER (WHERE status='confirmed')::int confirmed_entries FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3`, [unit.id,from,to]),
      pool.query(`SELECT COALESCE(sum(round(quantity_kg*unit_cost_cents)),0)::text amount_cents FROM daily_breakages WHERE unit_id=$1 AND breakage_date BETWEEN $2 AND $3`, [unit.id,from,to]),
    ]);
    const canFinance=req.can('dashboard.cash-balance')||req.can('dashboard.open-payables')||req.can('dashboard.daily-alerts');
    const indicators=salesIndicators.rows[0],net=BigInt(indicators.net_cents),entries=BigInt(indicators.confirmed_entries),loss=BigInt(breakageIndicators.rows[0].amount_cents);
    res.json(filterDashboard({ unit, period: { from, to, state: 'aberto' }, sales: sales.rows[0], sales_month: salesMonth.rows[0], sales_indicators:{...indicators,average_entry_cents:entries?(net/entries).toString():'0'}, breakages:{amount_cents:loss.toString(),percent_of_net_sales:net?Number(loss*10000n/net)/100:null}, cash_open:cash.rows[0].open_session, finance_visible:canFinance, payables_cents:canFinance?payables.rows[0].amount:null, cash_cents:canFinance?cash.rows[0].amount:null, stock: stock.rows[0], due: canFinance?due.rows[0]:null },req.permissions));
  } catch (e) { next(e); }
});

app.get('/api/dashboard/buy-sell',allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const unit=await routeUnit(req,res);if(!unit)return;if(!req.can('dashboard.buy-sell'))return fail(res,403,'Seu acesso não permite consultar este índice financeiro.');
    const date=validDate(req.query.date)?req.query.date:localToday(),[year,month,day]=date.split('-').map(Number),monthStart=`${date.slice(0,7)}-01`,previousDate=new Date(Date.UTC(year,month-2,1)),previousMonth=`${previousDate.getUTCFullYear()}-${String(previousDate.getUTCMonth()+1).padStart(2,'0')}`,previousStart=`${previousMonth}-01`,previousLastDay=new Date(Date.UTC(year,month-1,0)).getUTCDate(),previousEnd=`${previousMonth}-${String(Math.min(day,previousLastDay)).padStart(2,'0')}`;
    const objects=['INSUMO','INSUMOS','DESCARTAVEL','DESCARTAVEIS','DESCARTÁVEL','DESCARTÁVEIS','LIMPEZA'];
    const [sales,purchases,breakages]=await Promise.all([
      pool.query(`SELECT COALESCE(sum(amount_cents) FILTER(WHERE sale_date=$2),0)::text day_cents,count(*) FILTER(WHERE sale_date=$2)::int day_count,COALESCE(sum(amount_cents) FILTER(WHERE sale_date=$5),0)::text previous_day_cents,count(*) FILTER(WHERE sale_date=$5)::int previous_day_count,COALESCE(sum(amount_cents) FILTER(WHERE sale_date BETWEEN $3 AND $2),0)::text current_cents,count(*) FILTER(WHERE sale_date BETWEEN $3 AND $2)::int current_count,COALESCE(sum(amount_cents) FILTER(WHERE sale_date BETWEEN $4 AND $5),0)::text previous_cents,count(*) FILTER(WHERE sale_date BETWEEN $4 AND $5)::int previous_count FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $4 AND $2`,[unit.id,date,monthStart,previousStart,previousEnd]),
      pool.query(`SELECT COALESCE(sum(purchase_cents) FILTER(WHERE issue_date=$2),0)::text day_cents,count(*) FILTER(WHERE issue_date=$2)::int day_count,COALESCE(sum(purchase_cents) FILTER(WHERE issue_date=$5),0)::text previous_day_cents,count(*) FILTER(WHERE issue_date=$5)::int previous_day_count,COALESCE(sum(purchase_cents) FILTER(WHERE issue_date BETWEEN $3 AND $2),0)::text current_cents,count(*) FILTER(WHERE issue_date BETWEEN $3 AND $2)::int current_count,COALESCE(sum(purchase_cents) FILTER(WHERE issue_date BETWEEN $4 AND $5),0)::text previous_cents,count(*) FILTER(WHERE issue_date BETWEEN $4 AND $5)::int previous_count FROM expenses CROSS JOIN LATERAL (SELECT CASE WHEN UPPER(BTRIM(COALESCE(business_object,'')))=ANY($6::text[]) THEN total_cents-COALESCE(secondary_business_object_cents,0) ELSE 0 END + CASE WHEN secondary_business_object=ANY($6::text[]) THEN secondary_business_object_cents ELSE 0 END purchase_cents) allocation WHERE unit_id=$1 AND status IN ('open','paid') AND (UPPER(BTRIM(COALESCE(business_object,'')))=ANY($6::text[]) OR secondary_business_object=ANY($6::text[])) AND issue_date BETWEEN $4 AND $2`,[unit.id,date,monthStart,previousStart,previousEnd,objects]),
      pool.query(`SELECT count(*)::int count,count(*) FILTER(WHERE unit_cost_cents IS NULL)::int pending_costs,COALESCE(sum(round(quantity_kg*unit_cost_cents)),0)::text amount_cents FROM breakage_entries WHERE unit_id=$1 AND breakage_date BETWEEN $2 AND $3`,[unit.id,monthStart,date])
    ]);
    const shape=row=>({day_cents:row.day_cents,day_count:row.day_count,previous_day_cents:row.previous_day_cents,previous_day_count:row.previous_day_count,current_cents:row.current_cents,current_count:row.current_count,previous_cents:row.previous_cents,previous_count:row.previous_count});
    res.json({date,month_from:monthStart,previous_from:previousStart,previous_to:previousEnd,breakages:breakages.rows[0],sales:shape(sales.rows[0]),purchases:shape(purchases.rows[0])});
  }catch(e){next(e);}
});

app.get(['/api/operations/tasks','/api/dashboard/tasks'],allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const date=validDate(req.query.date)?req.query.date:localToday();
    const defaults=[['opening_cash','Conferir abertura do caixa','abertura','normal'],['opening_stock','Tratar alertas de estoque','abertura','high'],['closing_sales','Lançar faturamento do dia','fechamento','high'],['closing_cash','Conferir e fechar o caixa','fechamento','normal']];
    for(const [key,title,stage,priority] of defaults)await pool.query(`INSERT INTO operational_tasks(id,unit_id,task_date,task_key,title,stage,priority,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(unit_id,task_date,task_key) DO NOTHING`,[id(),u.id,date,key,title,stage,priority,req.session.user.id]);
    const result=await pool.query('SELECT t.*,u.name completed_by_name FROM operational_tasks t LEFT JOIN users u ON u.id=t.completed_by WHERE t.unit_id=$1 AND t.task_date=$2 ORDER BY CASE t.stage WHEN \'abertura\' THEN 1 WHEN \'avulsa\' THEN 2 ELSE 3 END,CASE t.priority WHEN \'high\' THEN 1 WHEN \'normal\' THEN 2 ELSE 3 END,t.created_at',[u.id,date]);
    res.json(result.rows);
  }catch(e){next(e);}
});
app.post('/api/operations/tasks',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const d=req.body,title=text(d.title,180),stage=['abertura','fechamento','avulsa'].includes(d.stage)?d.stage:'avulsa',priority=['low','normal','high'].includes(d.priority)?d.priority:'normal',date=validDate(d.task_date)?d.task_date:localToday();
    if(!title)return fail(res,400,'Informe o nome da tarefa.');const row={id:id(),unit_id:u.id,task_date:date,task_key:`custom:${id()}`,title,stage,priority,status:'pending',assigned_to:text(d.assigned_to,160)||null,created_by:req.session.user.id};
    await inTx(async c=>{await c.query('INSERT INTO operational_tasks(id,unit_id,task_date,task_key,title,stage,priority,status,assigned_to,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',Object.values(row));await audit(c,req,u.id,'create','operational_task',row.id,null,row);});res.status(201).json(row);
  }catch(e){next(e);}
});
app.post('/api/operations/tasks/:id',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const result=await inTx(async c=>{const old=await c.query('SELECT * FROM operational_tasks WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);if(!old.rowCount)return null;const status=req.body.status===undefined?old.rows[0].status:req.body.status==='done'?'done':'pending',assigned=req.body.assigned_to===undefined?old.rows[0].assigned_to:text(req.body.assigned_to,160)||null,completedBy=status==='done'?(req.body.status==='done'?req.session.user.id:old.rows[0].completed_by):null,completedAt=status==='done'?(req.body.status==='done'?new Date():old.rows[0].completed_at):null;const row=await c.query('UPDATE operational_tasks SET status=$1,assigned_to=$2,completed_by=$3,completed_at=$4,updated_at=now() WHERE id=$5 RETURNING *',[status,assigned,completedBy,completedAt,req.params.id]);const action=req.body.status===undefined?'assign':status==='done'?'complete':'reopen';await audit(c,req,u.id,action,'operational_task',req.params.id,old.rows[0],row.rows[0]);return row.rows[0];});if(!result)return fail(res,404,'Tarefa não encontrada.');res.json(result);
  }catch(e){next(e);}
});

async function dailyManagementSnapshot(queryable,unitId,businessDate){
  const [sales,receipts,openCash,closedCash,unclassified,cashDay]=await Promise.all([
    queryable.query("SELECT count(*)::int entries,COALESCE(sum(amount_cents),0)::text amount_cents,count(DISTINCT channel)::int channels FROM sales WHERE unit_id=$1 AND sale_date=$2 AND status='confirmed'",[unitId,businessDate]),
    queryable.query("SELECT count(*)::int entries,COALESCE(sum(amount_cents),0)::text amount_cents FROM sale_receipts WHERE unit_id=$1 AND settlement_on<=$2 AND status='pending'",[unitId,businessDate]),
    queryable.query("SELECT id,shift_name,opened_at FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL AND (opened_at AT TIME ZONE 'America/Sao_Paulo')::date=$2 ORDER BY opened_at DESC LIMIT 1",[unitId,businessDate]),
    queryable.query("SELECT count(*)::int entries,COALESCE(sum(ABS(difference_cents)),0)::text absolute_difference_cents FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NOT NULL AND (opened_at AT TIME ZONE 'America/Sao_Paulo')::date=$2",[unitId,businessDate]),
    queryable.query("SELECT count(*)::int entries FROM expenses e LEFT JOIN categories c ON c.id=e.category_id WHERE e.unit_id=$1 AND e.status IN ('open','paid') AND c.dre_group IS NULL",[unitId]),
    queryable.query('SELECT * FROM cash_day_totals WHERE unit_id=$1 AND business_date=$2',[unitId,businessDate])
  ]);
  return {business_date:businessDate,sales:sales.rows[0],pending_receipts:receipts.rows[0],open_cash:openCash.rows[0]||null,cash_closures:closedCash.rows[0],cash_day:cashDay.rows[0]||null,unclassified_expenses:unclassified.rows[0].entries};
}

async function syncManagementPending(queryable,req,unitId,businessDate,snapshot){
  const [overdue,bankDifferences]=await Promise.all([
    queryable.query("SELECT count(*)::int entries,COALESCE(sum(e.total_cents-COALESCE(p.paid,0)),0)::text amount_cents FROM expenses e LEFT JOIN (SELECT expense_id,sum(paid_cents) paid FROM expense_installments GROUP BY expense_id) p ON p.expense_id=e.id WHERE e.unit_id=$1 AND e.status='open' AND e.due_date<CURRENT_DATE AND e.total_cents>COALESCE(p.paid,0)",[unitId]),
    queryable.query("SELECT count(*)::int entries FROM (SELECT DISTINCT ON (account_id) difference_cents FROM bank_reconciliations WHERE unit_id=$1 ORDER BY account_id,created_at DESC) latest WHERE difference_cents<>0",[unitId])
  ]);
  const candidates=[];
  if(!Number(snapshot.sales.entries))candidates.push({key:`missing-sales:${businessDate}`,type:'missing_sales',severity:'high',title:`Faturamento de ${businessDate.split('-').reverse().join('/')} não informado`,detail:'A ausência de lançamento é tratada como dado ausente, não como faturamento igual a zero.',page:'sales',referenceType:'business_date',referenceId:businessDate,due:businessDate});
  if(snapshot.open_cash)candidates.push({key:`open-cash:${snapshot.open_cash.id}`,type:'open_cash',severity:'high',title:'Caixa aberto aguardando conferência',detail:`O turno ${snapshot.open_cash.shift_name} ainda não foi fechado.`,page:'cash',referenceType:'cash_session',referenceId:snapshot.open_cash.id,due:businessDate});
  if(Number(overdue.rows[0].entries))candidates.push({key:'overdue-expenses',type:'overdue_expenses',severity:'critical',title:`${overdue.rows[0].entries} conta(s) vencida(s)`,detail:'Há saldo vencido registrado. Confira credores, pagamentos e prazos na origem.',page:'expenses',referenceType:'expense_queue',referenceId:null,due:businessDate});
  if(Number(snapshot.unclassified_expenses))candidates.push({key:'unclassified-expenses',type:'unclassified_expenses',severity:'high',title:`${snapshot.unclassified_expenses} despesa(s) sem grupo da DRE`,detail:'A DRE permanece parcial enquanto houver lançamentos sem classificação gerencial.',page:'expenses',referenceType:'dre_quality',referenceId:null,due:null});
  if(Number(bankDifferences.rows[0].entries))candidates.push({key:'bank-differences',type:'bank_differences',severity:'high',title:`${bankDifferences.rows[0].entries} conta(s) com diferença na última conferência`,detail:'Revise o extrato e os lançamentos; a conferência não altera saldos automaticamente.',page:'reconciliation',referenceType:'bank_reconciliation',referenceId:null,due:null});
  const activeKeys=[];
  for(const item of candidates){
    activeKeys.push(item.key);
    const previous=await queryable.query('SELECT id,status FROM management_pending_items WHERE unit_id=$1 AND dedupe_key=$2',[unitId,item.key]);
    const row=await queryable.query(`INSERT INTO management_pending_items(id,unit_id,dedupe_key,item_type,severity,title,detail,origin_page,reference_type,reference_id,due_on,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'open')
      ON CONFLICT(unit_id,dedupe_key) DO UPDATE SET item_type=EXCLUDED.item_type,severity=EXCLUDED.severity,title=EXCLUDED.title,detail=EXCLUDED.detail,origin_page=EXCLUDED.origin_page,reference_type=EXCLUDED.reference_type,reference_id=EXCLUDED.reference_id,due_on=EXCLUDED.due_on,status=CASE WHEN management_pending_items.status IN ('resolved','verified') THEN 'open' ELSE management_pending_items.status END,resolved_by=NULL,resolved_at=NULL,verified_by=NULL,verified_at=NULL,updated_at=now()
      RETURNING id,status`,[id(),unitId,item.key,item.type,item.severity,item.title,item.detail,item.page,item.referenceType,item.referenceId,item.due]);
    const was=previous.rows[0];
    if(!was||['resolved','verified'].includes(was.status))await queryable.query('INSERT INTO management_pending_events(id,pending_id,event_type,from_status,to_status,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[id(),row.rows[0].id,was?'reopened':'opened',was?.status||null,'open',was?'A condição de origem continua ativa.':'Pendência detectada pelo sistema.',req.session.user.id]);
  }
  const aggregateTypes=['overdue_expenses','unclassified_expenses','bank_differences'];
  const currentMissingSalesKey=`missing-sales:${businessDate}`;
  const cleared=await queryable.query(`WITH previous AS (SELECT id,status old_status FROM management_pending_items WHERE unit_id=$1 AND NOT (dedupe_key=ANY($3::text[])) AND status IN ('open','in_progress','resolved') AND (item_type=ANY($2::text[]) OR item_type='open_cash' OR (item_type='missing_sales' AND dedupe_key=$4)) FOR UPDATE)
    UPDATE management_pending_items p SET status='verified',resolution_note='Condição de origem deixou de ocorrer.',verified_by=$5,verified_at=now(),updated_at=now() FROM previous WHERE p.id=previous.id RETURNING p.id,previous.old_status`,[unitId,aggregateTypes,activeKeys,currentMissingSalesKey,req.session.user.id]);
  for(const item of cleared.rows)await queryable.query("INSERT INTO management_pending_events(id,pending_id,event_type,from_status,to_status,note,created_by) VALUES($1,$2,'status_changed',$3,'verified',$4,$5)",[id(),item.id,item.old_status,'Verificada automaticamente porque a condição de origem deixou de ocorrer.',req.session.user.id]);
}

app.get('/api/management/command',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const businessDate=validDate(req.query.date)?req.query.date:localToday();
    const snapshot=await dailyManagementSnapshot(pool,u.id,businessDate);await inTx(c=>syncManagementPending(c,req,u.id,businessDate,snapshot));
    const [closure,pending]=await Promise.all([
      pool.query('SELECT d.*,u.name closed_by_name FROM daily_management_closures d LEFT JOIN users u ON u.id=d.closed_by WHERE d.unit_id=$1 AND d.business_date=$2',[u.id,businessDate]),
      pool.query("SELECT count(*)::int total,count(*) FILTER(WHERE severity='critical')::int critical,count(*) FILTER(WHERE status='in_progress')::int in_progress FROM management_pending_items WHERE unit_id=$1 AND status IN ('open','in_progress')",[u.id])
    ]);
    const saved=closure.rows[0]||null;const derived=saved&&saved.status!=='open'?saved.status:!Number(snapshot.sales.entries)?'open':'awaiting_review';
    res.json({snapshot,closure:saved,day_status:derived,data_quality:{sales:Number(snapshot.sales.entries)?'confirmed':'missing',dre:Number(snapshot.unclassified_expenses)?'partial':'classified',receipts:Number(snapshot.pending_receipts.entries)?'pending':'settled_or_not_applicable'},pending:pending.rows[0],updated_at:new Date().toISOString()});
  }catch(e){next(e);}
});

app.get('/api/management/pending',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const businessDate=validDate(req.query.date)?req.query.date:localToday(),snapshot=await dailyManagementSnapshot(pool,u.id,businessDate);await inTx(c=>syncManagementPending(c,req,u.id,businessDate,snapshot));
    const status=text(req.query.status,30),values=[u.id],where=['p.unit_id=$1'];if(['open','in_progress','resolved','verified'].includes(status)){values.push(status);where.push(`p.status=$${values.length}`);}else where.push("p.status IN ('open','in_progress')");
    const rows=await pool.query(`SELECT p.*,(SELECT COALESCE(json_agg(json_build_object('event_type',e.event_type,'from_status',e.from_status,'to_status',e.to_status,'note',e.note,'created_at',e.created_at,'created_by_name',u.name) ORDER BY e.created_at,e.id),'[]'::json) FROM management_pending_events e LEFT JOIN users u ON u.id=e.created_by WHERE e.pending_id=p.id) events FROM management_pending_items p WHERE ${where.join(' AND ')} ORDER BY CASE p.severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 ELSE 3 END,p.due_on NULLS LAST,p.opened_at`,values);res.json(rows.rows);
  }catch(e){next(e);}
});

app.post('/api/management/pending/:id',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const d=req.body,status=d.status===undefined?null:text(d.status,30),allowed=['open','in_progress','resolved','verified'];if(status&&!allowed.includes(status))return fail(res,400,'Status de pendência inválido.');const note=text(d.note,1000),assigned=d.assigned_to===undefined?undefined:text(d.assigned_to,160)||null;if(status==='resolved'&&!note)return fail(res,400,'Informe como a pendência foi resolvida.');
    const result=await inTx(async c=>{const old=(await c.query('SELECT * FROM management_pending_items WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id])).rows[0];if(!old)return null;const nextStatus=status||old.status,nextAssigned=assigned===undefined?old.assigned_to:assigned;const row=(await c.query(`UPDATE management_pending_items SET status=$1,assigned_to=$2,resolution_note=CASE WHEN $1='resolved' THEN $3 ELSE resolution_note END,resolved_by=CASE WHEN $1='resolved' THEN $4 ELSE resolved_by END,resolved_at=CASE WHEN $1='resolved' THEN now() ELSE resolved_at END,verified_by=CASE WHEN $1='verified' THEN $4 ELSE verified_by END,verified_at=CASE WHEN $1='verified' THEN now() ELSE verified_at END,updated_at=now() WHERE id=$5 RETURNING *`,[nextStatus,nextAssigned,note||null,req.session.user.id,old.id])).rows[0];const eventType=note&&!status&&assigned===undefined?'commented':assigned!==undefined&&assigned!==old.assigned_to&&!status?'assigned':'status_changed';await c.query('INSERT INTO management_pending_events(id,pending_id,event_type,from_status,to_status,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[id(),old.id,eventType,old.status,row.status,note||null,req.session.user.id]);await audit(c,req,u.id,eventType,'management_pending',old.id,old,row,note||null);return row;});if(!result)return fail(res,404,'Pendência não encontrada.');res.json(result);
  }catch(e){next(e);}
});

app.post('/api/management/days/:date/close',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const businessDate=validDate(req.params.date)?req.params.date:null,status=['closed','closed_with_reservation'].includes(req.body.status)?req.body.status:null,reason=text(req.body.reason,1000);if(!businessDate||businessDate>localToday()||!status)return fail(res,400,'Revise a data e o estado do fechamento.');if(status==='closed_with_reservation'&&reason.length<8)return fail(res,400,'Explique a ressalva com pelo menos 8 caracteres.');
    const result=await inTx(async c=>{const snapshot=await dailyManagementSnapshot(c,u.id,businessDate);if(status==='closed'&&(!Number(snapshot.sales.entries)||snapshot.open_cash))return {error:'Para fechar sem ressalva, registre o faturamento e feche o caixa aberto.'};const old=(await c.query('SELECT * FROM daily_management_closures WHERE unit_id=$1 AND business_date=$2 FOR UPDATE',[u.id,businessDate])).rows[0]||null;const row=(await c.query(`INSERT INTO daily_management_closures(id,unit_id,business_date,status,reason,snapshot,closed_by,closed_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,now()) ON CONFLICT(unit_id,business_date) DO UPDATE SET status=EXCLUDED.status,reason=EXCLUDED.reason,snapshot=EXCLUDED.snapshot,closed_by=EXCLUDED.closed_by,closed_at=now(),updated_at=now() RETURNING *`,[id(),u.id,businessDate,status,reason||null,JSON.stringify(snapshot),req.session.user.id])).rows[0];await audit(c,req,u.id,'close','daily_management_closure',row.id,old,row,reason||null);return row;});if(result.error)return fail(res,409,result.error);res.json(result);
  }catch(e){next(e);}
});

app.post('/api/management/days/:date/reopen',allow('admin','owner'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const businessDate=validDate(req.params.date)?req.params.date:null,reason=text(req.body.reason,1000);if(!businessDate||reason.length<8)return fail(res,400,'Informe a data e uma justificativa com pelo menos 8 caracteres.');const result=await inTx(async c=>{const old=(await c.query("SELECT * FROM daily_management_closures WHERE unit_id=$1 AND business_date=$2 AND status IN ('closed','closed_with_reservation') FOR UPDATE",[u.id,businessDate])).rows[0];if(!old)return null;const row=(await c.query("UPDATE daily_management_closures SET status='open',reopened_by=$1,reopened_at=now(),reopen_reason=$2,updated_at=now() WHERE id=$3 RETURNING *",[req.session.user.id,reason,old.id])).rows[0];await audit(c,req,u.id,'reopen','daily_management_closure',row.id,old,row,reason);return row;});if(!result)return fail(res,404,'Fechamento diário não encontrado ou já aberto.');res.json(result);
  }catch(e){next(e);}
});

 app.get('/api/sales', async (req, res, next) => {
   try { const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:'2000-01-01',to=validDate(req.query.to)?req.query.to:'2999-12-31';const r=await pool.query(`SELECT s.*,(SELECT COALESCE(json_agg(json_build_object('id',a.id,'name',a.original_name)),'[]'::json) FROM attachments a WHERE a.entity_type='sale' AND a.entity_id=s.id) attachments,(SELECT COALESCE(json_agg(json_build_object('id',sr.id,'payment_method',sr.payment_method,'amount_cents',sr.amount_cents::text,'settlement_on',sr.settlement_on::text,'status',sr.status) ORDER BY sr.settlement_on,sr.created_at),'[]'::json) FROM sale_receipts sr WHERE sr.sale_id=s.id) receipts FROM sales s WHERE s.unit_id=$1 AND s.sale_date BETWEEN $2 AND $3 ORDER BY s.sale_date DESC,s.created_at DESC LIMIT 500`,[u.id,from,to]);res.json(r.rows); }
  catch(e){next(e);}
});
app.post('/api/sales', allow('admin','owner','finance','operations'), async (req,res,next)=>{
  try {
    const u=await routeUnit(req,res); if(!u)return; const d=req.body; const person=await launchResponsible(req,res,u); if(!person)return;
     const amount=parseMoney(d.amount); const target=d.target===''||d.target==null?null:parseMoney(d.target),receiptInput=Array.isArray(d.receipts)?d.receipts:[];
    if(!validDate(d.sale_date)||amount===null||amount<0) return fail(res,400,'Informe uma data válida e um faturamento igual ou maior que zero.');
    if(await periodIsClosed(u.id,d.sale_date))return fail(res,409,'Este período está fechado. Reabra o mês com justificativa antes de lançar faturamento.');
     const prepared=[];
     for(const receipt of receiptInput){const methodId=text(receipt.payment_method_id,80),value=parseMoney(receipt.amount),settlement=validDate(receipt.settlement_on)?receipt.settlement_on:d.sale_date;if(!methodId||value===null||value<=0||!validDate(settlement))return fail(res,400,'Revise forma de recebimento, valor e data de disponibilidade.');prepared.push({methodId,value,settlement});}
     if(prepared.length&&prepared.reduce((sum,item)=>sum+item.value,0)!==amount)return fail(res,400,'A soma dos recebimentos deve ser igual ao faturamento.');
     const row={id:id(),unit_id:u.id,sale_date:d.sale_date,channel:text(d.channel||'Salão',80),amount_cents:amount,target_cents:target,notes:text(d.notes,2000),status:'confirmed',created_by:req.session.user.id,launch_responsible_id:person.name?text(d.launch_responsible_id,80):null,responsible_name:person.name||null,responsible_role:person.job_role||null};
     await inTx(async c=>{await c.query(`INSERT INTO sales(id,unit_id,sale_date,channel,amount_cents,target_cents,notes,status,created_by,launch_responsible_id,responsible_name,responsible_role) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,Object.values(row));for(const item of prepared){const method=(await c.query('SELECT id,name,bank_account_id FROM payment_methods WHERE id=$1 AND unit_id=$2 AND active',[item.methodId,u.id])).rows[0];if(!method)throw Object.assign(new Error('Forma de recebimento inválida ou inativa.'),{status:400});const status=item.settlement>localToday()?'pending':'received',receipt={id:id(),unit_id:u.id,sale_id:row.id,payment_method_id:method.id,payment_method:method.name,amount_cents:item.value,settlement_on:item.settlement,status,created_by:req.session.user.id,received_at:status==='received'?new Date():null};await c.query('INSERT INTO sale_receipts(id,unit_id,sale_id,payment_method_id,payment_method,amount_cents,settlement_on,status,created_by,received_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[receipt.id,receipt.unit_id,receipt.sale_id,receipt.payment_method_id,receipt.payment_method,receipt.amount_cents,receipt.settlement_on,receipt.status,receipt.created_by,receipt.received_at]);if(status==='received'&&method.bank_account_id){const account=(await c.query('SELECT id,name,active,opening_date::text opening_date FROM bank_accounts WHERE id=$1 AND unit_id=$2 FOR UPDATE',[method.bank_account_id,u.id])).rows[0];if(!account||!account.active||item.settlement<account.opening_date)throw Object.assign(new Error('A conta bancária da forma de recebimento não está disponível nesta data.'),{status:409});const movementId=id();await c.query("INSERT INTO bank_movements(id,unit_id,account_id,occurred_on,direction,kind,amount_cents,category,description,sale_receipt_id,created_by) VALUES($1,$2,$3,$4,'in','receipt',$5,'Recebimento de venda',$6,$7,$8)",[movementId,u.id,account.id,item.settlement,item.value,`Venda ${row.channel} · ${row.sale_date}`,receipt.id,req.session.user.id]);await c.query('UPDATE sale_receipts SET bank_movement_id=$1 WHERE id=$2',[movementId,receipt.id]);}else if(status==='received'){if(item.settlement!==localToday())throw Object.assign(new Error('Recebimentos em dinheiro só podem ser lançados no caixa do dia. Use uma data futura para programar o recebimento.'),{status:409});const open=(await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id])).rows[0];if(!open)throw Object.assign(new Error('Abra o caixa antes de confirmar um recebimento em dinheiro.'),{status:409});const movementId=id();await c.query("INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,gross_amount_cents,category,description,payment_method,responsible,sale_receipt_id,created_by) VALUES($1,$2,$3,'inflow',$4,$5,$5,'Recebimento de venda',$6,$7,$8,$9,$10)",[movementId,u.id,open.id,`${item.settlement}T12:00:00-03:00`,item.value,`Venda ${row.channel} · ${row.sale_date}`,method.name,person.name||req.session.user.name,receipt.id,req.session.user.id]);await c.query('UPDATE sale_receipts SET cash_movement_id=$1 WHERE id=$2',[movementId,receipt.id]);}}
       await audit(c,req,u.id,'create','sale',row.id,null,{...row,receipts:prepared});});
     res.status(201).json(row);
   }catch(e){if(e.status)return fail(res,e.status,e.message);next(e);}
});
 app.post('/api/sale-receipts/:id/settle',allow('admin','owner','finance','operations'),async(req,res,next)=>{
   try{const u=await routeUnit(req,res);if(!u)return;const receivedOn=validDate(req.body.received_on)?req.body.received_on:localToday();if(receivedOn>localToday())return fail(res,400,'A data do recebimento não pode estar no futuro.');const result=await inTx(async c=>{const receipt=(await c.query('SELECT sr.*,pm.bank_account_id FROM sale_receipts sr JOIN payment_methods pm ON pm.id=sr.payment_method_id WHERE sr.id=$1 AND sr.unit_id=$2 FOR UPDATE',[req.params.id,u.id])).rows[0];if(!receipt)return null;if(receipt.status!=='pending')return {error:'Este recebimento já foi registrado.'};if(receivedOn<receipt.settlement_on)return {error:'A data informada é anterior à disponibilidade prevista.'};if(receipt.bank_account_id){const account=(await c.query('SELECT id,name,active,opening_date::text opening_date FROM bank_accounts WHERE id=$1 AND unit_id=$2 FOR UPDATE',[receipt.bank_account_id,u.id])).rows[0];if(!account||!account.active||receivedOn<account.opening_date)return {error:'A conta bancária não está disponível nesta data.'};const movementId=id();await c.query("INSERT INTO bank_movements(id,unit_id,account_id,occurred_on,direction,kind,amount_cents,category,description,sale_receipt_id,created_by) VALUES($1,$2,$3,$4,'in','receipt',$5,'Recebimento de venda',$6,$7,$8)",[movementId,u.id,account.id,receivedOn,receipt.amount_cents,`Venda vinculada · ${receipt.payment_method}`,receipt.id,req.session.user.id]);await c.query("UPDATE sale_receipts SET status='received',received_at=now(),bank_movement_id=$1 WHERE id=$2",[movementId,receipt.id]);return {id:receipt.id,status:'received',source:'bank'};}if(receivedOn!==localToday())return {error:'Recebimentos em dinheiro devem ser lançados no caixa do dia.'};const open=(await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id])).rows[0];if(!open)return {error:'Abra o caixa antes de registrar o recebimento em dinheiro.'};const movementId=id();await c.query("INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,gross_amount_cents,category,description,payment_method,responsible,sale_receipt_id,created_by) VALUES($1,$2,$3,'inflow',$4,$5,$5,'Recebimento de venda',$6,$7,$8,$9,$10)",[movementId,u.id,open.id,`${receivedOn}T12:00:00-03:00`,receipt.amount_cents,`Venda vinculada · ${receipt.payment_method}`,receipt.payment_method,req.session.user.name,receipt.id,req.session.user.id]);await c.query("UPDATE sale_receipts SET status='received',received_at=now(),cash_movement_id=$1 WHERE id=$2",[movementId,receipt.id]);return {id:receipt.id,status:'received',source:'cash'};});if(!result)return fail(res,404,'Recebimento não encontrado.');if(result.error)return fail(res,409,result.error);await audit(pool,req,u.id,'settle','sale_receipt',result.id,null,result);res.json(result);}catch(e){next(e);}
 });

app.get('/api/sales/comparison', async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const today=localToday(),month=today.slice(0,7);
    const from=validDate(req.query.from)?req.query.from:month+'-01';
    const to=validDate(req.query.to)?req.query.to:today;
    if(from>to)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');
    const days=Math.floor((Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/86400000)+1;
    const previousTo=new Date(Date.parse(from+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    const previousFrom=new Date(Date.parse(previousTo+'T00:00:00Z')-(days-1)*86400000).toISOString().slice(0,10);
    const result=await pool.query("SELECT channel,COALESCE(sum(amount_cents) FILTER(WHERE sale_date BETWEEN $2 AND $3 AND status=$6),0)::text current_cents,COALESCE(sum(amount_cents) FILTER(WHERE sale_date BETWEEN $4 AND $5 AND status=$6),0)::text previous_cents FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $4 AND $3 GROUP BY channel ORDER BY channel",[u.id,from,to,previousFrom,previousTo,'confirmed']);
    const totals=result.rows.reduce((a,r)=>({current:(BigInt(a.current)+BigInt(r.current_cents)).toString(),previous:(BigInt(a.previous)+BigInt(r.previous_cents)).toString()}),{current:'0',previous:'0'});
    res.json({period:{from,to},previous_period:{from:previousFrom,to:previousTo},totals,channels:result.rows});
  }catch(e){next(e);}
});
app.get('/api/categories', async (req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT * FROM categories WHERE unit_id=$1 AND active ORDER BY kind,name',[u.id]);res.json(r.rows);}catch(e){next(e);}
});
app.post('/api/categories', allow('admin','owner','finance','operations'), async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const d=req.body;const kind=['income','expense','stock'].includes(d.kind)?d.kind:null;const groups=['deduction','cmv','personnel','operating','administrative','occupancy','financial','other'];if(!kind||!text(d.name,100))return fail(res,400,'Informe nome e tipo de categoria válidos.');const row={id:id(),unit_id:u.id,name:text(d.name,100),kind,dre_group:groups.includes(d.dre_group)?d.dre_group:null};await pool.query('INSERT INTO categories(id,unit_id,name,kind,dre_group) VALUES($1,$2,$3,$4,$5)',Object.values(row));await audit(pool,req,u.id,'create','category',row.id,null,row);res.status(201).json(row);}catch(e){next(e);}
});

app.get('/api/catalog/options',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT id,kind,value,label FROM product_catalog_options WHERE unit_id=$1 ORDER BY kind,label',[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/catalog/options',allow('admin','owner','finance','operations'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,kind=['item_type','expiry_alert'].includes(d.kind)?d.kind:null;let value='',label='';if(kind==='item_type'){label=text(d.label,60);value=label.toLocaleLowerCase('pt-BR');if(!label)return fail(res,400,'Informe o nome do tipo de item.');}else if(kind==='expiry_alert'){const days=Number(d.value);if(!Number.isInteger(days)||days<0||days>3650)return fail(res,400,'Informe um prazo entre 0 e 3650 dias.');value=String(days);label=days===0?'Não alertar':`${days} ${days===1?'dia':'dias'}`;}else return fail(res,400,'Tipo de opção inválido.');const found=await pool.query('SELECT id,kind,value,label FROM product_catalog_options WHERE unit_id=$1 AND kind=$2 AND lower(value)=lower($3)',[u.id,kind,value]);if(found.rowCount)return res.json(found.rows[0]);const row={id:id(),unit_id:u.id,kind,value,label,created_by:req.session.user.id};await pool.query('INSERT INTO product_catalog_options(id,unit_id,kind,value,label,created_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(unit_id,kind,value) DO NOTHING',Object.values(row));const saved=await pool.query('SELECT id,kind,value,label FROM product_catalog_options WHERE unit_id=$1 AND kind=$2 AND value=$3',[u.id,kind,value]);await audit(pool,req,u.id,'create','product_catalog_option',saved.rows[0].id,null,saved.rows[0]);res.status(201).json(saved.rows[0]);}catch(e){next(e);}});

app.get('/api/suppliers',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT id,name,cnpj,legal_name,trade_name,email,phone,postal_code,street,number,complement,district,city,state,business_status,main_activity,activity_code,legal_nature,company_size,share_capital,registered_on,notes,reference_contact_name,reference_contact_role,reference_contact_phone,reference_contact_email,created_at,updated_at FROM suppliers WHERE unit_id=$1 AND active ORDER BY name',[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.get('/api/suppliers/cnpj/:cnpj',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const cnpj=text(req.params.cnpj,14).replace(/[^a-z0-9]/gi,'').toUpperCase();if(!/^[A-Z0-9]{12}[0-9]{2}$/.test(cnpj))return fail(res,400,'Informe um CNPJ com 14 caracteres.');const response=await fetch(`https://brasilapi.com.br/api/cnpj/v1/${encodeURIComponent(cnpj)}`,{signal:AbortSignal.timeout(7000),headers:{Accept:'application/json','User-Agent':'Mozilla/5.0 (compatible; VillaCruzGestao/1.0)'}});if(response.status===404)return fail(res,404,'CNPJ não encontrado na consulta pública.');if(!response.ok)return fail(res,503,'A consulta pública de CNPJ está indisponível no momento. Você pode preencher o fornecedor manualmente.');const d=await response.json();res.json({cnpj:d.cnpj||cnpj,name:d.nome_fantasia||d.razao_social||'',legal_name:d.razao_social||'',trade_name:d.nome_fantasia||'',email:d.email||'',phone:d.ddd_telefone_1||d.ddd_telefone_2||'',postal_code:d.cep||'',street:d.logradouro||'',number:d.numero||'',complement:d.complemento||'',district:d.bairro||'',city:d.municipio||'',state:d.uf||'',business_status:d.descricao_situacao_cadastral||'',main_activity:d.cnae_fiscal_descricao||'',activity_code:d.cnae_fiscal!=null?String(d.cnae_fiscal):'',legal_nature:d.natureza_juridica||'',company_size:d.porte||d.descricao_porte||'',share_capital:d.capital_social!=null?String(d.capital_social):'',registered_on:d.data_inicio_atividade||''});}catch(e){if(e.name==='TimeoutError'||e.name==='AbortError'||e instanceof TypeError)return fail(res,503,'A consulta de CNPJ está indisponível no momento. Você pode preencher o fornecedor manualmente.');next(e);}});
app.post('/api/suppliers',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const d=req.body,name=text(d.name,160),cnpj=String(d.cnpj??'').replace(/[^a-z0-9]/gi,'').toUpperCase()||null;
    const referenceContactEmail=text(d.reference_contact_email,254).toLowerCase()||null;
    if(!name)return fail(res,400,'Informe o nome do fornecedor.');
    if(cnpj&&!/^[A-Z0-9]{12}[0-9]{2}$/.test(cnpj))return fail(res,400,'O CNPJ deve ter 14 caracteres.');
    if(referenceContactEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(referenceContactEmail))return fail(res,400,'Informe um e-mail válido para o contato de referência.');
    if(cnpj){const duplicate=await pool.query('SELECT id FROM suppliers WHERE unit_id=$1 AND cnpj=$2',[u.id,cnpj]);if(duplicate.rowCount)return fail(res,409,'Já existe um fornecedor cadastrado com este CNPJ.');}
    const row={id:id(),unit_id:u.id,name,cnpj,legal_name:text(d.legal_name,180)||null,trade_name:text(d.trade_name,180)||null,email:text(d.email,254)||null,phone:text(d.phone,40)||null,postal_code:text(d.postal_code,12)||null,street:text(d.street,180)||null,number:text(d.number,40)||null,complement:text(d.complement,100)||null,district:text(d.district,100)||null,city:text(d.city,100)||null,state:text(d.state,2).toUpperCase()||null,business_status:text(d.business_status,100)||null,main_activity:text(d.main_activity,240)||null,activity_code:text(d.activity_code,40)||null,legal_nature:text(d.legal_nature,160)||null,company_size:text(d.company_size,80)||null,share_capital:text(d.share_capital,40)||null,registered_on:text(d.registered_on,20)||null,notes:text(d.notes,2000)||null,reference_contact_name:text(d.reference_contact_name,160)||null,reference_contact_role:text(d.reference_contact_role,120)||null,reference_contact_phone:text(d.reference_contact_phone,40)||null,reference_contact_email:referenceContactEmail,created_by:req.session.user.id};
    await inTx(async c=>{
      await c.query(`INSERT INTO suppliers(id,unit_id,name,cnpj,legal_name,trade_name,email,phone,postal_code,street,number,complement,district,city,state,business_status,main_activity,activity_code,legal_nature,company_size,share_capital,registered_on,notes,reference_contact_name,reference_contact_role,reference_contact_phone,reference_contact_email,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,Object.values(row));
      await audit(c,req,u.id,'create','supplier',row.id,null,row);
    });
    res.status(201).json(row);
  }catch(e){if(e.code==='23505')return fail(res,409,'Já existe um fornecedor com este CNPJ nesta unidade.');next(e);}
});
app.patch('/api/suppliers/:id',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const d=req.body,name=text(d.name,160),cnpj=String(d.cnpj??'').replace(/[^a-z0-9]/gi,'').toUpperCase()||null;
    const referenceContactEmail=text(d.reference_contact_email,254).toLowerCase()||null;
    if(!name)return fail(res,400,'Informe o nome do fornecedor.');
    if(cnpj&&!/^[A-Z0-9]{12}[0-9]{2}$/.test(cnpj))return fail(res,400,'O CNPJ deve ter 14 caracteres.');
    if(referenceContactEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(referenceContactEmail))return fail(res,400,'Informe um e-mail válido para o contato de referência.');
    const before=(await pool.query('SELECT * FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[req.params.id,u.id])).rows[0];
    if(!before)return fail(res,404,'Fornecedor não encontrado.');
    if(cnpj){const duplicate=await pool.query('SELECT id FROM suppliers WHERE unit_id=$1 AND cnpj=$2 AND id<>$3',[u.id,cnpj,req.params.id]);if(duplicate.rowCount)return fail(res,409,'Já existe um fornecedor cadastrado com este CNPJ.');}
    const values=[name,cnpj,text(d.legal_name,180)||null,text(d.trade_name,180)||null,text(d.email,254)||null,text(d.phone,40)||null,text(d.postal_code,12)||null,text(d.street,180)||null,text(d.number,40)||null,text(d.complement,100)||null,text(d.district,100)||null,text(d.city,100)||null,text(d.state,2).toUpperCase()||null,text(d.business_status,100)||null,text(d.main_activity,240)||null,text(d.activity_code,40)||null,text(d.legal_nature,160)||null,text(d.company_size,80)||null,text(d.share_capital,40)||null,text(d.registered_on,20)||null,text(d.notes,2000)||null,text(d.reference_contact_name,160)||null,text(d.reference_contact_role,120)||null,text(d.reference_contact_phone,40)||null,referenceContactEmail,req.params.id,u.id];
    const saved=await inTx(async c=>{const r=await c.query(`UPDATE suppliers SET name=$1,cnpj=$2,legal_name=$3,trade_name=$4,email=$5,phone=$6,postal_code=$7,street=$8,number=$9,complement=$10,district=$11,city=$12,state=$13,business_status=$14,main_activity=$15,activity_code=$16,legal_nature=$17,company_size=$18,share_capital=$19,registered_on=$20,notes=$21,reference_contact_name=$22,reference_contact_role=$23,reference_contact_phone=$24,reference_contact_email=$25,updated_at=now() WHERE id=$26 AND unit_id=$27 RETURNING *`,values);await audit(c,req,u.id,'update','supplier',req.params.id,before,r.rows[0]);return r.rows[0];});
    res.json(saved);
  }catch(e){if(e.code==='23505')return fail(res,409,'Já existe um fornecedor com este CNPJ nesta unidade.');next(e);}
});
app.delete('/api/suppliers/:id',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const before=(await pool.query('SELECT * FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[req.params.id,u.id])).rows[0];if(!before)return fail(res,404,'Fornecedor não encontrado.');const saved=await inTx(async c=>{const r=await c.query('UPDATE suppliers SET active=false,updated_at=now() WHERE id=$1 AND unit_id=$2 RETURNING id,name,active',[req.params.id,u.id]);await audit(c,req,u.id,'delete','supplier',req.params.id,before,{...before,active:false,reason:text(req.body?.reason,300)||null});return r.rows[0];});res.json(saved);
  }catch(e){next(e);}
});

async function productFields(d,unitId){productDetails(d);const minimum=d.minimum_quantity==null||d.minimum_quantity===''?0:Number(String(d.minimum_quantity).replace(',','.')),target=d.target_quantity==null||d.target_quantity===''?minimum:Number(String(d.target_quantity).replace(',','.')),leadDays=Number(d.supplier_lead_days||0),conversion=d.purchase_to_base_quantity==null||d.purchase_to_base_quantity===''?1:Number(String(d.purchase_to_base_quantity).replace(',','.'));if(!text(d.name,160)||!Number.isFinite(minimum)||minimum<0||!Number.isFinite(target)||target<minimum||!Number.isFinite(conversion)||conversion<=0||conversion>1000000||!Number.isInteger(leadDays)||leadDays<0||leadDays>365)return {error:'Informe nome, estoque mínimo, estoque desejado (igual ou maior que o mínimo) e prazo válido.'};const baseUnits=['kg','g','mg','l','ml','unidade','dúzia','par','metro','centímetro','m²','m³'];const purchaseUnits=['unidade','caixa','pacote','fardo','saco','garrafa','lata','pote','bandeja','dúzia','rolo','galão','frasco','peça','kit'];const baseUnit=text(d.base_unit||'unidade',30),purchaseUnit=text(d.purchase_unit||'unidade',30);if(!baseUnits.includes(baseUnit))return {error:'Selecione uma unidade-base válida.'};if(!purchaseUnits.includes(purchaseUnit))return {error:'Selecione uma unidade de compra válida.'};const itemType=text(d.item_type||'Ingrediente',60);const expiry=Number(d.expiry_alert_days??7);if(!Number.isInteger(expiry)||expiry<0||expiry>3650)return {error:'Selecione um alerta de vencimento válido.'};const [category,supplier,typeOption,alertOption]=await Promise.all([d.category_id?pool.query("SELECT id FROM categories WHERE id=$1 AND unit_id=$2 AND kind='stock' AND active",[text(d.category_id,80),unitId]):{rowCount:1},d.supplier_id?pool.query('SELECT id FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[text(d.supplier_id,80),unitId]):{rowCount:1},pool.query('SELECT id FROM product_catalog_options WHERE unit_id=$1 AND kind=$2 AND value=$3',[unitId,'item_type',itemType.toLocaleLowerCase('pt-BR')]),pool.query('SELECT id FROM product_catalog_options WHERE unit_id=$1 AND kind=$2 AND value=$3',[unitId,'expiry_alert',String(expiry)])]);if(!category.rowCount)return {error:'Categoria de estoque inválida para esta unidade.'};if(!supplier.rowCount)return {error:'Fornecedor inválido para esta unidade.'};const defaults=['Ingrediente','Bebida','Embalagem','Limpeza','Utensílio','Outro'];if(!defaults.includes(itemType)&&!typeOption.rowCount)return {error:'Tipo de item não cadastrado.'};if(![0,3,7,15,30].includes(expiry)&&!alertOption.rowCount)return {error:'Alerta de vencimento não cadastrado.'};return {row:{name:text(d.name,160),sku:text(d.sku,80)||null,category_id:text(d.category_id,80)||null,base_unit:baseUnit,purchase_unit:purchaseUnit,purchase_to_base_quantity:conversion,minimum_quantity:minimum,item_type:itemType,expiry_alert_days:expiry,supplier_id:text(d.supplier_id,80)||null,description:text(d.description,2000)||null,target_quantity:target,supplier_lead_days:leadDays}};}

app.get('/api/products', async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT p.*,c.name category_name,s.name supplier_name,COALESCE(sum(l.quantity_remaining),0)::numeric(14,3) stock_quantity,min(l.expires_on) FILTER(WHERE l.quantity_remaining>0) nearest_expiry FROM products p LEFT JOIN stock_lots l ON l.product_id=p.id AND l.unit_id=p.unit_id LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN suppliers s ON s.id=p.supplier_id WHERE p.unit_id=$1 AND p.active GROUP BY p.id,c.name,s.name ORDER BY p.name`,[u.id]);res.json(r.rows);}catch(e){next(e);}
});
app.get('/api/products/:id/lots',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT id,lot_code,supplier,received_on,expires_on,quantity_received,quantity_remaining,unit_cost_cents,purchase_quantity,purchase_unit,package_cost_cents,purchase_to_base_quantity,cost_normalized,source_document FROM stock_lots WHERE product_id=$1 AND unit_id=$2 ORDER BY expires_on ASC NULLS LAST,received_on DESC`,[req.params.id,u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/products', allow('admin','owner','finance','operations'), async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const parsed=await productFields(req.body,u.id);if(parsed.error)return fail(res,400,parsed.error);const row={id:id(),unit_id:u.id,...parsed.row,created_by:req.session.user.id};await inTx(async c=>{await c.query(`INSERT INTO products(id,unit_id,name,sku,category_id,base_unit,purchase_unit,purchase_to_base_quantity,minimum_quantity,item_type,expiry_alert_days,supplier_id,description,target_quantity,supplier_lead_days,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,Object.values(row));const details=productDetails(req.body);await saveDetails(c,'products',u.id,row.id,details);Object.assign(row,details);await audit(c,req,u.id,'create','product',row.id,null,row);});res.status(201).json(row);}catch(e){next(e);}
});
app.put('/api/products/:id',allow('admin','owner','finance','operations'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const old=await pool.query('SELECT * FROM products WHERE id=$1 AND unit_id=$2 AND active',[req.params.id,u.id]);if(!old.rowCount)return fail(res,404,'Produto não encontrado.');const parsed=await productFields(req.body,u.id);if(parsed.error)return fail(res,400,parsed.error);const row={...parsed.row,updated_at:new Date().toISOString()};await inTx(async c=>{await c.query('SELECT id FROM products WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);if(old.rows[0].base_unit!==row.base_unit&&(await c.query('SELECT 1 FROM stock_lots WHERE product_id=$1 AND unit_id=$2 LIMIT 1',[req.params.id,u.id])).rowCount)throw Object.assign(new Error('A unidade-base não pode mudar depois de receber estoque. Cadastre outro produto para preservar o histórico.'),{status:409});await c.query(`UPDATE products SET name=$1,sku=$2,category_id=$3,base_unit=$4,purchase_unit=$5,minimum_quantity=$6,item_type=$7,expiry_alert_days=$8,supplier_id=$9,description=$10,target_quantity=$11,supplier_lead_days=$12,purchase_to_base_quantity=$13,updated_at=now() WHERE id=$14 AND unit_id=$15`,[row.name,row.sku,row.category_id,row.base_unit,row.purchase_unit,row.minimum_quantity,row.item_type,row.expiry_alert_days,row.supplier_id,row.description,row.target_quantity,row.supplier_lead_days,row.purchase_to_base_quantity,req.params.id,u.id]);const details=productDetails(req.body);await saveDetails(c,'products',u.id,req.params.id,details);Object.assign(row,details);await audit(c,req,u.id,'update','product',req.params.id,old.rows[0],row);});res.json({...old.rows[0],...row});}catch(e){next(e);}});
app.post('/api/products/:id/lots', allow('admin','owner','finance','operations'), async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const d=req.body;const purchaseQty=parseQty(d.quantity);const packageCost=d.unit_cost===''||d.unit_cost==null?0:parseMoney(d.unit_cost);const conversion=parseQty(d.conversion);if(d.expires_on&&validDate(d.expires_on)&&validDate(d.received_on)&&d.expires_on<d.received_on)return fail(res,400,'A validade não pode ser anterior ao recebimento.');if(!purchaseQty||packageCost===null||packageCost<0||!conversion||!validDate(d.received_on)||d.expires_on&&!validDate(d.expires_on))return fail(res,400,'Revise quantidade, custo, conversão e datas do lote.');const product=await pool.query('SELECT id FROM products WHERE id=$1 AND unit_id=$2 AND active',[req.params.id,u.id]);if(!product.rowCount)return fail(res,404,'Produto não encontrado.');const qty=Number((purchaseQty*conversion).toFixed(3)),cost=Math.round(packageCost/conversion);if(!Number.isFinite(qty)||qty<=0)return fail(res,400,'A conversão da unidade de compra excede o limite de estoque.');const supplierId=text(d.supplier_id,80)||null;let supplierName=text(d.supplier,160)||null;if(supplierId){const supplier=await pool.query('SELECT id,name FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[supplierId,u.id]);if(!supplier.rowCount)return fail(res,400,'Fornecedor inválido para esta unidade.');supplierName=supplier.rows[0].name;}const lot={id:id(),unit_id:u.id,product_id:req.params.id,lot_code:text(d.lot_code,100)||null,supplier:supplierName,supplier_id:supplierId,received_on:d.received_on,expires_on:d.expires_on||null,quantity_received:qty,quantity_remaining:qty,unit_cost_cents:cost,purchase_quantity:purchaseQty,purchase_unit:text(d.unit,60)||'unidade',package_cost_cents:packageCost,purchase_to_base_quantity:conversion,cost_normalized:true,source_document:text(d.source_document,120)||null,created_by:req.session.user.id};await inTx(async c=>{await c.query('SELECT id FROM products WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);await c.query(`INSERT INTO stock_lots(id,unit_id,product_id,lot_code,supplier,supplier_id,received_on,expires_on,quantity_received,quantity_remaining,unit_cost_cents,purchase_quantity,purchase_unit,package_cost_cents,purchase_to_base_quantity,cost_normalized,source_document,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,Object.values(lot));await c.query(`INSERT INTO stock_movements(id,unit_id,product_id,lot_id,movement_type,quantity,reason,reference,created_by) VALUES($1,$2,$3,$4,'inbound',$5,'Recebimento de lote',$6,$7)`,[id(),u.id,req.params.id,lot.id,qty,lot.source_document,req.session.user.id]);await audit(c,req,u.id,'create','stock_lot',lot.id,null,lot);});res.status(201).json(lot);}catch(e){next(e);}
});
app.get('/api/stock/cost-history',async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const from=validDate(req.query.from)?req.query.from:'2000-01-01';
    const to=validDate(req.query.to)?req.query.to:localToday();
    if(from>to)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');
    const rows=await pool.query('SELECT p.id product_id,p.name product_name,p.base_unit,p.purchase_unit,l.id lot_id,l.supplier,l.received_on,l.quantity_received::text quantity_received,l.unit_cost_cents::text unit_cost_cents,l.purchase_to_base_quantity::text purchase_to_base_quantity,l.cost_normalized,l.source_document FROM stock_lots l JOIN products p ON p.id=l.product_id WHERE l.unit_id=$1 AND l.received_on BETWEEN $2 AND $3 ORDER BY p.name,l.received_on DESC,l.created_at DESC LIMIT 5000',[u.id,from,to]);
    res.json({period:{from,to},rows:rows.rows});
  }catch(e){next(e);}
});
app.get('/api/stock/movements', async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT m.*,p.name product_name,l.lot_code,l.source_document,u.name operator_name FROM stock_movements m JOIN products p ON p.id=m.product_id LEFT JOIN stock_lots l ON l.id=m.lot_id LEFT JOIN users u ON u.id=m.created_by WHERE m.unit_id=$1 ORDER BY m.created_at DESC LIMIT 300`,[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/stock/movements', allow('admin','owner','finance','operations'), async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const d=req.body;const qty=parseQty(d.quantity);const type=['outbound','adjustment','waste','courtesy','consumption'].includes(d.movement_type)?d.movement_type:null,direction=d.adjustment_direction==='increase'?'increase':d.adjustment_direction==='decrease'?'decrease':null;if(!qty||!type||!text(d.reason,300)||type==='adjustment'&&!direction)return fail(res,400,'Informe tipo, quantidade, motivo e direção válida para o ajuste.');const product=await pool.query('SELECT id,name FROM products WHERE id=$1 AND unit_id=$2 AND active',[d.product_id,u.id]);if(!product.rowCount)return fail(res,404,'Produto não encontrado.');const result=await inTx(async c=>{let remaining=qty;let used=[];if(type==='adjustment'&&direction==='increase'){const lotId=id();await c.query(`INSERT INTO stock_lots(id,unit_id,product_id,lot_code,received_on,quantity_received,quantity_remaining,created_by) VALUES($1,$2,$3,$4,CURRENT_DATE,$5,$5,$6)`,[lotId,u.id,d.product_id,`AJUSTE ${localToday()}`,qty,req.session.user.id]);used=[{lot_id:lotId,quantity:qty}];}
      else if(d.lot_id){const l=await c.query('SELECT * FROM stock_lots WHERE id=$1 AND unit_id=$2 AND product_id=$3 AND quantity_remaining >= $4 FOR UPDATE',[d.lot_id,u.id,d.product_id,qty]);if(!l.rowCount)return {error:'Lote sem saldo suficiente.'};if(['outbound','courtesy','consumption'].includes(type)&&l.rows[0].expires_on&&l.rows[0].expires_on<localToday())return {error:'Este lote está vencido. Registre a destinação como perda ou use um lote dentro da validade.'};await c.query('UPDATE stock_lots SET quantity_remaining=quantity_remaining-$1 WHERE id=$2',[qty,d.lot_id]);used=[{lot_id:d.lot_id,quantity:qty}];}
      else {const lots=await c.query(`SELECT id,quantity_remaining FROM stock_lots WHERE unit_id=$1 AND product_id=$2 AND quantity_remaining>0 AND ($3 NOT IN ('outbound','courtesy','consumption') OR expires_on IS NULL OR expires_on>=CURRENT_DATE) ORDER BY expires_on ASC NULLS LAST,received_on ASC FOR UPDATE`,[u.id,d.product_id,type]);for(const l of lots.rows){if(remaining<=0)break;const take=Math.min(remaining,Number(l.quantity_remaining));await c.query('UPDATE stock_lots SET quantity_remaining=quantity_remaining-$1 WHERE id=$2',[take,l.id]);used.push({lot_id:l.id,quantity:take});remaining=Number((remaining-take).toFixed(3));}if(remaining>0)return {error:'Saldo válido insuficiente para esta saída. Lotes vencidos precisam ser registrados como perda.'};}
      const movementIds=[];for(const item of used){const mid=id();movementIds.push(mid);await c.query(`INSERT INTO stock_movements(id,unit_id,product_id,lot_id,movement_type,quantity,reason,reference,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[mid,u.id,d.product_id,item.lot_id,type,item.quantity,text(d.reason,300),text(d.reference,120)||null,req.session.user.id]);if(type==='adjustment')await c.query('UPDATE stock_movements SET balance_delta=$1 WHERE id=$2',[direction==='increase'?item.quantity:-item.quantity,mid]);}await audit(c,req,u.id,'create','stock_movement',movementIds[0],null,{product_id:d.product_id,type,quantity:qty,reason:d.reason,reference:text(d.reference,120)||null,direction:type==='adjustment'?direction:'decrease',lot_allocations:used});return {ok:true,ids:movementIds};});if(result.error)return fail(res,400,result.error);res.status(201).json(result);}catch(e){next(e);}
});
app.post('/api/stock/counts',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const lines=Array.isArray(req.body.lines)?req.body.lines:[],countDate=validDate(req.body.count_date)?req.body.count_date:localToday();if(!lines.length||lines.length>500)return fail(res,400,'A contagem precisa incluir de 1 a 500 produtos.');
    const seen=new Set(),prepared=[];for(const line of lines){const productId=text(line.product_id,100),counted=Number(String(line.counted_quantity??'').replace(',','.')),expected=Number(String(line.expected_system_quantity??'').replace(',','.'));if(!productId||seen.has(productId)||!Number.isFinite(counted)||counted<0||Math.round(counted*1000)!==counted*1000||!Number.isFinite(expected)||expected<0)return fail(res,400,'Revise as quantidades da contagem; use até três casas decimais.');seen.add(productId);prepared.push({product_id:productId,counted_quantity:counted,expected_system_quantity:expected});}
    const result=await inTx(async c=>{
      const plans=[];for(const line of prepared){const product=await c.query('SELECT id,name,base_unit FROM products WHERE id=$1 AND unit_id=$2 AND active FOR UPDATE',[line.product_id,u.id]);if(!product.rowCount)return {error:'Um produto da contagem não pertence a esta unidade.'};const lots=await c.query('SELECT id,quantity_remaining::text quantity_remaining FROM stock_lots WHERE product_id=$1 AND unit_id=$2 AND quantity_remaining>0 ORDER BY expires_on ASC NULLS LAST,received_on ASC FOR UPDATE',[line.product_id,u.id]);const system=lots.rows.reduce((sum,lot)=>sum+Number(lot.quantity_remaining),0),difference=Number((line.counted_quantity-system).toFixed(3));if(Math.abs(line.expected_system_quantity-system)>0.001)return {error:`O saldo de ${product.rows[0].name} mudou durante a contagem. Atualize a tela e confira novamente.`};plans.push({...line,product:product.rows[0],lots:lots.rows,system_quantity:Number(system.toFixed(3)),difference_quantity:difference});}

      const countId=id();await c.query("INSERT INTO stock_counts(id,unit_id,count_date,status,notes,created_by,confirmed_by) VALUES($1,$2,$3,'confirmed',$4,$5,$5)",[countId,u.id,countDate,text(req.body.notes,500)||null,req.session.user.id]);let changed=0;
      for(const plan of plans){await c.query('INSERT INTO stock_count_lines(id,count_id,product_id,system_quantity,counted_quantity,difference_quantity) VALUES($1,$2,$3,$4,$5,$6)',[id(),countId,plan.product_id,plan.system_quantity,plan.counted_quantity,plan.difference_quantity]);if(Math.abs(plan.difference_quantity)<0.001)continue;changed++;let allocations=[];
        if(plan.difference_quantity>0){const lotId=id();await c.query(`INSERT INTO stock_lots(id,unit_id,product_id,lot_code,received_on,quantity_received,quantity_remaining,created_by) VALUES($1,$2,$3,$4,$5,$6,$6,$7)`,[lotId,u.id,plan.product_id,`CONTAGEM ${countDate}`,countDate,plan.difference_quantity,req.session.user.id]);allocations=[{lot_id:lotId,quantity:plan.difference_quantity}];}
        else{let remaining=Math.abs(plan.difference_quantity);for(const lot of plan.lots){if(remaining<=0.0005)break;const quantity=Math.min(remaining,Number(lot.quantity_remaining));await c.query('UPDATE stock_lots SET quantity_remaining=quantity_remaining-$1 WHERE id=$2',[quantity,lot.id]);allocations.push({lot_id:lot.id,quantity});remaining=Number((remaining-quantity).toFixed(3));}if(remaining>0.001)return {error:`Não foi possível ajustar o saldo de ${plan.product.name}.`};}
        for(const allocation of allocations)await c.query(`INSERT INTO stock_movements(id,unit_id,product_id,lot_id,movement_type,quantity,reason,reference,created_by,balance_delta) VALUES($1,$2,$3,$4,'adjustment',$5,'Contagem guiada', $6,$7,$8)`,[id(),u.id,plan.product_id,allocation.lot_id,allocation.quantity,countId,req.session.user.id,Math.sign(plan.difference_quantity)*allocation.quantity]);
      }
      const summary={id:countId,count_date:countDate,items:plans.length,adjusted:changed,lines:plans.map(p=>({product:p.product.name,system_quantity:p.system_quantity,counted_quantity:p.counted_quantity,difference_quantity:p.difference_quantity,unit:p.product.base_unit}))};await audit(c,req,u.id,'confirm','stock_count',countId,null,summary);return summary;
    });if(result.error)return fail(res,409,result.error);res.status(201).json(result);
  }catch(e){next(e);}
});

 app.get('/api/expenses', allow('admin','owner','finance','auditor'), async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const offset=Number(req.query.offset||0);if(!Number.isSafeInteger(offset)||offset<0)return fail(res,400,'Página de notas inválida.');const r=await pool.query(`SELECT e.*,(SELECT lr.name FROM launch_responsibles lr WHERE lr.id=e.buyer_id AND lr.unit_id=e.unit_id) buyer_name,c.name category_name,COALESCE((SELECT sum(i.paid_cents) FROM expense_installments i WHERE i.expense_id=e.id),0)::text paid_cents,(SELECT COALESCE(json_agg(json_build_object('installment_number',i.installment_number,'amount_cents',i.amount_cents::text,'due_date',i.due_date::text,'paid_cents',i.paid_cents::text) ORDER BY i.installment_number),'[]'::json) FROM expense_installments i WHERE i.expense_id=e.id) installments,(SELECT COALESCE(json_agg(json_build_object('id',a.id,'name',a.original_name)),'[]'::json) FROM attachments a WHERE a.entity_type='expense' AND a.entity_id=e.id) attachments,(SELECT COALESCE(json_agg(json_build_object('id',p.id,'installment_number',i.installment_number,'paid_on',p.paid_on::text,'amount_cents',p.amount_cents::text,'payment_method',p.payment_method,'card_brand',p.card_brand,'responsible',p.responsible,'paid_from_store',p.paid_from_store,'payment_source',p.payment_source,'bank',(SELECT ba.name FROM bank_movements bm JOIN bank_accounts ba ON ba.id=bm.account_id WHERE bm.expense_payment_id=p.id LIMIT 1)) ORDER BY p.paid_on,p.created_at),'[]'::json) FROM expense_payments p JOIN expense_installments i ON i.id=p.installment_id WHERE p.expense_id=e.id) payments FROM expenses e LEFT JOIN categories c ON c.id=e.category_id WHERE e.unit_id=$1 ORDER BY e.created_at DESC,e.id DESC LIMIT 500 OFFSET $2`,[u.id,offset]);res.json(r.rows.map(x=>{const due=x.due_date instanceof Date?`${x.due_date.getFullYear()}-${String(x.due_date.getMonth()+1).padStart(2,'0')}-${String(x.due_date.getDate()).padStart(2,'0')}`:x.due_date;return {...x,derived_status:x.status==='cancelled'?(x.deleted_at?'Excluída':'Cancelada'):BigInt(x.paid_cents)>=BigInt(x.total_cents)?'Paga':due&&due<localToday()?'Vencida':due&&due<=localDateAfter(7)?'Vence em breve':'Em aberto'};}));}catch(e){next(e);}});
app.get('/api/launch-responsibles',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;
    const all=req.query.include_inactive==='1';
    if(all&&!req.canManageResponsibleCatalog)return fail(res,403,'O cadastro de responsáveis é restrito.');
    const result=await pool.query('SELECT id,name,job_role,active,phone FROM launch_responsibles WHERE unit_id=$1 AND deleted_at IS NULL AND ($2::boolean OR active) ORDER BY active DESC,name,job_role',[u.id,all]);
    res.json(result.rows);
  }catch(e){next(e);}
});
app.post('/api/launch-responsibles',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;
    const name=text(req.body.name,160),jobRole=text(req.body.job_role,120),phone=text(req.body.phone,40)||null;
    if(!name||!jobRole)return fail(res,400,'Informe o nome e o cargo ou função.');
    const result=await inTx(async c=>{
      const {rows:[row]}=await c.query('INSERT INTO launch_responsibles(id,unit_id,name,job_role,phone) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id,name,job_role,phone',[id(),u.id,name,jobRole,phone]);
      if(row){await audit(c,req,u.id,'create','launch_responsible',row.id,null,row);return row;}
      // Mesmo nome e cargo de um cadastro excluído: reativa o cadastro (o histórico continua ligado a ele).
      const {rows:[revived]}=await c.query('UPDATE launch_responsibles SET active=true,deleted_at=NULL,phone=COALESCE($4,phone) WHERE unit_id=$1 AND name=$2 AND job_role=$3 AND deleted_at IS NOT NULL RETURNING id,name,job_role,phone',[u.id,name,jobRole,phone]);
      if(revived)await audit(c,req,u.id,'restore','launch_responsible',revived.id,null,revived);
      return revived;
    });
    if(!result)return fail(res,409,'Este responsável já está cadastrado.');
    res.status(201).json(result);
  }catch(e){next(e);}
});
app.patch('/api/launch-responsibles/:id',allow('admin','owner'),async(req,res,next)=>{try{
  if(!req.canManageResponsibleCatalog)return fail(res,403,'O cadastro de responsáveis é restrito.');
  const u=await routeUnit(req,res);if(!u)return;const name=text(req.body.name,160),role=text(req.body.job_role,120),active=req.body.active;
  if(!name||!role||typeof active!=='boolean')return fail(res,400,'Informe nome, cargo e situação do operador.');
  const row=await inTx(async c=>{const old=(await c.query('SELECT * FROM launch_responsibles WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id])).rows[0];if(!old)return null;const updated=(await c.query('UPDATE launch_responsibles SET name=$1,job_role=$2,active=$3 WHERE id=$4 AND unit_id=$5 RETURNING id,name,job_role,active',[name,role,active,req.params.id,u.id])).rows[0];await audit(c,req,u.id,'update','launch_responsible',updated.id,old,updated);return updated;});if(!row)return fail(res,404,'Operador não encontrado.');res.json(row);
}catch(e){if(e.code==='23505')return fail(res,409,'Já existe operador com este nome e cargo.');next(e);}});
app.delete('/api/launch-responsibles/:id',allow('admin','owner'),async(req,res,next)=>{try{
  if(!req.canManageResponsibleCatalog)return fail(res,403,'O cadastro de responsáveis é restrito.');
  const u=await routeUnit(req,res);if(!u)return;
  const row=await inTx(async c=>{
    const old=(await c.query('SELECT * FROM launch_responsibles WHERE id=$1 AND unit_id=$2 AND deleted_at IS NULL FOR UPDATE',[req.params.id,u.id])).rows[0];
    if(!old)return null;
    const updated=(await c.query('UPDATE launch_responsibles SET active=false,deleted_at=now() WHERE id=$1 AND unit_id=$2 RETURNING id',[old.id,u.id])).rows[0];
    await audit(c,req,u.id,'delete','launch_responsible',old.id,old,{active:false});
    return updated;
  });
  if(!row)return fail(res,404,'Responsável não encontrado.');
  res.json({ok:true,id:row.id});
}catch(e){next(e);}});
async function launchResponsible(req,res,unit){
  const key=text(req.body.launch_responsible_id,80);
  if(!key)return {};
  const {rows:[row]}=await pool.query('SELECT name,job_role FROM launch_responsibles WHERE unit_id=$1 AND id=$2 AND active',[unit.id,key]);
  if(!row){fail(res,400,'Selecione um responsável cadastrado nesta unidade.');return null;}
  if(req.path?.startsWith('/api/cash/')&&row.job_role.trim().toLowerCase()!=='gerente'){
    fail(res,400,'O responsável pelo caixa deve ser um gerente cadastrado.');
    return null;
  }
  return row;
}

function expenseSchedule(body,count,total){
  const amounts=expenseInstallmentAmounts(body,count,total);
  if(amounts&&amounts.error)return amounts;
  if(body.installment_dates===undefined)return {dates:null,due:body.due_date||null,amounts};
  const dates=body.installment_dates;
  if(!Array.isArray(dates)||dates.length!==count||dates.some((date,index)=>typeof date!=='string'||!validDate(date)||new Date(date+'T12:00:00Z').toISOString().slice(0,10)!==date||(index>0&&date<dates[index-1])))
    return {error:'Informe um vencimento válido para cada parcela, em ordem de data.'};
  return {dates,due:dates[0],amounts};
}
// Valor de cada parcela, informado na tela; a soma precisa ser igual ao valor da nota.
function expenseInstallmentAmounts(body,count,total){
  if(body.installment_amounts===undefined||body.installment_amounts===null)return null;
  const list=body.installment_amounts,brl=c=>(c/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
  if(!Array.isArray(list)||list.length!==count)return {error:'Informe o valor de cada parcela.'};
  const cents=list.map(value=>parseMoney(value));
  if(cents.some(value=>value===null||!Number.isInteger(value)||value<=0))return {error:'Cada parcela precisa de um valor maior que zero.'};
  const sum=cents.reduce((a,value)=>a+value,0);
  if(sum!==total)return {error:`A soma das parcelas (${brl(sum)}) precisa ser igual ao valor da nota (${brl(total)}).`};
  return cents;
}
function expenseInvoiceKey(value){
  const key=String(value??'').replace(/\s/g,'');
  if(!key)return null;
  return /^[0-9]{44}$/.test(key)?key:undefined;
}
async function saveExpenseInstallments(c,expenseId,total,count,schedule){
  const base=Math.floor(total/count),remainder=total-base*count;
  for(let i=0;i<count;i++){
    let due=schedule.dates?.[i]||null;
    if(!due&&schedule.due){
      const date=new Date(schedule.due+'T12:00:00Z'),day=date.getUTCDate();
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth()+i);
      const last=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate();
      date.setUTCDate(Math.min(day,last));
      due=date.toISOString().slice(0,10);
    }
    await c.query('INSERT INTO expense_installments(id,expense_id,installment_number,amount_cents,due_date) VALUES($1,$2,$3,$4,$5)',[id(),expenseId,i+1,schedule.amounts?.[i]??base+(i===count-1?remainder:0),due]);
  }
}
async function validExpenseBuyer(queryable, unitId, buyerId) {
  if (!buyerId) return true;
  const result=await queryable.query("SELECT 1 FROM launch_responsibles WHERE id=$1 AND unit_id=$2 AND lower(job_role)='comprador'",[buyerId,unitId]);
  return result.rowCount>0;
}
 app.post('/api/expenses', allow('admin','owner','finance'), async(req,res,next)=>{
   try{const u=await routeUnit(req,res);if(!u)return;const person=await launchResponsible(req,res,u);if(!person)return;const d=req.body,buyerId=text(d.buyer_id,80)||null;if(!await validExpenseBuyer(pool,u.id,buyerId))return fail(res,400,"Selecione um comprador cadastrado nesta unidade.");const businessObject=text(d.business_object,80).toLocaleUpperCase('pt-BR');if(!businessObjectValues.includes(businessObject))return fail(res,400,'Selecione uma categoria de nota válida.');const dueStatusOverride=normalizeExpenseDueStatusOverride(d.due_status_override);if(dueStatusOverride===undefined)return fail(res,400,'Selecione um status de vencimento válido.');const total=parseMoney(d.total),count=Math.max(1,Math.min(120,Number(d.installment_count||1))),supplierId=text(d.supplier_id,80),purchaseOrderId=text(d.purchase_order_id,80)||null;if(!supplierId||!validDate(d.issue_date)||total===null||total<0||!Number.isInteger(count)||d.due_date&&!validDate(d.due_date))return fail(res,400,'Selecione o fornecedor e revise descrição, datas, valor e parcelas.');const supplier=(await pool.query('SELECT id,name FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[supplierId,u.id])).rows[0];if(!supplier)return fail(res,400,'Fornecedor inválido para esta unidade.');if(purchaseOrderId){const order=await pool.query('SELECT id FROM purchase_orders WHERE id=$1 AND unit_id=$2 AND supplier_id=$3',[purchaseOrderId,u.id,supplierId]);if(!order.rowCount)return fail(res,400,'O pedido escolhido não pertence a este fornecedor.');}const accrualDate=validDate(d.accrual_date)?d.accrual_date:d.issue_date;if(await periodIsClosed(u.id,accrualDate))return fail(res,409,'Este período está fechado. Reabra o mês com justificativa antes de lançar a despesa.');const categoryId=text(d.category_id,80)||null;if(categoryId){const cat=await pool.query("SELECT id FROM categories WHERE id=$1 AND unit_id=$2 AND kind='expense'",[categoryId,u.id]);if(!cat.rowCount)return fail(res,400,'Categoria financeira inválida para esta unidade.');}const payNow=['cash','bank'].includes(d.settlement_source);if(d.settlement_source&&!['pending','cash','bank'].includes(d.settlement_source))return fail(res,400,'Situação de pagamento inválida.');if(payNow&&!req.can('expenses.pay'))return fail(res,403,'Sem permissão para registrar pagamentos.');if(payNow&&(count!==1||total<=0))return fail(res,400,'Para registrar uma nota já paga, use uma parcela e valor maior que zero.');const schedule=expenseSchedule(d,count,total);if(schedule.error)return fail(res,400,schedule.error);const accessKey=expenseInvoiceKey(d.invoice_access_key);if(d.invoice_access_key!==undefined&&accessKey===undefined)return fail(res,400,'Informe os 44 dígitos da chave de acesso da NF-e.');const split=expenseCategorySplit(d,total);if(split.error)return fail(res,400,split.error);const row={id:id(),unit_id:u.id,supplier:supplier.name,supplier_id:supplier.id,purchase_order_id:purchaseOrderId,document_number:text(d.document_number,120)||null,issue_date:d.issue_date,accrual_date:accrualDate,category_id:categoryId,description:text(d.description,250)||text(d.document_number?'NF '+d.document_number+' - '+supplier.name:'Nota fiscal - '+supplier.name,250),total_cents:total,due_date:schedule.due,invoice_access_key:accessKey,due_status_override:dueStatusOverride,payment_method:await paymentMethodLabel(u.id,d.payment_method),nature:text(d.nature,100)||null,business_object:businessObject,operation_nature:text(d.operation_nature,100)||null,installment_count:count,status:'open',notes:text(d.notes,2000)||null,created_by:req.session.user.id,secondary_business_object:split.secondary,secondary_business_object_cents:split.secondaryAmount,buyer_id:buyerId};const result=await inTx(c=>financialRequest(c,req,u,'expense:create',async()=>{await c.query(`INSERT INTO expenses(id,unit_id,supplier,supplier_id,purchase_order_id,document_number,issue_date,accrual_date,category_id,description,total_cents,due_date,invoice_access_key,due_status_override,payment_method,nature,business_object,operation_nature,installment_count,status,notes,created_by,secondary_business_object,secondary_business_object_cents,buyer_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,Object.values(row));await saveExpenseInstallments(c,row.id,total,count,schedule);if(person.name){await c.query('UPDATE expenses SET responsible_name=$1,responsible_role=$2 WHERE id=$3',[person.name,person.job_role,row.id]);row.responsible_name=person.name;row.responsible_role=person.job_role;}await audit(c,req,u.id,'create','expense',row.id,null,row);if(payNow){const payment=await registerExpensePayment(c,req,u,row.id,{amount:d.total,installment_number:1,paid_on:d.paid_on||localToday(),payment_source:d.settlement_source,bank_account_id:d.bank_account_id,payment_method:d.payment_method,responsible:person.name||req.session.user.name});if(!payment||payment.error)throw Object.assign(new Error(payment?.error||'Pagamento não registrado.'),{paymentError:true});row.status=payment.status;row.payment=payment;}return row;}));res.status(201).json(result);}catch(e){if(e.paymentError)return fail(res,400,e.message);next(e);}
 });

app.patch('/api/expenses/:id',allow('admin','owner','finance'),async(req,res,next)=>{
  try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,businessObject=text(d.business_object,80).toLocaleUpperCase('pt-BR');if(!businessObjectValues.includes(businessObject))return fail(res,400,'Selecione uma categoria de nota válida.');const dueStatusOverride=normalizeExpenseDueStatusOverride(d.due_status_override);if(dueStatusOverride===undefined)return fail(res,400,'Selecione um status de vencimento válido.');const total=parseMoney(d.total),count=Math.max(1,Math.min(120,Number(d.installment_count||1))),supplierId=text(d.supplier_id,80),purchaseOrderId=text(d.purchase_order_id,80)||null;if(!supplierId||!text(d.description,250)||!validDate(d.issue_date)||total===null||total<0||!Number.isInteger(count)||d.due_date&&!validDate(d.due_date))return fail(res,400,'Revise fornecedor, descrição, datas, valor e parcelas.');const schedule=expenseSchedule(d,count,total);if(schedule.error)return fail(res,400,schedule.error);const accessKey=expenseInvoiceKey(d.invoice_access_key);if(d.invoice_access_key!==undefined&&accessKey===undefined)return fail(res,400,'Informe os 44 dígitos da chave de acesso da NF-e.');const person=await launchResponsible(req,res,u);if(!person)return;const result=await inTx(async c=>{const old=(await c.query('SELECT * FROM expenses WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id])).rows[0];if(!old)return null;const buyerId=d.buyer_id===undefined?old.buyer_id:text(d.buyer_id,80)||null;if(!await validExpenseBuyer(c,u.id,buyerId))return {error:'Selecione um comprador cadastrado nesta unidade.'};const supplier=(await c.query('SELECT id,name FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[supplierId,u.id])).rows[0];if(!supplier)return {error:'Fornecedor inválido para esta unidade.'};if(purchaseOrderId){const order=await c.query('SELECT id FROM purchase_orders WHERE id=$1 AND unit_id=$2 AND supplier_id=$3',[purchaseOrderId,u.id,supplierId]);if(!order.rowCount)return {error:'O pedido escolhido não pertence a este fornecedor.'};}const accrualDate=validDate(d.accrual_date)?d.accrual_date:d.issue_date;if(await periodIsClosed(u.id,accrualDate,c))return {error:'O período está fechado. Reabra o mês com justificativa antes de editar.'};const categoryId=text(d.category_id,80)||null;if(categoryId){const cat=await c.query("SELECT id FROM categories WHERE id=$1 AND unit_id=$2 AND kind='expense'",[categoryId,u.id]);if(!cat.rowCount)return {error:'Categoria financeira inválida para esta unidade.'};}const payments=await c.query('SELECT COALESCE(sum(amount_cents),0)::text paid FROM expense_payments WHERE expense_id=$1',[old.id]);const priorRows=schedule.dates||schedule.amounts?(await c.query('SELECT due_date::text,amount_cents::text FROM expense_installments WHERE expense_id=$1 ORDER BY installment_number',[old.id])).rows:null,priorDates=schedule.dates?priorRows.map(item=>item.due_date):null,priorAmounts=schedule.amounts?priorRows.map(item=>Number(item.amount_cents)):null;const scheduleChanged=count!==old.installment_count||String(schedule.due||'')!==(old.due_date instanceof Date?new Intl.DateTimeFormat('en-CA').format(old.due_date):String(old.due_date||''))||(priorDates&&schedule.dates.some((date,index)=>date!==priorDates[index]))||(priorAmounts&&(priorAmounts.length!==schedule.amounts.length||schedule.amounts.some((value,index)=>value!==priorAmounts[index])));if(BigInt(payments.rows[0].paid)>0n&&(total!==Number(old.total_cents)||scheduleChanged))return {error:'Esta despesa já tem pagamentos. Exclua os pagamentos antes de alterar valor, parcelas ou vencimento.'};const split=expenseCategorySplit(d,total,old);if(split.error)return {error:split.error};const saved=(await c.query(`UPDATE expenses SET supplier=$1,supplier_id=$2,purchase_order_id=$3,document_number=$4,issue_date=$5,accrual_date=$6,category_id=$7,description=$8,total_cents=$9,due_date=$10,due_status_override=$11,payment_method=$12,nature=$13,business_object=$14,operation_nature=$15,installment_count=$16,notes=$17,secondary_business_object=$19,secondary_business_object_cents=$20,buyer_id=$21,invoice_access_key=$22,responsible_name=$23,responsible_role=$24,updated_at=now() WHERE id=$18 RETURNING *`,[supplier.name,supplier.id,purchaseOrderId,text(d.document_number,120)||null,d.issue_date,accrualDate,categoryId,text(d.description,250),total,schedule.due,dueStatusOverride,await paymentMethodLabel(u.id,d.payment_method),text(d.nature,100)||null,businessObject,d.operation_nature===undefined?old.operation_nature:text(d.operation_nature,100)||null,count,text(d.notes,2000)||null,old.id,split.secondary,split.secondaryAmount,buyerId,d.invoice_access_key===undefined?old.invoice_access_key:accessKey,person.name||old.responsible_name,person.job_role||old.responsible_role])).rows[0];if(BigInt(payments.rows[0].paid)===0n&&(scheduleChanged||total!==Number(old.total_cents))){await c.query('DELETE FROM expense_installments WHERE expense_id=$1',[old.id]);await saveExpenseInstallments(c,old.id,total,count,schedule);}await audit(c,req,u.id,'update','expense',old.id,old,saved);return saved;});if(!result)return fail(res,404,'Despesa não encontrada.');if(result.error)return fail(res,409,result.error);res.json(result);}catch(e){next(e);}
});

const dishPhotos=multer({storage:multer.memoryStorage(),limits:{files:3,fileSize:5*1024*1024,fields:12,fieldSize:4096}}).array('photos',3);
require('./dish-discards').registerDishDiscards({app,pool,routeUnit,fail,inTx,localToday,validDate,text,id,audit,periodIsClosed,breakageCost,imageType:detectLoginLogoType,
  upload:(req,res,next)=>dishPhotos(req,res,e=>e?fail(res,400,'Envie até três fotos de até 5 MB cada.'):next())});

app.get('/api/breakage-cost',async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    if(!req.can('settings.manage')&&!req.can('expenses.view')&&!req.can('expenses.create'))return fail(res,403,'Sem acesso às quebras.');
    const day=req.query.date||localToday();
    if(!validDate(day))return fail(res,400,'Data inválida.');
    res.json(await breakageCost(pool,u.id,day));
  }catch(e){next(e);}
});
app.post('/api/settings/breakage-cost',async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    if(!req.can('settings.manage'))return fail(res,403,'Sem permissão para alterar o custo do desperdício.');
    const cents=parseMoney(req.body.amount);
    if(!Number.isSafeInteger(cents)||cents<0)return fail(res,400,'Informe um custo por kg igual ou superior a zero.');
    const result=await inTx(async c=>{
      await c.query(`INSERT INTO app_settings(id,unit_id,setting_key,setting_value,effective_from,created_by)
        VALUES($1,$2,'breakage_cost',$3::jsonb,$4,$5)
        ON CONFLICT(unit_id,setting_key,effective_from) DO UPDATE SET setting_value=excluded.setting_value,created_by=excluded.created_by`,
        [id(),u.id,JSON.stringify(cents),localToday(),req.session.user.id]);
      await audit(c,req,u.id,'update','setting','breakage_cost',null,{override_cents:cents});
      return breakageCost(c,u.id,localToday());
    });
    res.json(result);
  }catch(e){next(e);}
});

app.get('/api/cash-operators',async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    if(!req.can('cash.open')&&!req.can('cash.close')&&!req.can('settings.manage'))return fail(res,403,'Sem acesso aos operadores.');
    res.json((await pool.query('SELECT id,name,active FROM cash_operators WHERE unit_id=$1 ORDER BY active DESC,name',[u.id])).rows);
  }catch(e){next(e);}
});
async function saveCashOperator(req,res,next){
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const editing=Boolean(req.params.id),name=text(req.body.name,160);
    if(!req.can('settings.manage')&&(editing||!req.can('cash.open')))return fail(res,403,'Sem permissão para alterar operadores.');
    if(!name||editing&&typeof req.body.active!=='boolean')return fail(res,400,'Revise o nome e a situação do operador.');
    const row=await inTx(async c=>{
      const result=editing?await c.query('UPDATE cash_operators SET name=$1,active=$2 WHERE id=$3 AND unit_id=$4 RETURNING *',[name,req.body.active,req.params.id,u.id])
        :await c.query('INSERT INTO cash_operators(id,unit_id,name) VALUES($1,$2,$3) RETURNING *',[id(),u.id,name]);
      if(result.rowCount)await audit(c,req,u.id,editing?'update':'create','cash_operator',result.rows[0].id,null,result.rows[0]);
      return result.rows[0];
    });
    if(!row)return fail(res,404,'Operador não encontrado.');
    res.status(editing?200:201).json(row);
  }catch(e){if(e.code==='23505')return fail(res,409,'Este operador já está cadastrado na unidade.');next(e);}
}
app.post('/api/cash-operators',saveCashOperator);
app.patch('/api/cash-operators/:id',saveCashOperator);

app.get('/api/breakages',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:'2000-01-01',to=validDate(req.query.to)?req.query.to:localToday();const [r,total]=await Promise.all([pool.query(`SELECT b.*,b.breakage_date::text,COALESCE(s.amount_cents,0)::text sales_cents FROM breakage_entries b LEFT JOIN (SELECT sale_date,unit_id,sum(amount_cents) amount_cents FROM sales WHERE unit_id=$1 AND status='confirmed' GROUP BY unit_id,sale_date) s ON s.unit_id=b.unit_id AND s.sale_date=b.breakage_date WHERE b.unit_id=$1 AND b.breakage_date BETWEEN $2 AND $3 ORDER BY b.breakage_date DESC,b.id`,[u.id,from,to]),pool.query("SELECT COALESCE(sum(amount_cents),0)::text amount FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $2 AND $3",[u.id,from,to])]);res.json({rows:r.rows,period_sales_cents:total.rows[0].amount});}catch(e){next(e);}});
app.post('/api/breakages',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,day=validDate(d.breakage_date)?d.breakage_date:null,kg=Number(String(d.quantity_kg??'').replace(',','.'));if(!day||day>localToday()||!/^\d+(?:[.,]\d{1,3})?$/.test(String(d.quantity_kg))||!Number.isFinite(kg)||kg<0)return fail(res,400,'Revise a data, os quilos (até três casas) e o custo por quilo.');if(await periodIsClosed(u.id,day))return fail(res,409,'O período está fechado. Reabra o mês com justificativa antes de lançar a quebra.');const cost=await breakageCost(pool,u.id,day);if(cost.effective_cents===null&&kg>0)return fail(res,409,cost.warning);if(d.preview_cents!=null&&Number(d.preview_cents)!==Number(cost.effective_cents))return fail(res,409,'O custo mudou. Atualize a tela para conferir.');const unitCost=cost.effective_cents||0;const old=(await pool.query('SELECT * FROM daily_breakages WHERE unit_id=$1 AND breakage_date=$2',[u.id,day])).rows[0],row={id:old?.id||id(),unit_id:u.id,breakage_date:day,quantity_kg:kg,unit_cost_cents:unitCost,notes:text(d.notes,1000)||null,responsible:text(d.responsible,160)||req.session.user.name,created_by:req.session.user.id};await inTx(async c=>{await c.query(`INSERT INTO daily_breakages(id,unit_id,breakage_date,quantity_kg,unit_cost_cents,notes,responsible,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(unit_id,breakage_date) DO UPDATE SET quantity_kg=EXCLUDED.quantity_kg,unit_cost_cents=EXCLUDED.unit_cost_cents,notes=EXCLUDED.notes,responsible=EXCLUDED.responsible,updated_at=now()`,Object.values(row));await audit(c,req,u.id,old?'update':'create','daily_breakage',row.id,old,row);});res.status(old?200:201).json(row);}catch(e){next(e);}});
app.delete('/api/breakages/:id',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const old=(await pool.query('SELECT * FROM daily_breakages WHERE id=$1 AND unit_id=$2',[req.params.id,u.id])).rows[0];if(!old)return fail(res,404,'Quebra não encontrada.');if(await periodIsClosed(u.id,old.breakage_date))return fail(res,409,'O período está fechado. Reabra o mês com justificativa antes de excluir.');await inTx(async c=>{await c.query('DELETE FROM daily_breakages WHERE id=$1',[old.id]);await audit(c,req,u.id,'delete','daily_breakage',old.id,old,null);});res.json({ok:true});}catch(e){next(e);}});

// Recurring expenses create reviewable drafts only; they never trigger payments.
app.get('/api/expenses/recurrences',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT t.*,c.name category_name FROM recurring_expense_templates t LEFT JOIN categories c ON c.id=t.category_id WHERE t.unit_id=$1 ORDER BY t.active DESC,t.next_due_on',[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/expenses/recurrences',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,amount=parseMoney(d.amount),frequency=['monthly','quarterly','yearly'].includes(d.frequency)?d.frequency:null,supplier=text(d.supplier,160),description=text(d.description,250),due=validDate(d.next_due_on)?d.next_due_on:null,category=text(d.category_id,80)||null;if(!supplier||!description||amount===null||amount<0||!frequency||!due)return fail(res,400,'Revise fornecedor, descrição, valor, frequência e próximo vencimento.');if(category){const c=await pool.query("SELECT id FROM categories WHERE id=$1 AND unit_id=$2 AND kind='expense' AND active",[category,u.id]);if(!c.rowCount)return fail(res,400,'Categoria inválida para esta unidade.');}const row={id:id(),unit_id:u.id,supplier,description,category_id:category,amount_cents:amount,frequency,next_due_on:due,created_by:req.session.user.id};await inTx(async c=>{await c.query('INSERT INTO recurring_expense_templates(id,unit_id,supplier,description,category_id,amount_cents,frequency,next_due_on,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',Object.values(row));await audit(c,req,u.id,'create','recurring_expense_template',row.id,null,row);});res.status(201).json(row);}catch(e){next(e);}});
app.post('/api/expenses/recurrences/:id/draft',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const result=await inTx(async c=>{const t=await c.query('SELECT * FROM recurring_expense_templates WHERE id=$1 AND unit_id=$2 AND active FOR UPDATE',[req.params.id,u.id]);if(!t.rowCount)return {error:'Recorrência ativa não encontrada.'};const template=t.rows[0],due=validDate(req.body.due_date)?req.body.due_date:template.next_due_on,issue=validDate(req.body.issue_date)?req.body.issue_date:localToday(),amount=req.body.amount==null||req.body.amount===''?Number(template.amount_cents):parseMoney(req.body.amount);if(amount===null||amount<0)return {error:'Informe um valor válido.'};if(await periodIsClosed(u.id,issue,c))return {error:'O período está fechado. Reabra-o com justificativa antes de criar o rascunho.'};const key=due,expenseId=id();const saved=await c.query(`INSERT INTO expenses(id,unit_id,supplier,issue_date,accrual_date,category_id,description,total_cents,due_date,installment_count,status,notes,created_by,recurrence_template_id,recurrence_instance_key) VALUES($1,$2,$3,$4,$4,$5,$6,$7,$8,1,'review',$9,$10,$11,$12) ON CONFLICT(recurrence_template_id,recurrence_instance_key) WHERE recurrence_instance_key IS NOT NULL DO NOTHING RETURNING *`,[expenseId,u.id,template.supplier,issue,template.category_id,template.description,amount,due,'Rascunho gerado de recorrência',req.session.user.id,template.id,key]);if(!saved.rowCount)return {error:'Já existe um lançamento gerado para este vencimento.'};await c.query('INSERT INTO expense_installments(id,expense_id,installment_number,amount_cents,due_date) VALUES($1,$2,1,$3,$4)',[id(),expenseId,amount,due]);const next=new Date(`${due}T12:00:00Z`),months=template.frequency==='yearly'?12:template.frequency==='quarterly'?3:1,day=next.getUTCDate();next.setUTCDate(1);next.setUTCMonth(next.getUTCMonth()+months);const last=new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0,12)).getUTCDate();next.setUTCDate(Math.min(day,last));await c.query('UPDATE recurring_expense_templates SET next_due_on=$1,updated_at=now() WHERE id=$2',[next.toISOString().slice(0,10),template.id]);await audit(c,req,u.id,'create','expense',expenseId,null,{...saved.rows[0],source:'recurring_draft'},'Rascunho de recorrência gerado');return saved.rows[0];});if(result.error)return fail(res,409,result.error);res.status(201).json(result);}catch(e){next(e);}});
app.post('/api/expenses/:id/review',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const result=await inTx(async c=>{const old=await c.query("SELECT * FROM expenses WHERE id=$1 AND unit_id=$2 AND status='review' FOR UPDATE",[req.params.id,u.id]);if(!old.rowCount)return null;if(await periodIsClosed(u.id,old.rows[0].accrual_date,c))return {error:'O período está fechado. Reabra-o com justificativa antes de confirmar.'};const updated=await c.query("UPDATE expenses SET status='open',updated_at=now() WHERE id=$1 RETURNING *",[req.params.id]);await audit(c,req,u.id,'approve','expense',req.params.id,old.rows[0],updated.rows[0],text(req.body.reason,300)||'Rascunho recorrente conferido');return updated.rows[0];});if(!result)return fail(res,404,'Rascunho não encontrado.');if(result.error)return fail(res,409,result.error);res.json(result);}catch(e){next(e);}});

app.get('/api/purchase-orders',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT o.*,s.name supplier_name,COUNT(i.id)::int item_count,COALESCE(json_agg(json_build_object('id',i.id,'product_id',i.product_id,'product_name',p.name,'quantity',i.purchase_quantity::text,'unit',i.purchase_unit,'conversion',i.conversion::text,'expected_cost_cents',i.expected_package_cost_cents::text,'received_quantity',i.received_purchase_quantity::text) ORDER BY p.name) FILTER(WHERE i.id IS NOT NULL),'[]'::json) items FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id LEFT JOIN purchase_order_items i ON i.order_id=o.id LEFT JOIN products p ON p.id=i.product_id WHERE o.unit_id=$1 GROUP BY o.id,s.name ORDER BY o.ordered_on DESC,o.created_at DESC LIMIT 500`,[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/purchase-orders',allow('admin','owner','finance','operations'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,supplierId=text(d.supplier_id,100),items=Array.isArray(d.items)?d.items:[];if(!supplierId||!items.length||items.length>100)return fail(res,400,'Selecione fornecedor e informe de 1 a 100 itens.');const supplier=await pool.query('SELECT id FROM suppliers WHERE id=$1 AND unit_id=$2 AND active',[supplierId,u.id]);if(!supplier.rowCount)return fail(res,400,'Fornecedor inválido.');const prepared=[];for(const item of items){const product=await pool.query('SELECT id,purchase_unit FROM products WHERE id=$1 AND unit_id=$2 AND active',[text(item.product_id,100),u.id]),qty=parseQty(item.quantity),conversion=parseQty(item.conversion),cost=item.expected_cost===undefined||item.expected_cost===''?null:parseMoney(item.expected_cost);if(!product.rowCount||!qty||!conversion||item.expected_cost!==undefined&&item.expected_cost!==''&&(cost===null||cost<0))return fail(res,400,'Um item tem produto, quantidade, conversão ou custo inválido.');prepared.push({id:id(),product_id:product.rows[0].id,purchase_quantity:qty,purchase_unit:text(item.unit||product.rows[0].purchase_unit,60),conversion,expected_package_cost_cents:cost});}const order={id:id(),unit_id:u.id,supplier_id:supplierId,ordered_on:validDate(d.ordered_on)?d.ordered_on:localToday(),notes:text(d.notes,1000)||null,created_by:req.session.user.id};await inTx(async c=>{await c.query('INSERT INTO purchase_orders(id,unit_id,supplier_id,ordered_on,notes,created_by) VALUES($1,$2,$3,$4,$5,$6)',Object.values(order));for(const item of prepared)await c.query('INSERT INTO purchase_order_items(id,order_id,unit_id,product_id,purchase_quantity,purchase_unit,conversion,expected_package_cost_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[item.id,order.id,u.id,item.product_id,item.purchase_quantity,item.purchase_unit,item.conversion,item.expected_package_cost_cents]);await audit(c,req,u.id,'create','purchase_order',order.id,null,{...order,items:prepared});});res.status(201).json(order);}catch(e){next(e);}});
app.post('/api/purchase-orders/:id/receive',allow('admin','owner','finance','operations'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const results=await inTx(async c=>{
      const order=await c.query("SELECT * FROM purchase_orders WHERE id=$1 AND unit_id=$2 AND status IN ('open','partial') FOR UPDATE",[req.params.id,u.id]);
      if(!order.rowCount)return {error:'Pedido não encontrado ou já encerrado.'};
      const input=Array.isArray(req.body.items)?req.body.items:[];if(!input.length)return {error:'Informe os itens recebidos.'};
      const prepared=[],seen=new Set();
      for(const item of input){
        const itemId=text(item.item_id,100);if(seen.has(itemId))return {error:'O mesmo item foi informado mais de uma vez.'};seen.add(itemId);
        const oi=await c.query('SELECT i.*,p.base_unit FROM purchase_order_items i JOIN products p ON p.id=i.product_id WHERE i.id=$1 AND i.order_id=$2 FOR UPDATE',[itemId,order.rows[0].id]);
        if(!oi.rowCount)return {error:'Item não pertence a este pedido.'};
        const x=oi.rows[0],qty=parseQty(item.quantity),packageCost=item.package_cost===undefined||item.package_cost===''?(x.expected_package_cost_cents===null?null:Number(x.expected_package_cost_cents)):parseMoney(item.package_cost),receivedOn=item.received_on||localToday();
        if(!qty||packageCost===null||packageCost<0||Number(x.received_purchase_quantity)+qty>Number(x.purchase_quantity)+0.0005||!validDate(receivedOn))return {error:'Quantidade recebida excede o saldo do pedido ou há dados inválidos.'};
        prepared.push({item:item,product:x,quantity:qty,packageCost,receivedOn});
      }
      const supplier=await c.query('SELECT s.name FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id WHERE o.id=$1',[order.rows[0].id]),saved=[];
      for(const entry of prepared){
        const {item,x}= {item:entry.item,x:entry.product},qty=entry.quantity,packageCost=entry.packageCost,receivedOn=entry.receivedOn,baseQty=Number((qty*Number(x.conversion)).toFixed(3)),lotId=id();
        await c.query(`INSERT INTO stock_lots(id,unit_id,product_id,supplier,supplier_id,received_on,quantity_received,quantity_remaining,unit_cost_cents,purchase_quantity,purchase_unit,package_cost_cents,purchase_to_base_quantity,cost_normalized,source_document,purchase_order_item_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$7,round($8/$9),$10,$11,$8,$9,true,$12,$13,$14)`,[lotId,u.id,x.product_id,supplier.rows[0].name,order.rows[0].supplier_id,receivedOn,baseQty,packageCost,x.conversion,qty,x.purchase_unit,text(item.source_document,120)||null,x.id,req.session.user.id]);
        await c.query("INSERT INTO stock_movements(id,unit_id,product_id,lot_id,movement_type,quantity,reason,reference,created_by) VALUES($1,$2,$3,$4,'inbound',$5,'Recebimento de pedido',$6,$7)",[id(),u.id,x.product_id,lotId,baseQty,text(item.source_document,120)||null,req.session.user.id]);
        await c.query('UPDATE purchase_order_items SET received_purchase_quantity=received_purchase_quantity+$1 WHERE id=$2',[qty,x.id]);saved.push({item_id:x.id,lot_id:lotId,quantity:qty,base_quantity:baseQty});
      }
      const pending=await c.query('SELECT COUNT(*)::int count FROM purchase_order_items WHERE order_id=$1 AND received_purchase_quantity<purchase_quantity',[order.rows[0].id]),status=pending.rows[0].count?'partial':'received';
      await c.query('UPDATE purchase_orders SET status=$1,updated_at=now() WHERE id=$2',[status,order.rows[0].id]);
      await audit(c,req,u.id,'receive','purchase_order',order.rows[0].id,order.rows[0],{status,items:saved});return {status,items:saved};
    });
    if(results.error)return fail(res,409,results.error);res.status(201).json(results);
  }catch(e){next(e);}
});
app.get('/api/suppliers/performance',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT s.id,s.name,COUNT(DISTINCT o.id)::int orders,COUNT(DISTINCT o.id) FILTER(WHERE o.status='partial')::int partial_orders,MAX(o.ordered_on)::text latest_order,COUNT(DISTINCT l.id)::int receipts,AVG((l.received_on-o.ordered_on))::numeric(10,1) avg_days_to_receipt FROM suppliers s LEFT JOIN purchase_orders o ON o.supplier_id=s.id AND o.unit_id=s.unit_id AND o.status<>'cancelled' LEFT JOIN purchase_order_items i ON i.order_id=o.id LEFT JOIN stock_lots l ON l.purchase_order_item_id=i.id WHERE s.unit_id=$1 AND s.active GROUP BY s.id,s.name ORDER BY s.name`,[u.id]);res.json(r.rows);}catch(e){next(e);}});

const {financialRequest,registerExpensePayment}=require('./expense-payments').createExpensePaymentService({parseMoney,validDate,localToday,text,crypto,id,periodIsClosed,audit});
app.post('/api/expenses/:id/payments', allow('admin','owner','finance'), async(req,res,next)=>{
 try{const u=await routeUnit(req,res);if(!u)return;const row=await inTx(c=>financialRequest(c,req,u,'payment:'+req.params.id,()=>registerExpensePayment(c,req,u,req.params.id,req.body)));if(!row)return fail(res,404,'Despesa não encontrada.');if(row.error)return fail(res,400,row.error);res.status(201).json(row);}catch(e){if(e.paymentError)return fail(res,409,e.message);next(e);}
});

app.get('/api/payment-methods',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const showInactive=req.can('settings.manage');const result=await pool.query(`SELECT p.id,p.name,p.card_brand,p.fee_applicable,p.active,p.bank_account_id,b.name bank_account_name FROM payment_methods p LEFT JOIN bank_accounts b ON b.id=p.bank_account_id WHERE p.unit_id=$1 AND ($2 OR p.active) ORDER BY p.active DESC,p.name`,[u.id,showInactive]);res.json(result.rows);}catch(e){next(e);}});
app.post('/api/payment-methods',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const name=text(req.body.name,60),feeApplicable=['true','on','1'].includes(String(req.body.fee_applicable||'').toLowerCase());if(name.length<2)return fail(res,400,'Informe um nome com pelo menos 2 caracteres.');const duplicate=await pool.query('SELECT 1 FROM payment_methods WHERE unit_id=$1 AND lower(name)=lower($2)',[u.id,name]);if(duplicate.rowCount)return fail(res,409,'Já existe uma forma de pagamento com esse nome.');const cardBrand=text(req.body.card_brand,60)||null,bankAccountId=text(req.body.bank_account_id,80)||null;if(bankAccountId){if(!req.can('banks.manage'))return fail(res,403,'Seu acesso não permite escolher o banco.');const acc=await pool.query('SELECT 1 FROM bank_accounts WHERE id=$1 AND unit_id=$2 AND active',[bankAccountId,u.id]);if(!acc.rowCount)return fail(res,400,'Conta bancária inválida ou inativa.');}const row={id:id(),unit_id:u.id,name,card_brand:cardBrand,bank_account_id:bankAccountId,fee_applicable:feeApplicable,active:true,created_by:req.session.user.id};await inTx(async c=>{await c.query('INSERT INTO payment_methods(id,unit_id,name,fee_applicable,active,created_by,card_brand,bank_account_id) VALUES($1,$2,$3,$4,true,$5,$6,$7)',[row.id,row.unit_id,row.name,row.fee_applicable,row.created_by,row.card_brand,row.bank_account_id]);await audit(c,req,u.id,'create','payment_method',row.id,null,row);});res.status(201).json(row);}catch(e){next(e);}});
app.patch('/api/payment-methods/:id',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const old=await pool.query('SELECT * FROM payment_methods WHERE id=$1 AND unit_id=$2',[req.params.id,u.id]);if(!old.rowCount)return fail(res,404,'Forma de pagamento não encontrada.');const name=text(req.body.name??old.rows[0].name,60),feeApplicable=req.body.fee_applicable===undefined?old.rows[0].fee_applicable:['true','on','1'].includes(String(req.body.fee_applicable).toLowerCase()),active=req.body.active===undefined?old.rows[0].active:['true','on','1'].includes(String(req.body.active).toLowerCase());if(name.length<2)return fail(res,400,'Informe um nome com pelo menos 2 caracteres.');let bankAccountId=old.rows[0].bank_account_id;if(req.body.bank_account_id!==undefined){if(!req.can('banks.manage'))return fail(res,403,'Seu acesso não permite escolher o banco da forma de pagamento.');const wanted=text(req.body.bank_account_id,80);if(wanted&&wanted!==old.rows[0].bank_account_id){const acc=await pool.query('SELECT 1 FROM bank_accounts WHERE id=$1 AND unit_id=$2 AND active',[wanted,u.id]);if(!acc.rowCount)return fail(res,400,'Conta bancária inválida ou inativa.');}bankAccountId=wanted||null;}const duplicate=await pool.query('SELECT 1 FROM payment_methods WHERE unit_id=$1 AND lower(name)=lower($2) AND id<>$3',[u.id,name,req.params.id]);if(duplicate.rowCount)return fail(res,409,'Já existe uma forma de pagamento com esse nome.');const cardBrand=req.body.card_brand===undefined?old.rows[0].card_brand:text(req.body.card_brand,60)||null;const row={...old.rows[0],name,card_brand:cardBrand,fee_applicable:feeApplicable,active,bank_account_id:bankAccountId};await inTx(async c=>{await c.query('UPDATE payment_methods SET name=$1,fee_applicable=$2,active=$3,bank_account_id=$4,card_brand=$7,updated_at=now() WHERE id=$5 AND unit_id=$6',[name,feeApplicable,active,bankAccountId,req.params.id,u.id,cardBrand]);await audit(c,req,u.id,'update','payment_method',req.params.id,old.rows[0],row);});res.json(row);}catch(e){next(e);}});
// Naturezas de despesa: opções da lista "Natureza" no lançamento, gerenciadas em Configurações.
const natureNameError='Informe um nome com pelo menos 2 caracteres.',natureDuplicateError='Já existe uma natureza com esse nome.';
app.get('/api/expense-natures',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT n.id,n.name,(SELECT count(*)::int FROM expenses e WHERE e.unit_id=n.unit_id AND lower(btrim(e.nature))=lower(n.name)) expense_count FROM expense_natures n WHERE n.unit_id=$1 ORDER BY lower(n.name)',[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/expense-natures',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const name=text(req.body?.name,100);if(name.length<2)return fail(res,400,natureNameError);const duplicate=await pool.query('SELECT 1 FROM expense_natures WHERE unit_id=$1 AND lower(name)=lower($2)',[u.id,name]);if(duplicate.rowCount)return fail(res,409,natureDuplicateError);const row={id:id(),unit_id:u.id,name,created_by:req.session.user.id};await inTx(async c=>{await c.query('INSERT INTO expense_natures(id,unit_id,name,created_by) VALUES($1,$2,$3,$4)',[row.id,row.unit_id,row.name,row.created_by]);await audit(c,req,u.id,'create','expense_nature',row.id,null,row);});res.status(201).json({id:row.id,name,expense_count:0});}catch(e){if(e.code==='23505')return fail(res,409,natureDuplicateError);next(e);}});
app.patch('/api/expense-natures/:id',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const name=text(req.body?.name,100);if(name.length<2)return fail(res,400,natureNameError);const result=await inTx(async c=>{const old=await c.query('SELECT * FROM expense_natures WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);if(!old.rowCount)return null;const duplicate=await c.query('SELECT 1 FROM expense_natures WHERE unit_id=$1 AND lower(name)=lower($2) AND id<>$3',[u.id,name,req.params.id]);if(duplicate.rowCount)return {error:natureDuplicateError};await c.query('UPDATE expense_natures SET name=$1,updated_at=now() WHERE id=$2',[name,req.params.id]);const moved=await c.query('UPDATE expenses SET nature=$1,updated_at=now() WHERE unit_id=$2 AND lower(btrim(nature))=lower($3) AND nature IS DISTINCT FROM $1',[name,u.id,old.rows[0].name]);await audit(c,req,u.id,'update','expense_nature',req.params.id,old.rows[0],{...old.rows[0],name,expenses_updated:moved.rowCount});return {id:req.params.id,name,expenses_updated:moved.rowCount};});if(!result)return fail(res,404,'Natureza não encontrada.');if(result.error)return fail(res,409,result.error);res.json(result);}catch(e){if(e.code==='23505')return fail(res,409,natureDuplicateError);next(e);}});
app.delete('/api/expense-natures/:id',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const removed=await inTx(async c=>{const old=await c.query('DELETE FROM expense_natures WHERE id=$1 AND unit_id=$2 RETURNING *',[req.params.id,u.id]);if(!old.rowCount)return null;await audit(c,req,u.id,'delete','expense_nature',req.params.id,old.rows[0],null,text(req.body?.reason,300)||null);return old.rows[0];});if(!removed)return fail(res,404,'Natureza não encontrada.');res.json({ok:true});}catch(e){next(e);}});
app.get('/api/cash/daily-closures',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{
  const u=await routeUnit(req,res);if(!u)return;
  const from=validDate(req.query.from)?req.query.from:localToday().slice(0,7)+'-01',to=validDate(req.query.to)?req.query.to:localToday();
  if(from>to)return fail(res,400,'O início do período deve ser anterior ao fim.');
  const [sessions,movements,breakages,sales]=await Promise.all([
    pool.query(`SELECT s.id,(s.opened_at AT TIME ZONE 'America/Sao_Paulo')::date::text business_date,s.shift_name,s.opening_cents::text opening_cents,s.expected_cents::text expected_cents,s.counted_cents::text counted_cents,s.difference_cents::text difference_cents,s.opening_difference_cents::text opening_difference_cents,s.responsible_name,s.responsible_role,s.close_responsible_name,s.close_responsible_role,s.closed_at,op.name opened_by_name,cl.name closed_by_name FROM cash_sessions s LEFT JOIN users op ON op.id=s.opened_by LEFT JOIN users cl ON cl.id=s.closed_by WHERE s.unit_id=$1 AND (s.opened_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 ORDER BY s.opened_at DESC LIMIT 500`,[u.id,from,to]),
    pool.query(`SELECT (m.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date::text business_date,m.payment_method,m.movement_type,m.affects_drawer,COALESCE(sum(m.amount_cents),0)::text amount_cents,count(*)::int entries FROM cash_movements m WHERE m.unit_id=$1 AND m.deleted_at IS NULL AND m.movement_type<>'opening' AND (m.occurred_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 GROUP BY business_date,m.payment_method,m.movement_type,m.affects_drawer`,[u.id,from,to]),
    pool.query(`SELECT breakage_date::text business_date,round(quantity_kg*unit_cost_cents)::text amount_cents FROM daily_breakages WHERE unit_id=$1 AND breakage_date BETWEEN $2 AND $3`,[u.id,from,to]),
    pool.query(`SELECT sale_date::text business_date,COALESCE(sum(amount_cents) FILTER(WHERE status='confirmed'),0)::text net_cents FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 GROUP BY sale_date`,[u.id,from,to])
  ]);
  const days=new Map(),getDay=date=>{if(!days.has(date))days.set(date,{date,shifts:[],opening_cents:'0',expected_cents:'0',counted_cents:'0',difference_cents:'0',inflow_cents:'0',outflow_cents:'0',breakages_cents:'0',sales_cents:'0',payment_methods:{}});return days.get(date);};
  const add=(day,key,value)=>{day[key]=(BigInt(day[key])+BigInt(value||0)).toString();};
  for(const s of [...sessions.rows].reverse()){const day=getDay(s.business_date);if(!day.shifts.length)day.opening_cents=s.opening_cents;day.shifts.push(s);if(s.closed_at){day.expected_cents=s.expected_cents||'0';day.counted_cents=s.counted_cents||'0';add(day,'difference_cents',s.difference_cents);}}
  for(const m of movements.rows){const day=getDay(m.business_date);if(m.movement_type==='inflow')add(day,'inflow_cents',m.amount_cents);else add(day,'outflow_cents',m.amount_cents);if(m.payment_method){const key=m.payment_method+(m.affects_drawer?' · gaveta':' · banco');day.payment_methods[key]??={inflow_cents:'0',outflow_cents:'0',affects_drawer:m.affects_drawer};const entry=day.payment_methods[key],field=m.movement_type==='inflow'?'inflow_cents':'outflow_cents';entry[field]=(BigInt(entry[field])+BigInt(m.amount_cents)).toString();}}
  for(const b of breakages.rows)add(getDay(b.business_date),'breakages_cents',b.amount_cents);
  for(const s of sales.rows)add(getDay(s.business_date),'sales_cents',s.net_cents);
  for(const day of days.values())day.breakages_percent=BigInt(day.sales_cents)?Number(BigInt(day.breakages_cents)*10000n/BigInt(day.sales_cents))/100:null;
  res.json({period:{from,to},days:[...days.values()].sort((a,b)=>b.date.localeCompare(a.date))});
}catch(e){next(e);}});
app.get('/api/cash', async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:localToday().slice(0,7)+'-01',to=validDate(req.query.to)?req.query.to:localToday();if(from>to)return fail(res,400,'O início do período deve ser anterior ao fim.');const [mov,open,summary,daily,periodSummary,dayTotals,shifts]=await Promise.all([pool.query(`SELECT * FROM cash_movements WHERE unit_id=$1 AND (occurred_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 ORDER BY occurred_at DESC LIMIT 300`,[u.id,from,to]),pool.query(`SELECT * FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1`,[u.id]),cashOnHand(pool,u.id).then(c=>({rows:[{balance:c.cents,source:c.source,carried:c.carried_cents}]})),pool.query(`SELECT (occurred_at AT TIME ZONE 'America/Sao_Paulo')::date::text movement_date,payment_method,COUNT(*)::int entries,COALESCE(sum(COALESCE(gross_amount_cents,amount_cents)),0)::text gross_cents,COALESCE(sum(fee_cents),0)::text fee_cents,COALESCE(sum(amount_cents),0)::text net_cents FROM cash_movements WHERE unit_id=$1 AND deleted_at IS NULL AND movement_type='inflow' AND payment_method IS NOT NULL GROUP BY movement_date,payment_method ORDER BY movement_date DESC,payment_method LIMIT 180`,[u.id]),pool.query(`SELECT COALESCE(sum(amount_cents) FILTER (WHERE movement_type='inflow'),0)::text inflow_cents,COALESCE(sum(amount_cents) FILTER (WHERE movement_type IN ('outflow','reversal')),0)::text outflow_cents,COALESCE(sum(amount_cents) FILTER (WHERE movement_type='outflow' AND expense_id IS NOT NULL),0)::text expense_payment_cents FROM cash_movements WHERE unit_id=$1 AND deleted_at IS NULL AND affects_drawer AND (occurred_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3`,[u.id,from,to]),pool.query('SELECT business_date::text,open_count,closed_count,missing_count,sales_cents,cash_cents,credit_cents,debit_cents,postpaid_cents,pix_cents FROM cash_day_totals WHERE unit_id=$1 AND business_date BETWEEN $2 AND $3 ORDER BY business_date DESC',[u.id,from,to]),pool.query(`SELECT id,shift_name,operator_name,(opened_at AT TIME ZONE 'America/Sao_Paulo')::date::text business_date,closed_at,sales_cents,cash_cents,credit_cents,debit_cents,postpaid_cents,pix_cents FROM cash_sessions WHERE unit_id=$1 AND (opened_at AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN $2 AND $3 ORDER BY opened_at DESC`,[u.id,from,to])]);let session=open.rows[0]||null;if(session){const expected=await pool.query(`SELECT COALESCE(sum(CASE WHEN movement_type IN ('opening','inflow') THEN amount_cents ELSE -amount_cents END),0)::text amount FROM cash_movements WHERE session_id=$1 AND deleted_at IS NULL AND affects_drawer`,[session.id]);session.expected_cents=expected.rows[0].amount;}res.json({period:{from,to},period_summary:periodSummary.rows[0],movements:mov.rows,daily_totals:daily.rows,day_totals:dayTotals.rows,shifts:shifts.rows,open_session:session,balance_cents:summary.rows[0].balance,balance_source:summary.rows[0].source,carried_cents:summary.rows[0].carried});}catch(e){next(e);}});
app.get('/api/cash/discrepancies',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:'2000-01-01',to=validDate(req.query.to)?req.query.to:localToday();if(from>to)return fail(res,400,'Período inválido.');const values=[u.id,from,to],where=['s.unit_id=$1','s.closed_at IS NOT NULL','(s.closed_at AT TIME ZONE \'America/Sao_Paulo\')::date BETWEEN $2 AND $3'];const shift=text(req.query.shift,80),reason=text(req.query.reason,120);if(shift){values.push(`%${shift.replace(/[\\%_]/g,'\\$&')}%`);where.push(`s.shift_name ILIKE $${values.length} ESCAPE '\\'`);}if(reason){values.push(`%${reason.replace(/[\\%_]/g,'\\$&')}%`);where.push(`COALESCE(s.close_reason,'') ILIKE $${values.length} ESCAPE '\\'`);}const [rows,setting]=await Promise.all([pool.query(`SELECT s.id,s.shift_name,(s.closed_at AT TIME ZONE 'America/Sao_Paulo')::date::text closed_on,s.expected_cents::text expected_cents,s.counted_cents::text counted_cents,s.difference_cents::text difference_cents,s.close_reason,s.opening_system_cents::text opening_system_cents,s.opening_counted_cents::text opening_counted_cents,s.opening_difference_cents::text opening_difference_cents,s.opening_reason,u.name closed_by_name FROM cash_sessions s LEFT JOIN users u ON u.id=s.closed_by WHERE ${where.join(' AND ')} ORDER BY s.closed_at DESC LIMIT 500`,values),pool.query("SELECT setting_value FROM app_settings WHERE unit_id=$1 AND setting_key='cash_discrepancy_alerts' ORDER BY effective_from DESC LIMIT 1",[u.id])]);const data=rows.rows,positive=data.filter(x=>BigInt(x.difference_cents)>0n),negative=data.filter(x=>BigInt(x.difference_cents)<0n),net=data.reduce((a,x)=>a+BigInt(x.difference_cents||0),0n),absolute=data.reduce((a,x)=>a+(BigInt(x.difference_cents||0)<0n?-BigInt(x.difference_cents||0):BigInt(x.difference_cents||0)),0n),limits=setting.rows[0]?.setting_value||null;const recurrenceLimit=Number(limits?.recurrence_count||0),absoluteLimit=BigInt(limits?.absolute_sum_cents||0);res.json({period:{from,to},rows:data,summary:{closures_with_difference:data.filter(x=>BigInt(x.difference_cents)!==0n).length,positive_count:positive.length,positive_cents:positive.reduce((a,x)=>a+BigInt(x.difference_cents),0n).toString(),negative_count:negative.length,negative_cents:negative.reduce((a,x)=>a+BigInt(x.difference_cents),0n).toString(),absolute_cents:absolute.toString(),net_cents:net.toString(),opening_breaks:data.filter(x=>x.opening_difference_cents!==null&&BigInt(x.opening_difference_cents)!==0n).length,opening_net_cents:data.reduce((a,x)=>a+BigInt(x.opening_difference_cents||0),0n).toString()},limits,alert:(recurrenceLimit>0&&positive.length+negative.length>=recurrenceLimit)||(absoluteLimit>0n&&absolute>=absoluteLimit),limited:data.length===500});}catch(e){next(e);}});
app.post('/api/settings/cash-discrepancy-alerts',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const count=Number(req.body.recurrence_count),absolute=parseMoney(req.body.absolute_sum);if(!Number.isInteger(count)||count<1||count>500||absolute===null||absolute<0)return fail(res,400,'Defina recorrência entre 1 e 500 fechamentos e uma soma absoluta válida.');const value={recurrence_count:count,absolute_sum_cents:absolute},effective=validDate(req.body.effective_from)?req.body.effective_from:localToday();await inTx(async c=>{await c.query(`INSERT INTO app_settings(id,unit_id,setting_key,setting_value,effective_from,created_by) VALUES($1,$2,'cash_discrepancy_alerts',$3::jsonb,$4,$5) ON CONFLICT(unit_id,setting_key,effective_from) DO UPDATE SET setting_value=EXCLUDED.setting_value,created_by=EXCLUDED.created_by`,[id(),u.id,JSON.stringify(value),effective,req.session.user.id]);await audit(c,req,u.id,'update','setting','cash_discrepancy_alerts',null,{...value,effective_from:effective});});res.json({...value,effective_from:effective});}catch(e){next(e);}});
app.get(['/api/cash/forecast','/api/dashboard/forecast'],allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const month=/^\d{4}-\d{2}$/.test(req.query.month||'')?req.query.month:localToday().slice(0,7);
    const start=month+'-01',startDate=new Date(`${start}T12:00:00Z`),endDate=new Date(Date.UTC(startDate.getUTCFullYear(),startDate.getUTCMonth()+1,0,12)),end=endDate.toISOString().slice(0,10);
    const previousEnd=new Date(Date.parse(start+'T00:00:00Z')-86400000).toISOString().slice(0,10),previousStart=previousEnd.slice(0,7)+'-01';
    const daysInMonth=endDate.getUTCDate(),todayDate=localToday(),elapsed=todayDate<start?0:Math.min(daysInMonth,Math.floor((Date.parse((todayDate>end?end:todayDate)+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/86400000)+1);
    const [currentSales,previousSales,currentPaid,currentOpen,previousPaid]=await Promise.all([
      pool.query("SELECT COALESCE(sum(amount_cents),0)::text value FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $2 AND $3",[u.id,start,todayDate>end?end:todayDate]),
      pool.query("SELECT COALESCE(sum(amount_cents),0)::text value FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $2 AND $3",[u.id,previousStart,previousEnd]),
      pool.query('SELECT COALESCE(sum(amount_cents),0)::text value FROM expense_payments p JOIN expenses e ON e.id=p.expense_id WHERE e.unit_id=$1 AND p.paid_on BETWEEN $2 AND $3',[u.id,start,todayDate>end?end:todayDate]),
      pool.query("SELECT COALESCE(sum(i.amount_cents-i.paid_cents),0)::text value FROM expense_installments i JOIN expenses e ON e.id=i.expense_id WHERE e.unit_id=$1 AND i.due_date BETWEEN $2 AND $3 AND i.paid_cents<i.amount_cents AND e.status='open'",[u.id,start,end]),
      pool.query('SELECT COALESCE(sum(amount_cents),0)::text value FROM expense_payments p JOIN expenses e ON e.id=p.expense_id WHERE e.unit_id=$1 AND p.paid_on BETWEEN $2 AND $3',[u.id,previousStart,previousEnd])
    ]);
    const actualSales=BigInt(currentSales.rows[0].value),projectedSales=elapsed&&todayDate<end?actualSales*BigInt(daysInMonth)/BigInt(elapsed):actualSales;
    const expectedOutflow=BigInt(currentPaid.rows[0].value)+BigInt(currentOpen.rows[0].value),previousRevenue=BigInt(previousSales.rows[0].value),previousOutflow=BigInt(previousPaid.rows[0].value);
    res.json({month,period:{from:start,to:end},previous_period:{from:previousStart,to:previousEnd},elapsed_days:elapsed,days_in_month:daysInMonth,current_sales_cents:actualSales.toString(),projected_sales_cents:projectedSales.toString(),projected_outflow_cents:expectedOutflow.toString(),projected_net_cents:(projectedSales-expectedOutflow).toString(),previous_sales_cents:previousRevenue.toString(),previous_outflow_cents:previousOutflow.toString(),previous_net_cents:(previousRevenue-previousOutflow).toString(),methodology:'Receita projetada pela média diária confirmada no mês; saídas incluem pagamentos já feitos e saldo de parcelas com vencimento no mês. Estimativa gerencial, sujeita aos lançamentos.'});
  }catch(e){next(e);}
});
app.post('/api/cash/open', allow('admin','owner','finance'), async(req,res,next)=>{try{
  const u=await routeUnit(req,res);if(!u)return;const person=await launchResponsible(req,res,u);if(!person)return;
  const b=req.body||{},shift=text(b.shift_name,80),blank=v=>v===undefined||v===null||String(v).trim()==='';
  const rawCounted=!blank(b.counted_amount)?b.counted_amount:!blank(b.opening_amount)?b.opening_amount:null,counted=rawCounted===null?null:parseMoney(rawCounted);
  if(!shift||(rawCounted!==null&&(counted===null||counted<0)))return fail(res,400,'Informe o turno e, se contou a gaveta, um valor contado válido.');
  const seenSystem=blank(b.system_amount)?null:parseMoney(b.system_amount),reason=text(b.reason,300)||null;
  const row=await inTx(async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cash-accumulated:${u.id}`]);
    const current=await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL FOR UPDATE',[u.id]);
    if(current.rowCount)return {error:'Já existe um caixa aberto nesta unidade.'};
    const hand=await cashOnHand(c,u.id),system=BigInt(hand.cents);
    if(seenSystem!==null&&BigInt(seenSystem)!==system)return {status:409,error:`O saldo acumulado mudou para ${moneyText(system)} desde que a tela foi aberta. Confira o valor e abra o caixa de novo.`};
    const recognized=hand.source!=='none'||system!==0n,opening=counted===null?system:BigInt(counted),diff=recognized&&counted!==null?opening-system:0n;
    if(opening<0n)return {status:409,error:'O saldo acumulado do sistema está negativo. Informe o valor contado na gaveta.'};
    let operator=null;
    if(b.operator_id){
      operator=(await c.query('SELECT id,name FROM cash_operators WHERE unit_id=$1 AND id=$2 AND active FOR SHARE',[u.id,b.operator_id])).rows[0];
      if(!operator)return {status:400,error:'Selecione um operador ativo desta unidade.'};
    }
    const sid=id();
    await c.query('INSERT INTO cash_sessions(id,unit_id,shift_name,opening_cents,opened_by,opening_system_cents,opening_counted_cents,opening_difference_cents,opening_reason,operator_id,operator_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[sid,u.id,shift,opening.toString(),req.session.user.id,system.toString(),counted,counted!==null&&recognized?diff.toString():null,diff!==0n?reason:null,operator?.id||null,operator?.name||null]);if(person.name)await c.query('UPDATE cash_sessions SET responsible_name=$1,responsible_role=$2 WHERE id=$3',[person.name,person.job_role,sid]);
    await c.query(`INSERT INTO cash_movements(id,unit_id,session_id,movement_type,amount_cents,category,description,responsible,created_by) VALUES($1,$2,$3,'opening',$4,'Abertura',$5,$6,$7)`,[id(),u.id,sid,opening.toString(),diff!==0n?`Saldo inicial do caixa (contado; sistema ${moneyText(system)})`:'Saldo inicial do caixa',req.session.user.name,req.session.user.id]);
    await audit(c,req,u.id,'open','cash_session',sid,null,{opening_cents:opening.toString(),system_cents:system.toString(),counted_cents:counted,difference_cents:diff.toString(),reason:diff!==0n?reason:null});
    return {id:sid,opening_cents:opening.toString(),system_cents:system.toString(),difference_cents:diff.toString()};
  });
  if(row.error)return fail(res,row.status||409,row.error);
  res.status(201).json(row);
}catch(e){next(e);}});
app.post('/api/cash/movements', allow('admin','owner','finance','operations'), async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const person=await launchResponsible(req,res,u);if(!person)return;const d=req.body;if(person.name)d.responsible=person.name;const gross=parseMoney(d.amount);const type=['inflow','outflow'].includes(d.movement_type)?d.movement_type:null;const occurredOn=validDate(d.occurred_on)?d.occurred_on:null;const methodResult=await pool.query('SELECT id,name,fee_applicable,bank_account_id FROM payment_methods WHERE id=$1 AND unit_id=$2 AND active',[text(d.payment_method,80),u.id]);const method=methodResult.rows[0];const rateText=String(d.fee_percent??'0').trim().replace(',','.');const rate=rateText===''?0:Number(rateText);if(!occurredOn||!type||gross===null||gross<=0||!method||!text(d.description,250)||!text(d.category,100)||!text(d.responsible,160)||!Number.isFinite(rate)||rate<0||rate>100)return fail(res,400,'Informe data, tipo, valor, meio de pagamento, categoria, descrição, responsável e taxa válida entre 0 e 100%.');if(occurredOn>localToday())return fail(res,400,'A data do movimento não pode estar no futuro.');if(rate>0&&(type!=='inflow'||!method.fee_applicable))return fail(res,400,'Taxa da maquininha pode ser informada somente em recebimentos com meio configurado para taxa.');const rateBasis=Math.round(rate*10000);const fee=rateBasis?Number((BigInt(gross)*BigInt(rateBasis)+500000n)/1000000n):0;if(fee>gross)return fail(res,400,'A taxa não pode ser maior que o valor recebido.');const net=gross-fee;if(method.bank_account_id&&type==='inflow'){const acc=(await pool.query('SELECT name,active,opening_date::text od FROM bank_accounts WHERE id=$1 AND unit_id=$2',[method.bank_account_id,u.id])).rows[0];if(!acc||!acc.active)return fail(res,409,`A conta do banco de "${method.name}" está inativa. Escolha outro banco para essa forma de pagamento.`);if(occurredOn<acc.od)return fail(res,409,`A conta ${acc.name} começa em ${acc.od.slice(8,10)}/${acc.od.slice(5,7)}/${acc.od.slice(0,4)}, depois da data deste movimento.`);}const row=await inTx(async c=>{const open=await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id]);if(occurredOn===localToday()&&!open.rowCount)return {error:'Abra um turno antes de movimentar o caixa de hoje.'};const item={id:id(),unit_id:u.id,session_id:occurredOn===localToday()?open.rows[0].id:null,movement_type:type,occurred_at:`${occurredOn}T12:00:00-03:00`,amount_cents:net,gross_amount_cents:gross,fee_percent:rate,fee_cents:fee,category:text(d.category,100),description:text(d.description,250),payment_method:method.name,responsible:text(d.responsible,160),notes:text(d.notes,1000)||null,created_by:req.session.user.id};await c.query(`INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,gross_amount_cents,fee_percent,fee_cents,category,description,payment_method,responsible,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,Object.values(item));if(method.bank_account_id&&type==='inflow'){await c.query('UPDATE cash_movements SET affects_drawer=false WHERE id=$1',[item.id]);item.affects_drawer=false;await app.locals.makeCashReceipt(c,u,req,item,method,occurredOn);}if(person.name)await c.query('UPDATE cash_movements SET responsible_role=$1 WHERE id=$2',[person.job_role,item.id]);const details=cashDetails(d);await saveDetails(c,'cash_movements',u.id,item.id,details);Object.assign(item,details);await audit(c,req,u.id,'create','cash_movement',item.id,null,item);return item;});if(row.error)return fail(res,409,row.error);res.status(201).json(row);}catch(e){next(e);}});
app.get('/api/cash/closings/:id',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const row=await pool.query('SELECT * FROM cash_sessions WHERE id=$1 AND unit_id=$2 AND closed_at IS NOT NULL',[req.params.id,u.id]);if(!row.rowCount)return fail(res,404,'Fechamento não encontrado.');res.json(row.rows[0]);}catch(e){next(e);}});
app.post('/api/cash/close', allow('admin','owner','finance'), async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const breakdown=readCloseTotals(req.body,parseMoney);
if(breakdown.error)return fail(res,400,breakdown.error);
const receiptResult=readCashReceipt(req.body,parseMoney,breakdown);if(receiptResult.error)return fail(res,400,receiptResult.error);
const counted=parseMoney(req.body.counted_amount);if(counted===null||counted<0)return fail(res,400,'Informe o valor contado.');const result=await inTx(async c=>{const sessionRow=await c.query('SELECT * FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id]);if(!sessionRow.rowCount)return {error:'Não há caixa aberto.'};const s=sessionRow.rows[0];if(req.body.session_id!==s.id)return {error:'O turno mudou. Atualize a tela e confira o caixa.'};const totals=await c.query(`SELECT COALESCE(sum(CASE WHEN movement_type IN ('opening','inflow') THEN amount_cents ELSE -amount_cents END),0)::text expected FROM cash_movements WHERE session_id=$1 AND deleted_at IS NULL AND affects_drawer`,[s.id]);const expected=BigInt(totals.rows[0].expected);const diff=BigInt(counted)-expected;if((diff!==0n||breakdown.difference!==0||receiptResult.hasDifference)&&!text(req.body.reason,300))return {error:'Informe a justificativa para a diferença do fechamento.'};await c.query('UPDATE cash_sessions SET closed_at=now(),expected_cents=$1,counted_cents=$2,difference_cents=$3,close_reason=$4,closed_by=$5,sales_cents=$7,cash_cents=$8,credit_cents=$9,debit_cents=$10,postpaid_cents=$11,pix_cents=$12 WHERE id=$6',[expected.toString(),counted,diff.toString(),text(req.body.reason,300)||null,req.session.user.id,s.id,...breakdown.values]);await c.query(`UPDATE cash_sessions SET close_receipt=$1,close_responsible_name=COALESCE($1::jsonb->>'supervisor',close_responsible_name),close_responsible_role=CASE WHEN $1::jsonb IS NOT NULL THEN 'Gerente' ELSE close_responsible_role END WHERE id=$2`,[receiptResult.receipt?JSON.stringify(receiptResult.receipt):null,s.id]);await audit(c,req,u.id,'close','cash_session',s.id,s,{close_receipt:receiptResult.receipt,sales_breakdown:breakdown,expected_cents:expected.toString(),counted_cents:counted,difference_cents:diff.toString(),reason:text(req.body.reason,300)});return {expected_cents:expected.toString(),counted_cents:counted,difference_cents:diff.toString()};});if(result.error)return fail(res,400,result.error);res.json(result);}catch(e){next(e);}});

// Fluxo financeiro: contas bancárias e movimentações entre bancos e caixa da loja.
const bankOperations={deposit:'Depósito do caixa no banco',withdrawal:'Saque do banco para o caixa',transfer:'Transferência entre contas',receipt:'Recebimento no banco',payment:'Pagamento pelo banco',fee:'Tarifa bancária'};
const bankAccountTypes=['checking','savings','digital','other'];
const bankBalanceSql=`(ba.opening_cents+COALESCE(sum(CASE WHEN bm.direction='in' THEN bm.amount_cents ELSE -bm.amount_cents END),0))::text`;
function moneyText(cents){return (Number(cents)/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});}
function addDays(date,days){return new Date(Date.parse(`${date}T12:00:00Z`)+days*86400000).toISOString().slice(0,10);}
async function bankAccountRows(db,unitId){
  const r=await db.query(`SELECT ba.id,ba.name,ba.bank_name,ba.account_type,ba.opening_cents::text opening_cents,ba.opening_date::text opening_date,ba.active,${bankBalanceSql} balance_cents FROM bank_accounts ba LEFT JOIN bank_movements bm ON bm.account_id=ba.id WHERE ba.unit_id=$1 GROUP BY ba.id ORDER BY ba.active DESC,lower(ba.name)`,[unitId]);
  return r.rows;
}
async function bankBalance(db,accountId){
  const r=await db.query(`SELECT ${bankBalanceSql} balance_cents FROM bank_accounts ba LEFT JOIN bank_movements bm ON bm.account_id=ba.id WHERE ba.id=$1 GROUP BY ba.id`,[accountId]);
  return BigInt(r.rows[0].balance_cents);
}
async function sessionExpected(db,sessionId){
  const r=await db.query(`SELECT COALESCE(sum(CASE WHEN movement_type IN ('opening','inflow') THEN amount_cents ELSE -amount_cents END),0)::text amount FROM cash_movements WHERE session_id=$1 AND deleted_at IS NULL AND affects_drawer`,[sessionId]);
  return BigInt(r.rows[0].amount);
}
// Caixa acumulado: turno aberto = esperado do turno; fechado = última contagem + depósitos/saques feitos com o caixa fechado desde então.
async function cashOnHand(db,unitId){
  const open=await db.query('SELECT id,shift_name FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1',[unitId]);
  if(open.rowCount)return {cents:(await sessionExpected(db,open.rows[0].id)).toString(),source:'open',shift_name:open.rows[0].shift_name,carried_cents:'0'};
  const last=await db.query('SELECT counted_cents::text counted_cents,shift_name FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1',[unitId]);
  const carried=BigInt((await db.query(`SELECT COALESCE(sum(CASE WHEN movement_type='inflow' THEN amount_cents ELSE -amount_cents END),0)::text amount FROM cash_movements WHERE unit_id=$1 AND between_sessions AND session_id IS NULL AND deleted_at IS NULL AND affects_drawer AND created_at>COALESCE((SELECT closed_at FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1),'-infinity'::timestamptz)`,[unitId])).rows[0].amount);
  return {cents:(BigInt(last.rowCount?last.rows[0].counted_cents||0:0)+carried).toString(),source:last.rowCount?'closed':'none',shift_name:last.rowCount?last.rows[0].shift_name:null,carried_cents:carried.toString()};
}
app.get('/api/bank/accounts',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;res.json(await bankAccountRows(pool,u.id));}catch(e){next(e);}});
app.post('/api/bank/accounts',allow('admin','owner'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const d=req.body,name=text(d.name,80),type=bankAccountTypes.includes(d.account_type)?d.account_type:null,opening=text(d.opening_balance,30)===''?0:parseMoney(d.opening_balance),openingDate=validDate(d.opening_date)?d.opening_date:localToday();
    if(name.length<2||!type||opening===null||openingDate>localToday())return fail(res,400,'Informe nome, tipo, saldo inicial válido e uma data de saldo que não esteja no futuro.');
    const duplicate=await pool.query('SELECT 1 FROM bank_accounts WHERE unit_id=$1 AND lower(name)=lower($2)',[u.id,name]);
    if(duplicate.rowCount)return fail(res,409,'Já existe uma conta com esse nome.');
    const row={id:id(),unit_id:u.id,name,bank_name:text(d.bank_name,80)||null,account_type:type,opening_cents:opening,opening_date:openingDate,active:true,created_by:req.session.user.id};
    await inTx(async c=>{await c.query('INSERT INTO bank_accounts(id,unit_id,name,bank_name,account_type,opening_cents,opening_date,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[row.id,row.unit_id,row.name,row.bank_name,row.account_type,row.opening_cents,row.opening_date,row.created_by]);await audit(c,req,u.id,'create','bank_account',row.id,null,row);});
    res.status(201).json(row);
  }catch(e){next(e);}
});
app.patch('/api/bank/accounts/:id',allow('admin','owner'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const result=await inTx(async c=>{
      const old=await c.query('SELECT id,name,bank_name,account_type,opening_cents::text opening_cents,opening_date::text opening_date,active FROM bank_accounts WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);
      if(!old.rowCount)return {status:404,error:'Conta não encontrada.'};
      const cur=old.rows[0],b=req.body;
      const name=text(b.name??cur.name,80),bankName=b.bank_name===undefined?cur.bank_name:(text(b.bank_name,80)||null),type=b.account_type===undefined?cur.account_type:b.account_type;
      const active=b.active===undefined?cur.active:['true','on','1'].includes(String(b.active).toLowerCase()),openingDate=b.opening_date===undefined?cur.opening_date:b.opening_date,opening=b.opening_balance===undefined?Number(cur.opening_cents):parseMoney(b.opening_balance);
      if(name.length<2||!bankAccountTypes.includes(type)||opening===null||!validDate(openingDate)||openingDate>localToday())return {status:400,error:'Revise nome, tipo, saldo inicial e data do saldo.'};
      const duplicate=await c.query('SELECT 1 FROM bank_accounts WHERE unit_id=$1 AND lower(name)=lower($2) AND id<>$3',[u.id,name,cur.id]);
      if(duplicate.rowCount)return {status:409,error:'Já existe uma conta com esse nome.'};
      if(openingDate>cur.opening_date){const earlier=await c.query('SELECT 1 FROM bank_movements WHERE account_id=$1 AND occurred_on<$2 LIMIT 1',[cur.id,openingDate]);if(earlier.rowCount)return {status:409,error:'Existem movimentações anteriores a essa data de saldo.'};}
      if(cur.active&&!active){const balance=await bankBalance(c,cur.id)-BigInt(cur.opening_cents)+BigInt(opening);if(balance!==0n)return {status:409,error:`Zere o saldo antes de desativar a conta. Saldo atual: ${moneyText(balance)}.`};const mapped=await c.query('SELECT name FROM payment_methods WHERE bank_account_id=$1 AND active ORDER BY name LIMIT 5',[cur.id]);if(mapped.rowCount)return {status:409,error:`Esta conta recebe ${mapped.rows.map(r=>r.name).join(', ')}. Escolha outro banco para essas formas de pagamento antes de desativar.`};}
      const row={...cur,name,bank_name:bankName,account_type:type,opening_cents:String(opening),opening_date:openingDate,active};
      await c.query('UPDATE bank_accounts SET name=$1,bank_name=$2,account_type=$3,opening_cents=$4,opening_date=$5,active=$6,updated_at=now() WHERE id=$7 AND unit_id=$8',[name,bankName,type,opening,openingDate,active,cur.id,u.id]);
      await audit(c,req,u.id,'update','bank_account',cur.id,cur,row,text(b.reason,300)||null);
      return {row};
    });
    if(result.error)return fail(res,result.status,result.error);
    res.json(result.row);
  }catch(e){next(e);}
});
app.get('/api/bank/flow',allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const todayDate=localToday(),to=validDate(req.query.to)?req.query.to:todayDate,from=validDate(req.query.from)?req.query.from:to.slice(0,7)+'-01',accountId=text(req.query.account_id,80);
    if(from>to)return fail(res,400,'Período inválido.');
    const accounts=await bankAccountRows(pool,u.id);
    if(accountId&&!accounts.some(a=>a.id===accountId))return fail(res,404,'Conta não encontrada.');
    const values=[u.id,from,to],accountFilter=accountId?'AND bm.account_id=$4':'';
    if(accountId)values.push(accountId);
    const [movements,totals,cash,payables]=await Promise.all([
      pool.query(`SELECT bm.id,bm.occurred_on::text occurred_on,bm.account_id,ba.name account_name,bm.direction,bm.kind,bm.amount_cents::text amount_cents,bm.category,bm.description,bm.notes,bm.transfer_id,bm.cash_movement_id,bm.expense_payment_id,bm.reverses_id,bm.reversed_at,bm.reversal_reason,usr.name created_by_name FROM bank_movements bm JOIN bank_accounts ba ON ba.id=bm.account_id LEFT JOIN users usr ON usr.id=bm.created_by WHERE bm.unit_id=$1 AND bm.occurred_on BETWEEN $2 AND $3 ${accountFilter} ORDER BY bm.occurred_on DESC,bm.created_at DESC,bm.id LIMIT 500`,values),
      pool.query(`SELECT COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind='receipt'),0)::text received_cents,COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind IN ('payment','fee')),0)::text spent_cents,COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind='deposit'),0)::text deposited_cents,COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind='withdrawal'),0)::text withdrawn_cents,COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind='transfer' AND bm.direction='out'),0)::text transferred_out_cents,COALESCE(sum(bm.amount_cents) FILTER(WHERE bm.kind='transfer' AND bm.direction='in'),0)::text transferred_in_cents FROM bank_movements bm WHERE bm.unit_id=$1 AND bm.occurred_on BETWEEN $2 AND $3 AND bm.reversed_at IS NULL AND bm.reverses_id IS NULL ${accountFilter}`,values),
      cashOnHand(pool,u.id),
      pool.query(`SELECT COALESCE(sum(i.amount_cents-i.paid_cents) FILTER(WHERE i.due_date<$2),0)::text overdue_cents,COALESCE(sum(i.amount_cents-i.paid_cents) FILTER(WHERE i.due_date BETWEEN $2 AND $3),0)::text due_7_cents,COALESCE(sum(i.amount_cents-i.paid_cents) FILTER(WHERE i.due_date BETWEEN $2 AND $4),0)::text due_30_cents FROM expense_installments i JOIN expenses e ON e.id=i.expense_id WHERE e.unit_id=$1 AND e.status='open' AND i.paid_cents<i.amount_cents`,[u.id,todayDate,addDays(todayDate,7),addDays(todayDate,30)])
    ]);
    const bankTotal=accounts.reduce((sum,a)=>sum+BigInt(a.balance_cents),0n),available=bankTotal+BigInt(cash.cents),pay=payables.rows[0],committed=BigInt(pay.overdue_cents)+BigInt(pay.due_30_cents);
    res.json({period:{from,to},account_id:accountId||null,accounts,cash,bank_total_cents:bankTotal.toString(),available_cents:available.toString(),payables:pay,projected_cents:(available-committed).toString(),totals:totals.rows[0],movements:movements.rows});
  }catch(e){next(e);}
});
app.post('/api/bank/movements',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const d=req.body,operation=text(d.operation,20),amount=parseMoney(d.amount),todayDate=localToday(),occurredOn=validDate(d.occurred_on)?d.occurred_on:todayDate;
    const description=text(d.description,200),category=text(d.category,100)||null,notes=text(d.notes,1000)||null,accountId=text(d.account_id,80),toAccountId=text(d.to_account_id,80);
    if(!bankOperations[operation])return fail(res,400,'Escolha o tipo de movimentação.');
    if(amount===null||amount<=0||!description||!accountId)return fail(res,400,'Informe conta, valor e descrição.');
    if(occurredOn>todayDate)return fail(res,400,'A data do movimento não pode estar no futuro.');
    if(operation==='transfer'&&(!toAccountId||toAccountId===accountId))return fail(res,400,'Escolha duas contas diferentes para a transferência.');
    const involvesCash=operation==='deposit'||operation==='withdrawal';
    if(involvesCash&&occurredOn!==todayDate)return fail(res,400,'Depósitos e saques do caixa são lançados na data de hoje.');
    const result=await inTx(async c=>{
      const wanted=operation==='transfer'?[accountId,toAccountId]:[accountId];
      const found=await c.query('SELECT id,name,active,opening_date::text opening_date FROM bank_accounts WHERE unit_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE',[u.id,wanted]);
      if(found.rowCount!==wanted.length)return {status:404,error:'Conta bancária não encontrada.'};
      if(found.rows.some(a=>!a.active))return {status:409,error:'Conta bancária inativa. Reative a conta antes de movimentar.'};
      if(found.rows.some(a=>occurredOn<a.opening_date))return {status:400,error:'A data não pode ser anterior ao saldo inicial da conta.'};
      const account=found.rows.find(a=>a.id===accountId),target=found.rows.find(a=>a.id===toAccountId);
      if(operation==='withdrawal'||operation==='transfer'){const balance=await bankBalance(c,accountId);if(balance<BigInt(amount))return {status:409,error:`Saldo insuficiente em ${account.name}. Disponível: ${moneyText(balance)}.`};}
      let cashMovementId=null;
      if(involvesCash){
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cash-accumulated:${u.id}`]);
        const open=await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id]),sessionId=open.rowCount?open.rows[0].id:null;
        if(operation==='deposit'){const available=sessionId?await sessionExpected(c,sessionId):BigInt((await cashOnHand(c,u.id)).cents);if(available<BigInt(amount))return {status:409,error:sessionId?`O valor é maior que o saldo esperado em caixa neste turno (${moneyText(available)}).`:`O valor é maior que o saldo acumulado em caixa (${moneyText(available)}).`};}
        cashMovementId=id();
        await c.query(`INSERT INTO cash_movements(id,unit_id,session_id,movement_type,amount_cents,gross_amount_cents,category,description,responsible,notes,created_by,between_sessions) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11)`,[cashMovementId,u.id,sessionId,operation==='deposit'?'outflow':'inflow',amount,operation==='deposit'?'Depósito bancário':'Saque para o caixa',`${operation==='deposit'?'Depósito em':'Saque de'} ${account.name} — ${description}`.slice(0,250),req.session.user.name,notes,req.session.user.id,!sessionId]);
      }
      const groupId=operation==='transfer'?id():null,defaultCategory={deposit:'Depósito do caixa',withdrawal:'Saque para o caixa',transfer:'Transferência entre contas'}[operation]||null;
      const legs=operation==='transfer'?[{account,direction:'out',description:`${description} (para ${target.name})`},{account:target,direction:'in',description:`${description} (de ${account.name})`}]:[{account,direction:operation==='deposit'||operation==='receipt'?'in':'out',description}];
      const created=[];
      for(const leg of legs){
        const row={id:id(),unit_id:u.id,account_id:leg.account.id,occurred_on:occurredOn,direction:leg.direction,kind:operation,amount_cents:amount,category:category||defaultCategory,description:leg.description.slice(0,250),notes,transfer_id:groupId,cash_movement_id:cashMovementId,created_by:req.session.user.id};
        await c.query(`INSERT INTO bank_movements(id,unit_id,account_id,occurred_on,direction,kind,amount_cents,category,description,notes,transfer_id,cash_movement_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,Object.values(row));
        created.push(row);
      }
      await audit(c,req,u.id,'create','bank_movement',created[0].id,null,{operation,movements:created});
      return {created};
    });
    if(result.error)return fail(res,result.status||400,result.error);
    res.status(201).json({ids:result.created.map(x=>x.id)});
  }catch(e){next(e);}
});
app.post('/api/bank/movements/:id/reverse',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const reason=text(req.body.reason,300);if(!reason)return fail(res,400,'Informe o motivo do estorno.');
    const result=await inTx(async c=>{
      const first=await c.query('SELECT * FROM bank_movements WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id]);
      if(!first.rowCount)return {status:404,error:'Movimentação não encontrada.'};
      const group=first.rows[0].transfer_id?(await c.query('SELECT * FROM bank_movements WHERE transfer_id=$1 AND unit_id=$2 ORDER BY id FOR UPDATE',[first.rows[0].transfer_id,u.id])).rows:first.rows;
      if(group.some(m=>m.reverses_id))return {status:409,error:'Esta linha já é um estorno e não pode ser estornada.'};
      if(group.some(m=>m.reversed_at))return {status:409,error:'Esta movimentação já foi estornada.'};
      if(group.some(m=>m.expense_payment_id))return {status:409,error:'Pagamento de despesa feito pelo banco não pode ser estornado por aqui.'};if(group.some(m=>m.kind==='receipt'&&m.cash_movement_id))return {status:409,error:'Este recebimento nasceu de um movimento de caixa. Edite ou exclua o movimento em Caixa da loja.'};
      const accounts=await c.query('SELECT id,active FROM bank_accounts WHERE unit_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE',[u.id,[...new Set(group.map(m=>m.account_id))]]);
      if(accounts.rows.some(a=>!a.active))return {status:409,error:'Conta bancária inativa. Reative a conta antes de estornar.'};
      const cashLinked=group.find(m=>m.cash_movement_id);
      let cashMovementId=null;
      if(cashLinked){
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`cash-accumulated:${u.id}`]);
        const original=await c.query('SELECT movement_type FROM cash_movements WHERE id=$1',[cashLinked.cash_movement_id]);
        const open=await c.query('SELECT id FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1 FOR UPDATE',[u.id]),sessionId=open.rowCount?open.rows[0].id:null;
        const inverse=original.rows[0].movement_type==='outflow'?'inflow':'outflow';
        if(inverse==='outflow'){const available=sessionId?await sessionExpected(c,sessionId):BigInt((await cashOnHand(c,u.id)).cents);if(available<BigInt(cashLinked.amount_cents))return {status:409,error:sessionId?`O valor é maior que o saldo esperado em caixa neste turno (${moneyText(available)}).`:`O valor é maior que o saldo acumulado em caixa (${moneyText(available)}).`};}
        cashMovementId=id();
        await c.query(`INSERT INTO cash_movements(id,unit_id,session_id,movement_type,amount_cents,gross_amount_cents,category,description,responsible,notes,created_by,between_sessions) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11)`,[cashMovementId,u.id,sessionId,inverse,cashLinked.amount_cents,inverse==='inflow'?'Estorno de depósito':'Estorno de saque',`Estorno: ${cashLinked.description}`.slice(0,250),req.session.user.name,reason,req.session.user.id,!sessionId]);
      }
      const newGroup=first.rows[0].transfer_id?id():null,reversals=[];
      for(const m of group){
        const row={id:id(),unit_id:u.id,account_id:m.account_id,occurred_on:localToday(),direction:m.direction==='in'?'out':'in',kind:m.kind,amount_cents:m.amount_cents,category:'Estorno',description:`Estorno: ${m.description}`.slice(0,250),notes:reason,transfer_id:newGroup,cash_movement_id:cashMovementId,reverses_id:m.id,created_by:req.session.user.id};
        await c.query(`INSERT INTO bank_movements(id,unit_id,account_id,occurred_on,direction,kind,amount_cents,category,description,notes,transfer_id,cash_movement_id,reverses_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,Object.values(row));
        await c.query('UPDATE bank_movements SET reversed_at=now(),reversed_by=$1,reversal_reason=$2 WHERE id=$3',[req.session.user.id,reason,m.id]);
        reversals.push(row);
      }
      await audit(c,req,u.id,'reverse','bank_movement',first.rows[0].id,group,reversals,reason);
      return {ids:reversals.map(x=>x.id)};
    });
    if(result.error)return fail(res,result.status||400,result.error);
    res.status(201).json(result);
  }catch(e){next(e);}
});

app.get(['/api/dre','/api/dashboard/result'],allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const month=/^\d{4}-\d{2}$/.test(req.query.month||'')?req.query.month:localToday().slice(0,7);
    const defaultStart=month+'-01',defaultEnd=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
    const start=validDate(req.query.from)?req.query.from:defaultStart,end=validDate(req.query.to)?req.query.to:defaultEnd;
    if(start>end)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');
    const [income,expense]=await Promise.all([
      pool.query("SELECT COALESCE(sum(amount_cents),0)::text amount,count(*)::int entries FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 AND status='confirmed'",[u.id,start,end]),
      pool.query("SELECT CASE WHEN lower(btrim(COALESCE(allocation.business_object,''))) IN ('manutenção','utensílios','investimento') AND c.dre_group='cmv' THEN 'operating' ELSE COALESCE(c.dre_group,'unclassified') END dre_group,COALESCE(sum(allocation.amount_cents),0)::text amount,count(DISTINCT e.id)::int entries FROM expenses e LEFT JOIN categories c ON c.id=e.category_id CROSS JOIN LATERAL (SELECT e.business_object, e.total_cents-COALESCE(e.secondary_business_object_cents,0) amount_cents UNION ALL SELECT e.secondary_business_object,e.secondary_business_object_cents WHERE e.secondary_business_object IS NOT NULL) allocation WHERE e.unit_id=$1 AND e.accrual_date BETWEEN $2 AND $3 AND e.status IN ('open','paid') GROUP BY 1",[u.id,start,end])
    ]);
    const groups=Object.fromEntries(expense.rows.map(x=>[x.dre_group,x]));
    const gross=BigInt(income.rows[0].amount),deductions=BigInt(groups.deduction?.amount||0),net=gross-deductions,sums={};
    for(const group of ['cmv','personnel','operating','administrative','occupancy','financial','other','unclassified'])sums[group]=groups[group]?.amount||'0';
    const expenses=Object.values(sums).reduce((total,value)=>total+BigInt(value),0n);
    const missing=[];if(!Number(income.rows[0].entries))missing.push('faturamento confirmado no período');if(groups.unclassified)missing.push(`${groups.unclassified.entries} despesa(s) sem grupo da DRE`);missing.push('regra de CMV validada pela gestão/contabilidade');
    res.json({unit:u,period:{month:start.slice(0,7)===end.slice(0,7)?start.slice(0,7):null,start,end,state:'aberto'},gross_revenue_cents:gross.toString(),deductions_cents:deductions.toString(),net_revenue_cents:net.toString(),expense_groups:sums,operating_result_cents:(net-expenses).toString(),classified:!groups.unclassified,validation:{state:'not_validated',label:'Resultado parcial · não validado',missing},cmv_rule:'CMV depende de regra configurada e validada; compras não são tratadas automaticamente como consumo.',methodology:'Receita por data de faturamento; despesas por competência (accrual_date). Pagamentos de caixa não são somados novamente na DRE.'});
  }catch(e){next(e);}
});
app.get('/api/reports/sales.csv', async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:'2000-01-01',to=validDate(req.query.to)?req.query.to:'2999-12-31';const r=await pool.query('SELECT sale_date,channel,amount_cents,target_cents,status,notes FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 ORDER BY sale_date',[u.id,from,to]);const csv=['data;canal;valor_centavos;meta_centavos;status;observacoes',...r.rows.map(x=>[x.sale_date,x.channel,x.amount_cents,x.target_cents||'',x.status,x.notes||''].map(v=>`"${String(v).replace(/"/g,'""')}"`).join(';'))].join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="vendas.csv"');res.send('\ufeff'+csv);}catch(e){next(e);}});
app.get('/api/reports/expenses.csv', allow('admin','owner','finance','auditor'), async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT e.supplier,e.document_number,e.issue_date,e.accrual_date,e.due_date,e.description,e.total_cents,e.status,c.name category,e.payment_method,e.responsible_name,e.responsible_role,e.invoice_access_key,(SELECT string_agg(i.due_date::text, ', ' ORDER BY i.installment_number) FROM expense_installments i WHERE i.expense_id=e.id) installment_dates,(SELECT string_agg(p.paid_on::text, ', ' ORDER BY p.paid_on,p.id) FROM expense_payments p WHERE p.expense_id=e.id) paid_dates FROM expenses e LEFT JOIN categories c ON c.id=e.category_id WHERE e.unit_id=$1 ORDER BY e.due_date NULLS LAST`,[u.id]);const csv=['fornecedor;documento;emissao;competencia;vencimento;descricao;valor_centavos;status;categoria;forma_pagamento;responsavel;cargo;chave_nfe;vencimentos_parcelas;datas_pagamento',...r.rows.map(x=>[x.supplier,x.document_number,x.issue_date,x.accrual_date,x.due_date,x.description,x.total_cents,x.status,x.category,x.payment_method,x.responsible_name,x.responsible_role,x.invoice_access_key,x.installment_dates,x.paid_dates].map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(';'))].join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="despesas.csv"');res.send('\ufeff'+csv);}catch(e){next(e);}});

app.get('/api/reports/cash.csv',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT occurred_at,movement_type,category,description,responsible,COALESCE(gross_amount_cents,amount_cents)::text gross_cents,fee_percent::text,fee_cents::text,amount_cents::text net_cents,payment_method FROM cash_movements WHERE unit_id=$1 AND deleted_at IS NULL ORDER BY occurred_at',[u.id]);const csv=['data;tipo;categoria;descricao;responsavel;valor_bruto_centavos;taxa_percentual;taxa_centavos;valor_liquido_centavos;forma_pagamento',...r.rows.map(x=>[x.occurred_at,x.movement_type,x.category,x.description,x.responsible,x.gross_cents,x.fee_percent,x.fee_cents,x.net_cents,x.payment_method].map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(';'))].join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="caixa.csv"');res.send('\ufeff'+csv);}catch(e){next(e);}});
app.get('/api/reports/stock.csv',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT p.name,p.sku,p.base_unit,p.minimum_quantity,l.lot_code,l.supplier,l.received_on,l.expires_on,l.quantity_remaining,l.unit_cost_cents FROM products p LEFT JOIN stock_lots l ON l.product_id=p.id AND l.unit_id=p.unit_id WHERE p.unit_id=$1 AND p.active ORDER BY p.name,l.expires_on NULLS LAST`,[u.id]);const csv=['produto;sku;unidade;minimo;lote;fornecedor;recebido;validade;saldo;custocentavos',...r.rows.map(x=>[x.name,x.sku,x.base_unit,x.minimum_quantity,x.lot_code,x.supplier,x.received_on,x.expires_on,x.quantity_remaining,x.unit_cost_cents].map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(';'))].join('\r\n');res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="estoque.csv"');res.send('\ufeff'+csv);}catch(e){next(e);}});
app.get('/api/reports/dre.csv',allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const month=/^\d{4}-\d{2}$/.test(req.query.month||'')?req.query.month:localToday().slice(0,7);
    const defaultStart=month+'-01',defaultEnd=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0)).toISOString().slice(0,10);
    const from=validDate(req.query.from)?req.query.from:defaultStart,to=validDate(req.query.to)?req.query.to:defaultEnd;
    if(from>to)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');
    const [groups,income]=await Promise.all([
      pool.query("SELECT CASE WHEN lower(btrim(COALESCE(allocation.business_object,''))) IN ('manutenção','utensílios','investimento') AND c.dre_group='cmv' THEN 'operating' ELSE COALESCE(c.dre_group,'unclassified') END grupo,COALESCE(sum(allocation.amount_cents),0)::text valor_centavos,count(DISTINCT e.id)::int lancamentos FROM expenses e LEFT JOIN categories c ON c.id=e.category_id CROSS JOIN LATERAL (SELECT e.business_object, e.total_cents-COALESCE(e.secondary_business_object_cents,0) amount_cents UNION ALL SELECT e.secondary_business_object,e.secondary_business_object_cents WHERE e.secondary_business_object IS NOT NULL) allocation WHERE e.unit_id=$1 AND e.accrual_date BETWEEN $2 AND $3 AND e.status IN ('open','paid') GROUP BY 1 ORDER BY grupo",[u.id,from,to]),
      pool.query("SELECT COALESCE(sum(amount_cents),0)::text revenue FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 AND status='confirmed'",[u.id,from,to])
    ]);
    const lines=['periodo;'+from+';'+to,'receita_bruta_centavos;'+income.rows[0].revenue,'grupo;valor_centavos;lancamentos',...groups.rows.map(row=>[row.grupo,row.valor_centavos,row.lancamentos].join(';'))];
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="dre-'+from+'-'+to+'.csv"');
    res.send('\ufeff'+lines.join('\r\n'));
  }catch(e){next(e);}
});
const reportDefinitions={
  sales:{title:'Faturamento',columns:['data','canal','valor_centavos','meta_centavos','status','observacoes'],sql:`SELECT sale_date::text data,channel canal,amount_cents::text valor_centavos,COALESCE(target_cents,0)::text meta_centavos,status,COALESCE(notes,'') observacoes FROM sales WHERE unit_id=$1`,date:'sale_date',search:['channel','notes'],status:['draft','confirmed','void']},
  breakages:{title:'Quebras diárias',columns:['data','quantidade_kg','custo_kg_centavos','valor_centavos','venda_centavos','percentual_venda','responsavel','observacoes'],sql:`SELECT b.breakage_date::text data,b.quantity_kg::text quantidade_kg,b.unit_cost_cents::text custo_kg_centavos,round(b.quantity_kg*b.unit_cost_cents)::text valor_centavos,COALESCE(s.sales_cents,0)::text venda_centavos,CASE WHEN COALESCE(s.sales_cents,0)>0 THEN round((b.quantity_kg*b.unit_cost_cents)*100/s.sales_cents,2)::text ELSE '' END percentual_venda,COALESCE(b.responsible,'') responsavel,COALESCE(b.notes,'') observacoes FROM breakage_entries b LEFT JOIN (SELECT unit_id,sale_date,sum(amount_cents) sales_cents FROM sales WHERE unit_id=$1 AND status='confirmed' GROUP BY unit_id,sale_date) s ON s.unit_id=b.unit_id AND s.sale_date=b.breakage_date WHERE b.unit_id=$1`,date:'b.breakage_date',search:['b.responsible','b.notes']},
  expenses:{title:'Despesas por competência',columns:['fornecedor','documento','competencia','vencimento','descricao','valor_centavos','status','categoria'],sql:`SELECT e.supplier fornecedor,COALESCE(e.document_number,'') documento,e.accrual_date::text competencia,COALESCE(e.due_date::text,'') vencimento,e.description descricao,e.total_cents::text valor_centavos,e.status,COALESCE(c.name,'Sem categoria') categoria FROM expenses e LEFT JOIN categories c ON c.id=e.category_id WHERE e.unit_id=$1`,date:'e.accrual_date',search:['e.supplier','e.description','e.document_number','c.name'],status:['open','paid','cancelled']},
  cash:{title:'Movimentos de caixa',columns:['data','turno','tipo','categoria','descricao','responsavel','valor_bruto_centavos','taxa_percentual','taxa_centavos','valor_liquido_centavos','forma_pagamento'],sql:`SELECT m.occurred_at::text data,COALESCE(s.shift_name,'') turno,m.movement_type tipo,m.category categoria,m.description descricao,COALESCE(m.responsible,'') responsavel,COALESCE(m.gross_amount_cents,m.amount_cents)::text valor_bruto_centavos,m.fee_percent::text taxa_percentual,m.fee_cents::text taxa_centavos,m.amount_cents::text valor_liquido_centavos,COALESCE(m.payment_method,'') forma_pagamento FROM cash_movements m LEFT JOIN cash_sessions s ON s.id=m.session_id WHERE m.unit_id=$1`,date:'m.occurred_at::date',search:['m.category','m.description','m.responsible','s.shift_name','m.payment_method'],status:['opening','inflow','outflow','reversal']},
  cash_closings:{title:'Fechamentos de caixa',columns:['turno','aberto_em','aberto_por','fechado_em','fechado_por','esperado_centavos','contado_centavos','diferenca_centavos','justificativa','abertura_sistema_centavos','abertura_contada_centavos','quebra_abertura_centavos','justificativa_abertura'],sql:`SELECT s.shift_name turno,s.opened_at::text aberto_em,COALESCE(op.name,'') aberto_por,s.closed_at::text fechado_em,COALESCE(cl.name,'') fechado_por,COALESCE(s.expected_cents,0)::text esperado_centavos,COALESCE(s.counted_cents,0)::text contado_centavos,COALESCE(s.difference_cents,0)::text diferenca_centavos,COALESCE(s.close_reason,'') justificativa,COALESCE(s.opening_system_cents,0)::text abertura_sistema_centavos,COALESCE(s.opening_counted_cents::text,'') abertura_contada_centavos,COALESCE(s.opening_difference_cents,0)::text quebra_abertura_centavos,COALESCE(s.opening_reason,'') justificativa_abertura FROM cash_sessions s LEFT JOIN users op ON op.id=s.opened_by LEFT JOIN users cl ON cl.id=s.closed_by WHERE s.unit_id=$1 AND s.closed_at IS NOT NULL`,date:'s.closed_at::date',search:['s.shift_name','op.name','cl.name','s.close_reason']},
  bank:{title:'Movimentação bancária',columns:['data','conta','tipo','direcao','categoria','descricao','valor_centavos','estornado'],sql:`SELECT bm.occurred_on::text data,ba.name conta,bm.kind tipo,bm.direction direcao,COALESCE(bm.category,'') categoria,bm.description descricao,bm.amount_cents::text valor_centavos,CASE WHEN bm.reversed_at IS NULL THEN 'nao' ELSE 'sim' END estornado FROM bank_movements bm JOIN bank_accounts ba ON ba.id=bm.account_id WHERE bm.unit_id=$1`,date:'bm.occurred_on',search:['bm.description','ba.name','bm.category'],status:[]},
  stock:{title:'Posição de estoque por lote',columns:['produto','sku','unidade','minimo','lote','fornecedor','recebido','validade','saldo','custo_unitario_centavos','documento'],sql:`SELECT p.name produto,COALESCE(p.sku,'') sku,p.base_unit unidade,p.minimum_quantity::text minimo,COALESCE(l.lot_code,'') lote,COALESCE(l.supplier,'') fornecedor,COALESCE(l.received_on::text,'') recebido,COALESCE(l.expires_on::text,'') validade,COALESCE(l.quantity_remaining,0)::text saldo,COALESCE(l.unit_cost_cents,0)::text custo_unitario_centavos,COALESCE(l.source_document,'') documento FROM products p LEFT JOIN stock_lots l ON l.product_id=p.id AND l.unit_id=p.unit_id WHERE p.unit_id=$1 AND p.active`,date:'l.received_on',search:['p.name','p.sku','l.lot_code','l.supplier','l.source_document']},
  stock_moves:{title:'Movimentações de estoque',columns:['data','produto','lote','tipo','quantidade','unidade','motivo','referencia','responsavel'],sql:`SELECT m.created_at::text data,p.name produto,COALESCE(l.lot_code,'') lote,m.movement_type tipo,m.quantity::text quantidade,p.base_unit unidade,COALESCE(m.reason,'') motivo,COALESCE(m.reference,'') referencia,u.name responsavel FROM stock_movements m JOIN products p ON p.id=m.product_id LEFT JOIN stock_lots l ON l.id=m.lot_id LEFT JOIN users u ON u.id=m.created_by WHERE m.unit_id=$1`,date:'m.created_at::date',search:['p.name','l.lot_code','m.movement_type','m.reason','m.reference','u.name'],status:['inbound','outbound','adjustment','waste','courtesy','consumption','reversal']},
  dre:{title:'DRE gerencial · lançamentos de origem',columns:['data','origem','descricao','grupo','valor_centavos','status'],sql:`SELECT * FROM (SELECT sale_date data,'Faturamento' origem,channel descricao,'receita_bruta' grupo,amount_cents::text valor_centavos,status FROM sales WHERE unit_id=$1 AND status='confirmed' UNION ALL SELECT e.accrual_date data,'Despesa' origem,e.description descricao,CASE WHEN lower(btrim(COALESCE(allocation.business_object,''))) IN ('manutenção','utensílios','investimento') AND c.dre_group='cmv' THEN 'operating' ELSE COALESCE(c.dre_group,'unclassified') END grupo,allocation.amount_cents::text valor_centavos,e.status FROM expenses e LEFT JOIN categories c ON c.id=e.category_id CROSS JOIN LATERAL (SELECT e.business_object, e.total_cents-COALESCE(e.secondary_business_object_cents,0) amount_cents UNION ALL SELECT e.secondary_business_object,e.secondary_business_object_cents WHERE e.secondary_business_object IS NOT NULL) allocation WHERE e.unit_id=$1 AND e.status IN ('open','paid')) report WHERE true`,date:'data',search:['origem','descricao','grupo'],status:['confirmed','open','paid']}
};
function reportFilters(input={}){return {from:validDate(input.from)?input.from:null,to:validDate(input.to)?input.to:null,search:text(input.search,120)||'',status:text(input.status,30)||''};}
function reportSql(type,unitId,filters){const def=reportDefinitions[type];if(!def)return null;const values=[unitId],where=[];if(filters.from){values.push(filters.from);where.push(`${def.date}>=$${values.length}`);}if(filters.to){values.push(filters.to);where.push(`${def.date}<=$${values.length}`);}if(filters.status&&def.status?.includes(filters.status)){values.push(filters.status);where.push(`${['cash','stock_moves'].includes(type)?'m.movement_type':'status'}=$${values.length}`);}if(filters.search&&def.search?.length){values.push(`%${filters.search.replace(/[\\%_]/g,'\\$&')}%`);where.push(`(${def.search.map(x=>`${x} ILIKE $${values.length} ESCAPE '\\'`).join(' OR ')})`);}const order=type==='stock'?'produto,validade NULLS LAST,lote':type==='expenses'?'competencia DESC':type==='cash_closings'?'fechado_em DESC':'data DESC';return {def,values,sql:`${def.sql}${where.length?` AND ${where.join(' AND ')}`:''} ORDER BY ${order} LIMIT 5000`};}
function reportCsv(columns,rows){const cell=v=>`"${String(v??'').replace(/"/g,'""')}"`;return '\ufeff'+[columns.join(';'),...rows.map(row=>columns.map(c=>cell(row[c])).join(';'))].join('\r\n');}
app.get('/api/reports/run',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const type=text(req.query.type,20),filters=reportFilters(req.query),query=reportSql(type,u.id,filters);if(!query)return fail(res,400,'Tipo de relatório inválido.');if(filters.from&&filters.to&&filters.from>filters.to)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');if(['expenses','cash','cash_closings','bank','dre','breakages'].includes(type)&&!req.can('reports.view'))return fail(res,403,'Seu perfil não pode consultar este relatório.');const r=await pool.query(query.sql,query.values);res.json({type,title:query.def.title,columns:query.def.columns,filters,rows:r.rows,limited:r.rowCount===5000});}catch(e){next(e);}});
app.get('/api/reports/run.csv',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const type=text(req.query.type,20),filters=reportFilters(req.query),query=reportSql(type,u.id,filters);if(!query)return fail(res,400,'Tipo de relatório inválido.');if(filters.from&&filters.to&&filters.from>filters.to)return fail(res,400,'A data inicial deve ser anterior ou igual à data final.');if(['expenses','cash','cash_closings','bank','dre','breakages'].includes(type)&&!req.can('reports.view'))return fail(res,403,'Seu perfil não pode exportar este relatório.');const r=await pool.query(query.sql,query.values);res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="${type}-villa-cruz.csv"`);res.send(reportCsv(query.def.columns,r.rows));}catch(e){next(e);}});
app.get('/api/budgets',allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const month=/^\d{4}-\d{2}$/.test(req.query.month||'')?req.query.month:localToday().slice(0,7),start=month+'-01',end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0,12)).toISOString().slice(0,10);
    const result=await pool.query(`SELECT c.id category_id,c.name category_name,COALESCE(b.planned_cents,0)::text planned_cents,COALESCE(sum(e.total_cents),0)::text actual_cents FROM categories c LEFT JOIN budget_plans b ON b.category_id=c.id AND b.unit_id=c.unit_id AND b.month_start=$2::date LEFT JOIN expenses e ON e.category_id=c.id AND e.unit_id=c.unit_id AND e.accrual_date BETWEEN $2 AND $3 AND e.status IN ('open','paid') WHERE c.unit_id=$1 AND c.kind='expense' AND c.active GROUP BY c.id,c.name,b.planned_cents ORDER BY c.name`,[u.id,start,end]);res.json({month,period:{from:start,to:end},rows:result.rows});
  }catch(e){next(e);}
});
app.post('/api/budgets',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const month=text(req.body.month,7),start=/^\d{4}-\d{2}$/.test(month)?month+'-01':null,items=Array.isArray(req.body.items)?req.body.items:[];if(!start||items.length>200)return fail(res,400,'Informe um mês válido e até 200 categorias.');
    const result=await inTx(async c=>{const saved=[];for(const item of items){const categoryId=text(item.category_id,100),amount=parseMoney(item.planned);if(!categoryId||amount===null||amount<0)return {error:'Informe valores planejados válidos.'};const category=await c.query("SELECT id,name FROM categories WHERE id=$1 AND unit_id=$2 AND kind='expense' AND active",[categoryId,u.id]);if(!category.rowCount)return {error:'Uma categoria não pertence a esta unidade.'};const row=await c.query(`INSERT INTO budget_plans(id,unit_id,month_start,category_id,planned_cents,created_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(unit_id,month_start,category_id) DO UPDATE SET planned_cents=EXCLUDED.planned_cents,updated_at=now() RETURNING *`,[id(),u.id,start,categoryId,amount,req.session.user.id]);await audit(c,req,u.id,'set','budget_plan',row.rows[0].id,null,{month:start,category:category.rows[0].name,planned_cents:amount});saved.push(row.rows[0]);}return {saved};});if(result.error)return fail(res,400,result.error);res.json({month,saved:result.saved.length});
  }catch(e){next(e);}
});
app.get('/api/period-closures',allow('admin','owner','finance','auditor'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const month=/^\d{4}-\d{2}$/.test(req.query.month||'')?req.query.month:localToday().slice(0,7),start=month+'-01',end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0,12)).toISOString().slice(0,10);
    const [closure,sales,unclassified,openCash]=await Promise.all([pool.query('SELECT pc.*,u.name closed_by_name,ru.name reopened_by_name FROM period_closures pc LEFT JOIN users u ON u.id=pc.closed_by LEFT JOIN users ru ON ru.id=pc.reopened_by WHERE pc.unit_id=$1 AND pc.month_start=$2',[u.id,start]),pool.query("SELECT count(*)::int count FROM sales WHERE unit_id=$1 AND sale_date BETWEEN $2 AND $3 AND status='confirmed'",[u.id,start,end]),pool.query("SELECT count(*)::int count FROM expenses WHERE unit_id=$1 AND accrual_date BETWEEN $2 AND $3 AND status IN ('open','paid') AND category_id IS NULL",[u.id,start,end]),pool.query('SELECT count(*)::int count FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL',[u.id])]);
    res.json({month,period:{from:start,to:end},closure:closure.rows[0]||null,checks:closure.rows[0]?.checklist||{},stats:{sales:Number(sales.rows[0].count),unclassified_expenses:Number(unclassified.rows[0].count),open_cash_sessions:Number(openCash.rows[0].count)}});
  }catch(e){next(e);}
});
app.post('/api/period-closures',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const month=text(req.body.month,7),start=/^\d{4}-\d{2}$/.test(month)?month+'-01':null,checks=req.body.checks||{},required=['sales_reviewed','expenses_reviewed','cash_reviewed','reports_reviewed'];if(!start||!required.every(key=>checks[key]===true))return fail(res,400,'Confirme todas as etapas da conferência mensal antes de fechar.');
    const end=new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5,7)),0,12)).toISOString().slice(0,10);if(end>=localToday())return fail(res,400,'O fechamento mensal fica disponível depois do último dia do período.');const blockers=await pool.query("SELECT (SELECT count(*) FROM expenses WHERE unit_id=$1 AND accrual_date BETWEEN $2 AND $3 AND status IN ('open','paid') AND category_id IS NULL)::int unclassified,(SELECT count(*) FROM cash_sessions WHERE unit_id=$1 AND closed_at IS NULL)::int open_cash",[u.id,start,end]);if(blockers.rows[0].unclassified)return fail(res,409,'Classifique todas as despesas do período antes de fechar.');if(blockers.rows[0].open_cash)return fail(res,409,'Feche o turno de caixa aberto antes de fechar o mês.');
    const result=await inTx(async c=>{const saved=await c.query(`INSERT INTO period_closures(id,unit_id,month_start,status,checklist,closed_by,closed_at,reopened_by,reopened_at,reopen_reason) VALUES($1,$2,$3,'closed',$4::jsonb,$5,now(),NULL,NULL,NULL) ON CONFLICT(unit_id,month_start) DO UPDATE SET status='closed',checklist=EXCLUDED.checklist,closed_by=EXCLUDED.closed_by,closed_at=now(),reopened_by=NULL,reopened_at=NULL,reopen_reason=NULL,updated_at=now() RETURNING *`,[id(),u.id,start,JSON.stringify(checks),req.session.user.id]);await audit(c,req,u.id,'close','period',start,null,{month,checks,closed_by:req.session.user.id});return saved.rows[0];});res.status(201).json(result);
  }catch(e){next(e);}
});
app.post('/api/period-closures/:month/reopen',allow('admin','owner'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const month=/^\d{4}-\d{2}$/.test(req.params.month)?req.params.month:null,reason=text(req.body.reason,500);if(!month||reason.length<8)return fail(res,400,'Informe uma justificativa com pelo menos 8 caracteres para reabrir o período.');const start=month+'-01';
    const result=await inTx(async c=>{const old=await c.query("SELECT * FROM period_closures WHERE unit_id=$1 AND month_start=$2 AND status='closed' FOR UPDATE",[u.id,start]);if(!old.rowCount)return null;const updated=await c.query("UPDATE period_closures SET status='open',reopened_by=$1,reopened_at=now(),reopen_reason=$2,updated_at=now() WHERE id=$3 RETURNING *",[req.session.user.id,reason,old.rows[0].id]);await audit(c,req,u.id,'reopen','period',start,old.rows[0],updated.rows[0],reason);return updated.rows[0];});if(!result)return fail(res,404,'Não existe um fechamento ativo para este mês.');res.json(result);
  }catch(e){next(e);}
});
app.get('/api/reports/saved',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT * FROM saved_reports WHERE unit_id=$1 AND (owner_id=$2 OR $3=true) ORDER BY name',[u.id,req.session.user.id,req.session.user.role==='admin']);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/reports/saved',allow('admin','owner','finance','operations'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const name=text(req.body.name,100),type=['sales','expenses','cash','cash_closings','bank','dre','stock','stock_moves'].includes(req.body.report_type)?req.body.report_type:null;if(!name||!type)return fail(res,400,'Informe nome e tipo de relatório.');const row={id:id(),unit_id:u.id,owner_id:req.session.user.id,name,report_type:type,filters:req.body.filters&&typeof req.body.filters==='object'?req.body.filters:{}};await pool.query('INSERT INTO saved_reports(id,unit_id,owner_id,name,report_type,filters) VALUES($1,$2,$3,$4,$5,$6)',Object.values(row));await audit(pool,req,u.id,'create','saved_report',row.id,null,row);res.status(201).json(row);}catch(e){next(e);}});

app.get('/api/audit',allow('admin','owner','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const values=[u.id],where=['a.unit_id=$1'];for(const [key,expr,max] of [['action','a.action',40],['entity_type','a.entity_type',60],['entity_id','a.entity_id',100],['caminho','a.ui_path',100]]){const value=text(req.query[key],max);if(value){values.push(`%${value.replace(/[\\%_]/g,'\\$&')}%`);where.push(`${expr} ILIKE $${values.length} ESCAPE '\\'`);}}const from=validDate(req.query.from)?req.query.from:null,to=validDate(req.query.to)?req.query.to:null;if(from){values.push(from);where.push(`a.created_at >= $${values.length}::date`);}if(to){values.push(to);where.push(`a.created_at < ($${values.length}::date + interval '1 day')`);}const actor=text(req.query.user_id,100);if(actor){values.push(actor);where.push(`a.user_id=$${values.length}`);}const r=await pool.query(`SELECT a.id,a.action,a.entity_type,a.entity_id,a.reason,a.before_data,a.after_data,a.created_at,a.ui_path,u.name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT 500`,values);res.json(r.rows);}catch(e){next(e);}});
app.get('/api/audit/users',allow('admin','owner','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT x.id,x.name FROM users x JOIN user_units uu ON uu.user_id=x.id WHERE uu.unit_id=$1 ORDER BY x.name',[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.get('/api/products/audit',allow('admin','owner','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT p.id,p.name,p.sku,p.created_at,p.updated_at,creator.name created_by_name,last_change.user_name updated_by_name,last_change.created_at changed_at,last_change.before_data,last_change.after_data FROM products p LEFT JOIN users creator ON creator.id=p.created_by LEFT JOIN LATERAL(SELECT a.created_at,a.before_data,a.after_data,actor.name user_name FROM audit_log a LEFT JOIN users actor ON actor.id=a.user_id WHERE a.unit_id=p.unit_id AND a.entity_type='product' AND a.entity_id=p.id AND a.action='update' ORDER BY a.created_at DESC LIMIT 1) last_change ON true WHERE p.unit_id=$1 ORDER BY COALESCE(last_change.created_at,p.created_at) DESC LIMIT 300`,[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.get('/api/admin/users',allow('admin'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT u.id,u.name,u.email,u.role,u.active,u.must_change_password,u.created_at,u.permissions FROM users u JOIN user_units uu ON uu.user_id=u.id WHERE uu.unit_id=$1 AND u.deleted_at IS NULL ORDER BY u.name`,[u.id]);res.json(r.rows.map(user=>({...user,effective_permissions:[...permissions.effectivePermissions(user.role,user.permissions)]})));}catch(e){next(e);}});
app.post('/api/admin/users/:id/password-link',allow('admin'),async(req,res,next)=>{
  try {
    const unit=await routeUnit(req,res);
    if(!unit)return;
    const result=await inTx(async c=>{
      const target=(await c.query(
        'SELECT x.id,x.name,x.email,x.active FROM users x JOIN user_units uu ON uu.user_id=x.id WHERE x.id=$1 AND uu.unit_id=$2 AND x.deleted_at IS NULL FOR UPDATE OF x',
        [req.params.id,unit.id]
      )).rows[0];
      if(!target)return {status:404,error:'Usuário não encontrado nesta unidade.'};
      if(!target.active)return {status:409,error:'Reative o acesso do usuário antes de gerar o link.'};
      const token=crypto.randomBytes(32).toString('base64url');
      const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
      await c.query('UPDATE password_reset_tokens SET expires_at=clock_timestamp() WHERE user_id=$1 AND used_at IS NULL AND expires_at>clock_timestamp()',[target.id]);
      const {renew_after}=(await c.query(
        "INSERT INTO password_reset_tokens(id,user_id,token_hash,expires_at,created_by) VALUES($1,$2,$3,'infinity'::timestamptz,$4) RETURNING expires_at, clock_timestamp()+interval '30 minutes' AS renew_after",
        [id(),target.id,tokenHash,req.session.user.id]
      )).rows[0];
      await audit(c,req,unit.id,'create','user_password_link',target.id,null,{expires_at:null,renew_after});
      return {link:`/?password_token=${encodeURIComponent(token)}`,expires_at:null,renew_after,user:{name:target.name,email:target.email}};
    });
    if(result.error)return fail(res,result.status,result.error);
    res.set('Cache-Control','no-store').status(201).json(result);
  }catch(e){next(e);}
});
app.post('/api/admin/users',allow('admin'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const d=req.body;const email=text(d.email,254).toLowerCase(),name=text(d.name,120),role=roles.includes(d.role)?d.role:null,password=String(d.password||'');if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||!name||!role||password.length<12||Buffer.byteLength(password,'utf8')>72)return fail(res,400,'Informe nome, e-mail válido, perfil e senha temporária com pelo menos 12 caracteres e até 72 bytes em UTF-8.');const hash=await bcrypt.hash(password,12);const user={id:id(),name,email,hash,role},perms=role==='admin'?null:permissions.normalizePermissions(d.permissions,role);await inTx(async c=>{await c.query('INSERT INTO users(id,name,email,password_hash,role,must_change_password,permissions) VALUES($1,$2,$3,$4,$5,true,$6::jsonb)',[...Object.values(user),perms===null?null:JSON.stringify(perms)]);await c.query('INSERT INTO user_units(user_id,unit_id) VALUES($1,$2)',[user.id,u.id]);await audit(c,req,u.id,'create','user',user.id,null,{name,email,role,permissions:perms,must_change_password:true});});res.status(201).json({id:user.id,name,email,role,must_change_password:true});}catch(e){if(e.code==='23505')return fail(res,409,'Já existe usuário com este e-mail.');next(e);}});
app.patch('/api/admin/users/:id/active',allow('admin'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const active=['true','on','1'].includes(String(req.body.active).toLowerCase());const result=await inTx(async c=>{const old=await c.query('SELECT x.id,x.name,x.email,x.role,x.active FROM users x JOIN user_units uu ON uu.user_id=x.id WHERE x.id=$1 AND uu.unit_id=$2 AND x.deleted_at IS NULL FOR UPDATE OF x',[req.params.id,u.id]);if(!old.rowCount)return null;if(!active&&old.rows[0].role==='admin'){await c.query('SELECT b.id FROM business_units b JOIN user_units uu ON uu.unit_id=b.id WHERE uu.user_id=$1 ORDER BY b.id FOR UPDATE OF b',[req.params.id]);const otherUnits=await c.query("SELECT uu.unit_id FROM user_units uu WHERE uu.user_id=$1 AND NOT EXISTS (SELECT 1 FROM users x JOIN user_units ux ON ux.user_id=x.id WHERE ux.unit_id=uu.unit_id AND x.role='admin' AND x.active AND x.id<>$1)",[req.params.id]);if(otherUnits.rowCount)return {error:'Este usuário é o último administrador ativo de uma ou mais unidades.'};}const updated=await c.query('UPDATE users SET active=$1,updated_at=now() WHERE id=$2 RETURNING id,name,email,role,active',[active,req.params.id]);if(!active){await c.query('UPDATE password_reset_tokens SET expires_at=clock_timestamp() WHERE user_id=$1 AND used_at IS NULL AND expires_at>clock_timestamp()',[req.params.id]);await c.query("DELETE FROM app_sessions WHERE sess->'user'->>'id'=$1",[req.params.id]);}await audit(c,req,u.id,active?'activate':'deactivate','user',req.params.id,old.rows[0],updated.rows[0],text(req.body.reason,300)||null);return updated.rows[0];});if(!result)return fail(res,404,'Usuário não encontrado nesta unidade.');if(result.error)return fail(res,409,result.error);res.json(result);}catch(e){next(e);}});

app.get('/api/admin/permissions', allow('admin'), (req, res) => res.json(permissions.catalog()));
app.patch('/api/admin/users/:id', allow('admin'), async (req, res, next) => {
  try {
    const u = await routeUnit(req, res); if (!u) return;
    const d = req.body || {}, name = d.name === undefined ? null : text(d.name, 120), role = d.role === undefined ? null : (roles.includes(d.role) ? d.role : 'invalid');
    const email = d.email === undefined ? null : text(d.email, 254).toLowerCase();
    if (name === '' || role === 'invalid') return fail(res, 400, 'Informe um nome e um perfil válidos.');
    if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Informe um e-mail válido.');
    const result = await inTx(async c => {
      const old = await c.query('SELECT x.id,x.name,x.email,x.role,x.active,x.permissions FROM users x JOIN user_units uu ON uu.user_id=x.id WHERE x.id=$1 AND uu.unit_id=$2 AND x.deleted_at IS NULL FOR UPDATE OF x', [req.params.id, u.id]);
      if (!old.rowCount) return null;
      const before = old.rows[0], newRole = role || before.role;
      if (email !== null && email !== before.email) {
        const taken = await c.query('SELECT 1 FROM users WHERE lower(email)=$1 AND id<>$2 LIMIT 1', [email, before.id]);
        if (taken.rowCount) return { error: 'Já existe usuário com este e-mail.' };
      }
      if (before.id === req.session.user.id && ((role && role !== before.role) || d.permissions !== undefined)) return { error: 'Você não pode alterar o próprio perfil ou as próprias permissões. Peça a outro administrador.' };
      if (before.role === 'admin' && newRole !== 'admin') {
        const others = await c.query("SELECT 1 FROM users x JOIN user_units ux ON ux.user_id=x.id WHERE ux.unit_id=$1 AND x.role='admin' AND x.active AND x.id<>$2 LIMIT 1", [u.id, before.id]);
        if (!others.rowCount) return { error: 'Este usuário é o último administrador ativo da unidade.' };
      }
      const perms = newRole === 'admin' ? null : d.permissions !== undefined ? permissions.normalizePermissions(d.permissions, newRole) : (newRole !== before.role ? null : before.permissions);
      const updated = await c.query('UPDATE users SET name=COALESCE($1,name),email=COALESCE($5,email),role=$2,permissions=$3::jsonb,updated_at=now() WHERE id=$4 RETURNING id,name,email,role,active,permissions', [name, newRole, perms === null ? null : JSON.stringify(perms), before.id, email]);
      await audit(c, req, u.id, 'update', 'user', before.id, before, updated.rows[0], text(d.reason, 300) || null);
      return updated.rows[0];
    });
    if (!result) return fail(res, 404, 'Usuário não encontrado nesta unidade.');
    if (result.error) return fail(res, 409, result.error);
    res.json(result);
  } catch (e) { if (e.code === '23505') return fail(res, 409, 'Já existe usuário com este e-mail.'); next(e); }
});
// Exclusão de usuário: sem histórico, o cadastro é apagado; com histórico, fica arquivado (fora da lista,
// sem acesso e com o e-mail liberado) para que lançamentos e auditoria continuem apontando para ele.
app.delete('/api/admin/users/:id', allow('admin'), async (req, res, next) => {
  try {
    const u = await routeUnit(req, res); if (!u) return;
    if (req.params.id === req.session.user.id) return fail(res, 409, 'Você não pode excluir o próprio usuário. Peça a outro administrador.');
    const result = await inTx(async c => {
      const old = await c.query('SELECT x.id,x.name,x.email,x.role,x.active,x.permissions FROM users x JOIN user_units uu ON uu.user_id=x.id WHERE x.id=$1 AND uu.unit_id=$2 AND x.deleted_at IS NULL FOR UPDATE OF x', [req.params.id, u.id]);
      if (!old.rowCount) return null;
      const before = old.rows[0];
      if (before.role === 'admin' && before.active) {
        await c.query('SELECT b.id FROM business_units b JOIN user_units uu ON uu.unit_id=b.id WHERE uu.user_id=$1 ORDER BY b.id FOR UPDATE OF b', [before.id]);
        const orphan = await c.query("SELECT uu.unit_id FROM user_units uu WHERE uu.user_id=$1 AND NOT EXISTS (SELECT 1 FROM users x JOIN user_units ux ON ux.user_id=x.id WHERE ux.unit_id=uu.unit_id AND x.role='admin' AND x.active AND x.deleted_at IS NULL AND x.id<>$1)", [before.id]);
        if (orphan.rowCount) return { error: 'Este usuário é o último administrador ativo de uma ou mais unidades.' };
      }
      await c.query("DELETE FROM app_sessions WHERE sess->'user'->>'id'=$1", [before.id]);
      await c.query('SAVEPOINT remove_user');
      let mode = 'deleted';
      try {
        await c.query('DELETE FROM user_units WHERE user_id=$1', [before.id]);
        await c.query('DELETE FROM users WHERE id=$1', [before.id]);
      } catch (e) {
        if (e.code !== '23503') throw e;
        await c.query('ROLLBACK TO SAVEPOINT remove_user');
        mode = 'archived';
        await c.query('UPDATE users SET active=false,deleted_at=now(),email=$2,updated_at=now() WHERE id=$1', [before.id, `excluido-${before.id}@usuario-removido.invalid`]);
      }
      await c.query('RELEASE SAVEPOINT remove_user');
      await audit(c, req, u.id, 'delete', 'user', before.id, before, { removed: mode }, text(req.body?.reason, 300) || null);
      return { id: before.id, removed: mode };
    });
    if (!result) return fail(res, 404, 'Usuário não encontrado nesta unidade.');
    if (result.error) return fail(res, 409, result.error);
    res.json(result);
  } catch (e) { next(e); }
});
app.get('/api/settings',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT setting_key,setting_value,effective_from FROM app_settings WHERE unit_id=$1 ORDER BY effective_from DESC`,[u.id]);const result={};for(const row of r.rows)if(!(row.setting_key in result))result[row.setting_key]={value:row.setting_value,effective_from:row.effective_from};res.json(result);}catch(e){next(e);}});
app.post('/api/settings',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const target=parseMoney(req.body.purchase_target_percent);if(target===null||target<0||target>10000)return fail(res,400,'A meta percentual deve estar entre 0% e 100%.');const effective=validDate(req.body.effective_from)?req.body.effective_from:localToday();const setting={id:id(),unit_id:u.id,setting_key:'purchase_target_percent',setting_value:JSON.stringify(target/100),effective_from:effective,created_by:req.session.user.id};await pool.query(`INSERT INTO app_settings(id,unit_id,setting_key,setting_value,effective_from,created_by) VALUES($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT(unit_id,setting_key,effective_from) DO UPDATE SET setting_value=EXCLUDED.setting_value,created_by=EXCLUDED.created_by`,Object.values(setting));await audit(pool,req,u.id,'update','setting',setting.id,null,{purchase_target_percent:target/100,effective_from:effective});res.json({purchase_target_percent:target/100,effective_from:effective});}catch(e){next(e);}});
const supplierFormFieldVisibilityKeys=['legal_name','trade_name','business_status','main_activity','activity_code','legal_nature','company_size','share_capital','registered_on','email','phone','reference_contact_name','reference_contact_role','reference_contact_phone','reference_contact_email','postal_code','state','street','number','complement','district','city','notes'];
app.post('/api/settings/supplier-form-fields',allow('admin','owner'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;
    const fields=req.body?.fields;
    if(!fields||typeof fields!=='object'||Array.isArray(fields)||Object.keys(fields).length!==supplierFormFieldVisibilityKeys.length||Object.keys(fields).some(key=>!supplierFormFieldVisibilityKeys.includes(key))||supplierFormFieldVisibilityKeys.some(key=>typeof fields[key]!=='boolean'))return fail(res,400,'Envie a configuração completa dos campos do fornecedor.');
    const effective=localToday();let settingId=id(),before=null;
    await inTx(async c=>{
      const existing=await c.query('SELECT id,setting_value FROM app_settings WHERE unit_id=$1 AND setting_key=$2 AND effective_from=$3',[u.id,'supplier_form_fields',effective]);
      if(existing.rowCount){settingId=existing.rows[0].id;before=existing.rows[0].setting_value;}
      await c.query(`INSERT INTO app_settings(id,unit_id,setting_key,setting_value,effective_from,created_by) VALUES($1,$2,'supplier_form_fields',$3::jsonb,$4,$5) ON CONFLICT(unit_id,setting_key,effective_from) DO UPDATE SET setting_value=EXCLUDED.setting_value,created_by=EXCLUDED.created_by`,[settingId,u.id,JSON.stringify(fields),effective,req.session.user.id]);
      await audit(c,req,u.id,'update','setting',settingId,before,{supplier_form_fields:fields,effective_from:effective});
    });
    res.json({supplier_form_fields:fields,effective_from:effective});
  }catch(e){next(e);}
});
app.post('/api/settings/login-logo',allow('admin','owner'),receiveLoginLogo,async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;if(!req.file)return fail(res,400,'Escolha uma imagem para a logo.');const mimeType=detectLoginLogoType(req.file.buffer),extension=loginLogoTypes[mimeType];if(!mimeType)return fail(res,415,'Envie uma imagem PNG, JPG ou WEBP válida.');const directory=brandingDir(),previous=await readLoginLogo(),fileName=`login-logo-${id()}.${extension}`,filePath=path.join(directory,fileName),metadataPath=path.join(directory,'login-logo.json'),tempMetadataPath=path.join(directory,`login-logo-${id()}.tmp`);await fs.mkdir(directory,{recursive:true});await fs.writeFile(filePath,req.file.buffer,{flag:'wx'});await fs.writeFile(tempMetadataPath,JSON.stringify({file_name:fileName,mime_type:mimeType}),{flag:'wx'});await fs.rename(tempMetadataPath,metadataPath);await audit(pool,req,u.id,'update','branding','login-logo',previous?{mime_type:previous.mime_type}:null,{mime_type:mimeType,size_bytes:req.file.size});if(previous)await fs.unlink(previous.file_path).catch(()=>{});res.json({ok:true,mime_type:mimeType});}catch(e){next(e);}});
app.delete('/api/settings/login-logo',allow('admin','owner'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const previous=await readLoginLogo();await fs.unlink(path.join(brandingDir(),'login-logo.json')).catch(e=>{if(e.code!=='ENOENT')throw e;});if(previous)await fs.unlink(previous.file_path).catch(()=>{});if(previous)await audit(pool,req,u.id,'delete','branding','login-logo',{mime_type:previous.mime_type},null);res.json({ok:true,custom:false});}catch(e){next(e);}});

app.post('/api/import/preview',allow('admin','owner','finance'),upload.single('file'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;if(!req.file)return fail(res,400,'Escolha uma planilha XLSX.');if(!req.file.originalname.toLowerCase().endsWith('.xlsx'))return fail(res,400,'Somente arquivos .xlsx são aceitos nesta versão.');const kind=['sales','expenses','products'].includes(req.body.import_type)?req.body.import_type:null;if(!kind)return fail(res,400,'Escolha o tipo de importação.');const wb=new ExcelJS.Workbook();await wb.xlsx.load(req.file.buffer);if(!wb.worksheets.length)return fail(res,400,'A planilha não contém abas.');const requestedSheet=text(req.body.sheet_name,120),requested=wb.getWorksheet(requestedSheet),sheet=requested||wb.worksheets[0],sheetName=sheet.name; if(sheet.rowCount>10001)return fail(res,413,'A aba excede o limite de 10.000 linhas.');const headers=sheet.getRow(1).values.slice(1).map((_,i)=>text(sheet.getRow(1).getCell(i+1).text,200));const mappedHeaders=headers.map((h,i)=>h||`Coluna ${i+1}`);const rows=[];for(let n=2;n<=sheet.rowCount;n++){const row={};let hasData=false;for(let i=0;i<mappedHeaders.length;i++){const value=sheet.getRow(n).getCell(i+1).text;row[mappedHeaders[i]]=value===''?null:value;if(value!=='')hasData=true;}if(hasData)rows.push(row);}if(!mappedHeaders.length||!rows.length)return fail(res,400,`A aba "${sheetName}" precisa ter cabeçalho na primeira linha e dados abaixo para pré-visualizar.`);const batch={id:id(),unit_id:u.id,user_id:req.session.user.id,source_name:path.basename(req.file.originalname).slice(0,200),sheet_name:sheetName,import_type:kind,headers:JSON.stringify(mappedHeaders),rows_data:JSON.stringify(rows)};await pool.query(`INSERT INTO import_batches(id,unit_id,user_id,source_name,sheet_name,import_type,headers,rows_data) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,Object.values(batch));await audit(pool,req,u.id,'preview','import_batch',batch.id,null,{source_name:batch.source_name,sheet:sheetName,requested_sheet:requestedSheet||null,kind,rows:rows.length});res.status(201).json({id:batch.id,source_name:batch.source_name,sheet:sheetName,kind,headers:mappedHeaders,rows:rows.slice(0,15),total_rows:rows.length,sheet_fallback:Boolean(requestedSheet&&!requested)});}catch(e){if(e instanceof multer.MulterError)return fail(res,413,'Arquivo muito grande.');next(e);}});
require('./entries')(app, { expenseCategorySplit, validExpenseBuyer, pool, routeUnit, inTx, audit, fail, text, parseMoney, validDate, localToday, periodIsClosed, id, paymentMethodLabel });
// Carga das planilhas históricas (caixa, notas fiscais, CMV e DRE). Registradas antes de /api/import/:id/* para não casarem com :id.
const legacySettlements = ['past_paid', 'all_open', 'all_paid'];
async function legacyLoad(req, res) {
  const u = await routeUnit(req, res); if (!u) return null;
  const files = (req.files || []).filter(f => f.originalname.toLowerCase().endsWith('.xlsx'));
  if (!files.length) { fail(res, 400, 'Escolha ao menos uma planilha XLSX.'); return null; }
  const plan = await parseLegacyWorkbooks(files.map(f => ({ name: path.basename(f.originalname).slice(0, 200), buffer: f.buffer })));
  if (!plan.files.length) { fail(res, 400, 'Não reconheci aba de caixa, notas fiscais, CMV ou DRE nesses arquivos.'); return null; }
  return { u, plan };
}
// Remove do plano o que já está no sistema (mesma chave de origem, mesma nota ou dia com faturamento lançado à mão).
async function legacyFresh(c, unitId, plan) {
  const skipped = { sales: [], expenses: [], cash_sessions: [] }, conflicts = [];
  const saleKeys = new Set((await c.query("SELECT split_part(notes,E'\\n',1) k FROM sales WHERE unit_id=$1 AND status<>'void' AND split_part(notes,E'\\n',1)=ANY($2::text[])", [unitId, plan.sales.map(s => s.key)])).rows.map(r => r.k));
  const manual = await c.query("SELECT sale_date::text d FROM sales WHERE unit_id=$1 AND status='confirmed' AND (notes IS NULL OR notes NOT LIKE 'Planilha %') AND sale_date>=$2 AND sale_date<=$3", [unitId, plan.sales.length ? plan.sales[0].date.slice(0, 7) + '-01' : '2000-01-01', plan.sales.length ? plan.sales[plan.sales.length - 1].date : '2000-01-01']);
  const manualDates = new Set(manual.rows.map(r => r.d)), manualMonths = new Set(manual.rows.map(r => r.d.slice(0, 7)));
  const sales = plan.sales.filter(s => {
    const why = saleKeys.has(s.key) ? 'já carregado antes' : (s.monthly ? manualMonths.has(s.monthly) : manualDates.has(s.date)) ? 'já há faturamento lançado nesse período' : null;
    if (why) skipped.sales.push({ key: s.key, why }); return !why;
  });
  const expKeys = new Set((await c.query("SELECT split_part(notes,E'\\n',1) k FROM expenses WHERE unit_id=$1 AND split_part(notes,E'\\n',1)=ANY($2::text[])", [unitId, plan.expenses.map(e => e.key)])).rows.map(r => r.k));
  const refKeys = new Set((await c.query("SELECT split_part(notes,E'\n',2) k FROM expenses WHERE unit_id=$1 AND status<>'cancelled' AND split_part(notes,E'\n',2)=ANY($2::text[])", [unitId, plan.expenses.map(e => 'ref:' + e.ref)])).rows.map(r => r.k));
  const docs = plan.expenses.map(e => e.document_number).filter(Boolean);
  const existingDocs = new Set((await c.query("SELECT lower(supplier) s,document_number n,issue_date::text d,total_cents::text t FROM expenses WHERE unit_id=$1 AND status<>'cancelled' AND document_number=ANY($2::text[])", [unitId, docs])).rows.map(r => `${r.s}|${r.n}|${r.d}|${r.t}`));
  const expenses = plan.expenses.filter(e => {
    const why = expKeys.has(e.key) || refKeys.has('ref:' + e.ref) ? 'já carregada antes' : e.document_number && existingDocs.has(`${e.supplier.toLowerCase()}|${e.document_number}|${e.issue_date}|${e.total_cents}`) ? 'nota já cadastrada' : null;
    if (why) skipped.expenses.push({ key: e.key, why }); return !why;
  });
  const sessionNames = new Set((await c.query('SELECT shift_name FROM cash_sessions WHERE unit_id=$1 AND shift_name=ANY($2::text[])', [unitId, plan.cashSessions.map(s => s.shift_name)])).rows.map(r => r.shift_name));
  const cashSessions = plan.cashSessions.filter(s => { if (sessionNames.has(s.shift_name)) { skipped.cash_sessions.push({ key: s.key, why: 'já carregado antes' }); return false; } return true; });
  for (const s of cashSessions) {
    const other = await c.query('SELECT shift_name FROM cash_sessions WHERE unit_id=$1 AND opened_at::date BETWEEN $2 AND $3 LIMIT 3', [unitId, s.first_date, s.last_date]);
    if (other.rowCount) conflicts.push(`${s.shift_name}: já existem turnos de caixa no sistema nesse período (${other.rows.map(r => r.shift_name).join(', ')}). Confira para não duplicar movimentos.`);
  }
  return { sales, expenses, cashSessions, skipped, conflicts };
}
function legacyMonths(fresh) {
  return [...new Set([...fresh.sales.map(s => s.date), ...fresh.expenses.map(e => e.accrual_date), ...fresh.cashSessions.flatMap(s => s.movements.map(m => m.date))].map(d => d.slice(0, 7)))].sort();
}
app.post('/api/import/legacy/preview', allow('admin', 'owner', 'finance'), legacyUpload.array('files', 6), async (req, res, next) => {
  try {
    const loaded = await legacyLoad(req, res); if (!loaded) return; const { u, plan } = loaded;
    const fresh = await legacyFresh(pool, u.id, plan), today = localToday(), blocked = [];
    for (const month of legacyMonths(fresh)) if (await periodIsClosed(u.id, `${month}-01`)) blocked.push(month);
    const settlement = {};
    for (const policy of legacySettlements) {
      const t = { paid: 0, open: 0, paid_cents: 0, open_cents: 0, open_no_due: 0, open_no_due_cents: 0, free: 0, free_cents: 0 };
      for (const e of fresh.expenses) for (const i of e.installments) { const s = settleInstallment(e, i, policy, today); if (e.bonus) { t.free++; t.free_cents += i.amount_cents; } else if (s.paid) { t.paid++; t.paid_cents += i.amount_cents; } else { t.open++; t.open_cents += i.amount_cents; if (!i.due_date) { t.open_no_due++; t.open_no_due_cents += i.amount_cents; } } }
      settlement[policy] = t;
    }
    const sum = (list, key) => list.reduce((n, x) => n + x[key], 0);
    res.json({
      digest: plan.digest, files: plan.files, warnings: [...plan.warnings, ...fresh.conflicts.map(message => ({ file: '', sheet: '', line: 0, message }))], not_loaded: plan.notLoaded, blocked_months: blocked, settlement,
      to_load: {
        sales: { count: fresh.sales.length, total_cents: sum(fresh.sales, 'amount_cents') },
        expenses: { count: fresh.expenses.length, installments: fresh.expenses.reduce((n, e) => n + e.installments.length, 0), total_cents: sum(fresh.expenses, 'total_cents') },
        cash: { sessions: fresh.cashSessions.length, movements: fresh.cashSessions.reduce((n, s) => n + s.movements.length, 0), entries_cents: sum(fresh.cashSessions, 'entries_cents'), payments_cents: sum(fresh.cashSessions, 'payments_cents'), closing_cents: fresh.cashSessions.length ? fresh.cashSessions[fresh.cashSessions.length - 1].expected_cents : 0 }
      },
      skipped: fresh.skipped
    });
  } catch (e) { if (e instanceof multer.MulterError) return fail(res, 413, 'Arquivo muito grande ou arquivos demais.'); next(e); }
});
app.post('/api/import/legacy/commit', allow('admin', 'owner', 'finance'), legacyUpload.array('files', 6), async (req, res, next) => {
  try {
    const loaded = await legacyLoad(req, res); if (!loaded) return; const { u, plan } = loaded;
    if (req.body.digest !== plan.digest) return fail(res, 409, 'As planilhas mudaram desde a conferência. Leia e confira novamente.');
    const settlementPolicy = legacySettlements.includes(req.body.settlement) ? req.body.settlement : 'past_paid', today = localToday(), batchId = id();
    const result = await inTx(async c => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['legacy-import:' + u.id]);
      const fresh = await legacyFresh(c, u.id, plan);
      for (const month of legacyMonths(fresh)) if (await periodIsClosed(u.id, `${month}-01`, c)) return { error: `O mês ${month.slice(5)}/${month.slice(0, 4)} está fechado. Reabra o período com justificativa antes de carregar.` };
      const categories = Object.fromEntries((await c.query("SELECT id,name FROM categories WHERE unit_id=$1 AND kind='expense' AND active", [u.id])).rows.map(r => [r.name, r.id]));
      const report = { batch_id: batchId, settlement: settlementPolicy, sales: { count: 0, total_cents: 0 }, expenses: { count: 0, installments_paid: 0, installments_open: 0, total_cents: 0, paid_cents: 0, open_cents: 0, free_count: 0, free_cents: 0 }, cash: { sessions: 0, movements: 0, entries_cents: 0, payments_cents: 0 }, skipped: fresh.skipped, files: plan.files.map(f => `${f.file} · ${f.sheet}`) };
      for (const s of fresh.sales) {
        await c.query("INSERT INTO sales(id,unit_id,sale_date,channel,amount_cents,notes,status,created_by) VALUES($1,$2,$3,'Salão',$4,$5,'confirmed',$6)", [id(), u.id, s.date, s.amount_cents, `${s.notes}\n[carga ${batchId}]`, req.session.user.id]);
        report.sales.count++; report.sales.total_cents += s.amount_cents;
      }
      for (const e of fresh.expenses) {
        const expenseId = id(), settled = e.installments.map(i => ({ i, s: settleInstallment(e, i, settlementPolicy, today) })), allPaid = !e.bonus && settled.every(x => x.s.paid), firstDue = (allPaid ? e.installments : settled.filter(x => !x.s.paid).map(x => x.i)).map(i => i.due_date).filter(Boolean).sort()[0] || null;
        await c.query('INSERT INTO expenses(id,unit_id,supplier,document_number,issue_date,accrual_date,category_id,description,total_cents,due_date,payment_method,nature,installment_count,status,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)',
          [expenseId, u.id, e.supplier.slice(0, 160), e.document_number, e.issue_date, e.accrual_date, categories[e.category] || categories['Sem classificação'] || null, e.description.slice(0, 250), e.total_cents, firstDue, e.payment_method, e.nature, e.installments.length, e.bonus ? 'cancelled' : allPaid ? 'paid' : 'open', `${e.notes}\n[carga ${batchId}]`, req.session.user.id]);
        for (const { i, s } of settled) {
          const installmentId = id();
          await c.query('INSERT INTO expense_installments(id,expense_id,installment_number,amount_cents,due_date,paid_cents) VALUES($1,$2,$3,$4,$5,$6)', [installmentId, expenseId, i.number, i.amount_cents, i.due_date, s.paid ? i.amount_cents : 0]);
          if (s.paid) {
            if (s.record !== false) await c.query("INSERT INTO expense_payments(id,expense_id,installment_id,paid_on,amount_cents,payment_method,responsible,paid_from_store,created_by) VALUES($1,$2,$3,$4,$5,$6,'Carga de planilha',false,$7)", [id(), expenseId, installmentId, s.paid_on, i.amount_cents, e.payment_method, req.session.user.id]);
            report.expenses.installments_paid++; report.expenses.paid_cents += i.amount_cents;
          } else if (e.bonus) { report.expenses.free_cents += i.amount_cents; }
          else { report.expenses.installments_open++; report.expenses.open_cents += i.amount_cents; }
        }
        if (e.bonus) report.expenses.free_count++;
        report.expenses.count++; report.expenses.total_cents += e.total_cents;
      }
      for (const s of fresh.cashSessions) {
        const sessionId = id(), openedAt = `${s.first_date}T08:00:00-03:00`, closedAt = `${s.last_date}T23:30:00-03:00`;
        await c.query("INSERT INTO cash_sessions(id,unit_id,shift_name,opened_at,opening_cents,opened_by,closed_at,expected_cents,counted_cents,difference_cents,close_reason,closed_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,0,'Carga histórica: saldo conferido com a planilha',$6)", [sessionId, u.id, s.shift_name, openedAt, s.opening_cents, req.session.user.id, closedAt, s.expected_cents]);
        await c.query("INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,gross_amount_cents,category,description,responsible,notes,created_by) VALUES($1,$2,$3,'opening',$4,$5,$5,'Abertura','Saldo inicial do caixa',$6,$7,$8)", [id(), u.id, sessionId, openedAt, s.opening_cents, req.session.user.name, `${s.key}\n[carga ${batchId}]`, req.session.user.id]);
        for (const m of s.movements) {
          await c.query("INSERT INTO cash_movements(id,unit_id,session_id,movement_type,occurred_at,amount_cents,gross_amount_cents,category,description,payment_method,responsible,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8,'Dinheiro',$9,$10,$11)", [id(), u.id, sessionId, m.type, `${m.date}T12:00:00-03:00`, m.amount_cents, m.category.slice(0, 100), m.description.slice(0, 250), m.responsible.slice(0, 160), `${m.notes}\n[carga ${batchId}]`, req.session.user.id]);
        }
        report.cash.sessions++; report.cash.movements += s.movements.length; report.cash.entries_cents += s.entries_cents; report.cash.payments_cents += s.payments_cents;
      }
      await audit(c, req, u.id, 'legacy_import', 'import_batch', batchId, null, { ...report, skipped: { sales: fresh.skipped.sales.length, expenses: fresh.skipped.expenses.length, cash_sessions: fresh.skipped.cash_sessions.length }, warnings: plan.warnings.length });
      return report;
    });
    if (result.error) return fail(res, 409, result.error);
    res.status(201).json({ ...result, warnings: plan.warnings, not_loaded: plan.notLoaded });
  } catch (e) { if (e instanceof multer.MulterError) return fail(res, 413, 'Arquivo muito grande ou arquivos demais.'); next(e); }
});
app.get('/api/import/batches',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query(`SELECT b.id,b.source_name,b.sheet_name,b.import_type,b.status,b.report,b.created_at,b.completed_at,u.name user_name FROM import_batches b LEFT JOIN users u ON u.id=b.user_id WHERE b.unit_id=$1 ORDER BY b.created_at DESC LIMIT 300`,[u.id]);res.json(r.rows);}catch(e){next(e);}});
app.post('/api/import/:id/reconcile',allow('admin','owner','finance'),async(req,res,next)=>{
  try{
    const u=await routeUnit(req,res);if(!u)return;const batch=await pool.query("SELECT import_type,rows_data FROM import_batches WHERE id=$1 AND unit_id=$2 AND user_id=$3 AND status='draft'",[req.params.id,u.id,req.session.user.id]);if(!batch.rowCount)return fail(res,404,'Rascunho de importação não encontrado.');const kind=batch.rows[0].import_type,rows=batch.rows[0].rows_data,mapping=req.body.mapping||{},get=(row,key)=>row[mapping[key]],duplicates=[];let existing=new Set();
    const normalized=value=>String(value??'').trim().toLocaleLowerCase('pt-BR');
    if(kind==='sales'){
      const dates=rows.map(row=>normalizeDate(get(row,'sale_date'))).filter(Boolean);if(dates.length){const found=await pool.query("SELECT sale_date::text,channel,amount_cents::text FROM sales WHERE unit_id=$1 AND status='confirmed' AND sale_date BETWEEN $2 AND $3",[u.id,dates.sort()[0],dates.at(-1)]);existing=new Set(found.rows.map(row=>`${row.sale_date}|${normalized(row.channel)}|${row.amount_cents}`));}
    }else if(kind==='expenses'){
      const dates=rows.map(row=>normalizeDate(get(row,'issue_date'))).filter(Boolean);if(dates.length){const found=await pool.query("SELECT supplier,document_number,issue_date::text,total_cents::text FROM expenses WHERE unit_id=$1 AND status<>'cancelled' AND issue_date BETWEEN $2 AND $3",[u.id,dates.sort()[0],dates.at(-1)]);existing=new Set(found.rows.map(row=>`${normalized(row.supplier)}|${normalized(row.document_number)}|${row.issue_date}|${row.total_cents}`));}
    }else{const found=await pool.query('SELECT name,sku FROM products WHERE unit_id=$1 AND active',[u.id]);existing=new Set(found.rows.map(row=>row.sku?`sku:${normalized(row.sku)}`:`name:${normalized(row.name)}`));}
    const seen=new Set();for(let i=0;i<rows.length;i++){const row=rows[i];let key='',valid=true;if(kind==='sales'){const date=normalizeDate(get(row,'sale_date')),amount=parseMoney(get(row,'amount')),channel=text(get(row,'channel')||'Importado',80);valid=Boolean(date)&&amount!==null;if(valid)key=`${date}|${normalized(channel)}|${amount}`;}else if(kind==='expenses'){const date=normalizeDate(get(row,'issue_date')),amount=parseMoney(get(row,'total')),supplier=text(get(row,'supplier'),160),document=text(get(row,'document_number'),120);valid=Boolean(date&&supplier)&&amount!==null;if(valid)key=`${normalized(supplier)}|${normalized(document)}|${date}|${amount}`;}else{const sku=text(get(row,'sku'),80),name=text(get(row,'name'),160);valid=Boolean(sku||name);key=sku?`sku:${normalized(sku)}`:`name:${normalized(name)}`;}if(valid&&(existing.has(key)||seen.has(key)))duplicates.push({line:i+2,reason:existing.has(key)?'Registro semelhante já existe no sistema.':'Possível repetição dentro da planilha.',values:row});seen.add(key);}
    res.json({total:rows.length,suspected:duplicates.length,duplicates});
  }catch(e){next(e);}
});
app.post('/api/import/:id/commit',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const result=await inTx(async c=>{const b=await c.query('SELECT * FROM import_batches WHERE id=$1 AND unit_id=$2 AND user_id=$3 AND status=$4 FOR UPDATE',[req.params.id,u.id,req.session.user.id,'draft']);if(!b.rowCount)return {error:'Rascunho de importação não encontrado ou já processado.'};const mapping=req.body.mapping||{};const rows=b.rows[0].rows_data;for(const src of rows){const rawDate=b.rows[0].import_type==='sales'?normalizeDate(src[mapping.sale_date]):b.rows[0].import_type==='expenses'?normalizeDate(src[mapping.issue_date]):null;if(rawDate&&await periodIsClosed(u.id,rawDate,c))return {error:'O arquivo contém registros de um mês fechado. Reabra o período com justificativa antes de importar.'};}let imported=0;const rejected=[];for(let i=0;i<rows.length;i++){const src=rows[i];const get=k=>src[mapping[k]];await c.query('SAVEPOINT import_row');try{if(b.rows[0].import_type==='sales'){const amount=parseMoney(get('amount')),date=normalizeDate(get('sale_date'));if(amount===null||!date)throw Error('data ou valor inválido');await c.query('INSERT INTO sales(id,unit_id,sale_date,channel,amount_cents,target_cents,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id(),u.id,date,text(get('channel')||'Importado',80),amount,parseMoney(get('target')),text(get('notes'),1000),req.session.user.id]);}
        else if(b.rows[0].import_type==='expenses'){const amount=parseMoney(get('total')),issue=normalizeDate(get('issue_date')),due=normalizeDate(get('due_date')),supplier=text(get('supplier'),160),description=text(get('description')||supplier,250);if(amount===null||!issue||!supplier)throw Error('fornecedor, data ou valor inválido');const expenseId=id(),status='open';await c.query('INSERT INTO expenses(id,unit_id,supplier,document_number,issue_date,accrual_date,description,total_cents,due_date,status,created_by) VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10)',[expenseId,u.id,supplier,text(get('document_number'),100)||null,issue,description,amount,due,status,req.session.user.id]);await c.query('INSERT INTO expense_installments(id,expense_id,installment_number,amount_cents,due_date) VALUES($1,$2,1,$3,$4)',[id(),expenseId,amount,due]);await audit(c,req,u.id,'create','expense',expenseId,null,{supplier,description,total_cents:amount,status,source:'importação'});}
        else {const name=text(get('name'),160),sku=text(get('sku'),80)||null;if(!name)throw Error('nome do produto ausente');await c.query('INSERT INTO products(id,unit_id,name,sku,base_unit,created_by) VALUES($1,$2,$3,$4,$5,$6)',[id(),u.id,name,sku,text(get('unit')||'unidade',30),req.session.user.id]);}
        imported++;await c.query('RELEASE SAVEPOINT import_row');
      }catch(err){await c.query('ROLLBACK TO SAVEPOINT import_row');await c.query('RELEASE SAVEPOINT import_row');rejected.push({line:i+2,message:text(err.message,200)});}}
      const status=imported===rows.length?'completed':imported?'partial':'partial';const report={total:rows.length,imported,rejected};await c.query('UPDATE import_batches SET status=$1,report=$2::jsonb,completed_at=now() WHERE id=$3',[status,JSON.stringify(report),req.params.id]);await audit(c,req,u.id,'commit','import_batch',req.params.id,null,report);return report;});if(result.error)return fail(res,404,result.error);res.json(result);}catch(e){next(e);}});

const dishPhotoUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:3}}).array('photos',3);
function dishPhotoType(file){const b=file.buffer;if(file.mimetype==='image/png'&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'png';if(file.mimetype==='image/jpeg'&&b[0]===255&&b[1]===216&&b[2]===255)return 'jpg';if(file.mimetype==='image/webp'&&b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP')return 'webp';return null;}
app.get('/api/waste/dish-cost',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const date=validDate(req.query.date)?req.query.date:localToday(),productId=text(req.query.product_id,80);if(!productId)return fail(res,400,'Escolha um produto.');const product=await pool.query('SELECT id,name FROM products WHERE id=$1 AND unit_id=$2',[productId,u.id]);if(!product.rowCount)return fail(res,404,'Produto não encontrado.');const result=await pool.query(`SELECT round(sum(quantity_received*unit_cost_cents)/nullif(sum(quantity_received),0))::bigint::text average_cost_cents,count(*)::int samples FROM stock_lots WHERE unit_id=$1 AND product_id=$2 AND cost_normalized AND received_on>$3::date-interval '3 months' AND received_on<=$3`,[u.id,productId,date]);res.json({product:product.rows[0],date,average_cost_cents:result.rows[0].average_cost_cents,samples:result.rows[0].samples,method:'Média ponderada dos recebimentos dos últimos três meses; pode não representar o custo completo da receita.'});}catch(e){next(e);}});
app.get('/api/waste/default-cost',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{
  try{
    const unit=await routeUnit(req,res);
    if(!unit)return;
    const {rows}=await pool.query('SELECT unit_cost_cents FROM prepared_dish_waste WHERE unit_id=$1 AND cost_per_kg_saved_at IS NOT NULL ORDER BY cost_per_kg_saved_at DESC,id DESC LIMIT 1',[unit.id]);
    res.json({unit_cost_cents:rows[0]?.unit_cost_cents??4000});
  }catch(error){next(error);}
});
app.get('/api/waste/dishes',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const from=validDate(req.query.from)?req.query.from:localToday().slice(0,7)+'-01',to=validDate(req.query.to)?req.query.to:localToday();if(from>to)return fail(res,400,'Período inválido.');const result=await pool.query(`SELECT w.*,r.name responsible_name,r.job_role responsible_role FROM prepared_dish_waste w LEFT JOIN launch_responsibles r ON r.id=w.responsible_id WHERE w.unit_id=$1 AND w.waste_date BETWEEN $2 AND $3 ORDER BY w.waste_date DESC,w.created_at DESC LIMIT 500`,[u.id,from,to]);res.json(result.rows);}catch(e){next(e);}});
app.post('/api/waste/dishes',allow('admin','owner','finance','operations'),dishPhotoUpload,async(req,res,next)=>{let written=[];try{const u=await routeUnit(req,res);if(!u)return;const d=req.body,date=validDate(d.waste_date)?d.waste_date:null,name=text(d.dish_name,160),quantity=Number(String(d.quantity||'').replace(',','.')),status=['unsold','discarded','expired','spoiled'].includes(d.status)?d.status:null,presentation=['good','adequate','poor'].includes(d.presentation)?d.presentation:null,reason=text(d.reason,500),marketing=text(d.marketing_strategy,1000)||null,display=text(d.presentation_strategy,1000)||null,productId=text(d.product_id,80)||null,responsibleId=text(d.responsible_id,80)||null;if(!date||date>localToday()||!name||!Number.isFinite(quantity)||quantity<=0||Math.round(quantity*1000)!==quantity*1000||!status||!presentation||!reason)return fail(res,400,'Revise data, prato, quantidade, situação, apresentação e motivo.');if(status==='discarded'&&!(req.files||[]).length)return fail(res,400,'Fotografe o prato antes do descarte.');if((req.files||[]).some(file=>!dishPhotoType(file)))return fail(res,415,'Envie somente fotos JPG, PNG ou WebP válidas.');if(await periodIsClosed(u.id,date))return fail(res,409,'O período está fechado. Reabra-o antes de registrar desperdício.');if(productId){const product=await pool.query('SELECT id FROM products WHERE id=$1 AND unit_id=$2',[productId,u.id]);if(!product.rowCount)return fail(res,400,'Produto inválido nesta unidade.');}if(responsibleId){const responsible=await pool.query('SELECT id FROM launch_responsibles WHERE id=$1 AND unit_id=$2',[responsibleId,u.id]);if(!responsible.rowCount)return fail(res,400,'Responsável inválido nesta unidade.');}const cost=parseMoney(d.unit_cost),override=text(d.cost_override_reason,500)||null;if(cost===null||cost<0)return fail(res,400,'Informe um custo por kg válido.');const dir=path.join(path.resolve(process.env.UPLOAD_DIR||path.join(__dirname,'data','uploads')),'prepared-dishes');await fs.mkdir(dir,{recursive:true});const photos=[];for(const file of req.files||[]){const filename=id()+'.'+dishPhotoType(file);await fs.writeFile(path.join(dir,filename),file.buffer,{flag:'wx'});written.push(path.join(dir,filename));photos.push({filename,mime_type:file.mimetype,original_name:path.basename(file.originalname).slice(0,120)});}const row={id:id(),unit_id:u.id,waste_date:date,product_id:productId,dish_name:name,quantity,status,presentation,reason,marketing_strategy:marketing,presentation_strategy:display,average_cost_cents:null,unit_cost_cents:cost,cost_override_reason:override,photos,responsible_id:responsibleId,created_by:req.session.user.id};await inTx(async c=>{await c.query(`INSERT INTO prepared_dish_waste(id,unit_id,waste_date,product_id,dish_name,quantity,status,presentation,reason,marketing_strategy,presentation_strategy,average_cost_cents,unit_cost_cents,cost_override_reason,photos,responsible_id,created_by,cost_per_kg_saved_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,clock_timestamp())`,[row.id,row.unit_id,row.waste_date,row.product_id,row.dish_name,row.quantity,row.status,row.presentation,row.reason,row.marketing_strategy,row.presentation_strategy,row.average_cost_cents,row.unit_cost_cents,row.cost_override_reason,JSON.stringify(photos),row.responsible_id,row.created_by]);await audit(c,req,u.id,'create','prepared_dish_waste',row.id,null,{...row,photos:photos.map(p=>p.filename)});});res.status(201).json(row);}catch(e){await Promise.all(written.map(file=>fs.unlink(file).catch(()=>{})));if(e instanceof multer.MulterError)return fail(res,413,'Envie até três fotos de no máximo 5 MB cada.');next(e);}});
app.patch('/api/waste/dishes/:id',allow('admin','owner','finance'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const cost=parseMoney(req.body.unit_cost),reason=text(req.body.cost_override_reason,500),marketing=text(req.body.marketing_strategy,1000)||null,display=text(req.body.presentation_strategy,1000)||null;if(cost===null||cost<0||reason.length<8)return fail(res,400,'Informe custo válido e justificativa de pelo menos 8 caracteres.');const row=await inTx(async c=>{const old=(await c.query('SELECT * FROM prepared_dish_waste WHERE id=$1 AND unit_id=$2 FOR UPDATE',[req.params.id,u.id])).rows[0];if(!old)return null;if(await periodIsClosed(u.id,old.waste_date,c))return {error:'O período está fechado. Reabra-o antes de editar.'};const updated=(await c.query('UPDATE prepared_dish_waste SET unit_cost_cents=$1,cost_override_reason=$2,marketing_strategy=$3,presentation_strategy=$4,cost_per_kg_saved_at=CASE WHEN cost_per_kg_saved_at IS NOT NULL THEN clock_timestamp() END WHERE id=$5 RETURNING *',[cost,reason,marketing,display,old.id])).rows[0];await audit(c,req,u.id,'update','prepared_dish_waste',old.id,old,updated,reason);return updated;});if(!row)return fail(res,404,'Registro não encontrado.');if(row.error)return fail(res,409,row.error);res.json(row);}catch(e){next(e);}});
app.get('/api/waste/dishes/:id/photos/:filename',allow('admin','owner','finance','operations','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const record=await pool.query('SELECT photos FROM prepared_dish_waste WHERE id=$1 AND unit_id=$2',[req.params.id,u.id]);if(!record.rowCount)return fail(res,404,'Registro não encontrado.');const photo=record.rows[0].photos.find(p=>p.filename===req.params.filename);if(!photo)return fail(res,404,'Foto não encontrada.');res.setHeader('Content-Type',photo.mime_type);res.setHeader('Content-Disposition','inline');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Cache-Control','private, no-store');res.sendFile(path.join(path.resolve(process.env.UPLOAD_DIR||path.join(__dirname,'data','uploads')),'prepared-dishes',photo.filename));}catch(e){next(e);}});
app.post('/api/attachments',allow('admin','owner','finance','operations'),upload.single('file'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;if(!req.file)return fail(res,400,'Escolha um arquivo.');const type=text(req.body.entity_type,20),entity=text(req.body.entity_id,100);if(!['expense','cash','sale'].includes(type)||!entity)return fail(res,400,'Informe o lançamento relacionado.');if(type==='expense'&&!req.can('expenses.create'))return fail(res,403,'Seu perfil não pode acessar anexos de despesas.');const xml=type==='expense'&&path.extname(req.file.originalname).toLowerCase()==='.xml'&&['application/xml','text/xml','application/octet-stream'].includes(req.file.mimetype);const allowed=['application/pdf','image/jpeg','image/png'];if(!xml&&!allowed.includes(req.file.mimetype))return fail(res,415,'Formato não aceito. Envie PDF, JPG ou PNG.');const b=req.file.buffer;const signature=xml?/^\s*<(?:\?xml\s|(?:[\w.-]+:)?(?:nfeProc|NFe)(?:[\s>]))/.test(b.subarray(0,4096).toString('utf8')):req.file.mimetype==='application/pdf'?b.subarray(0,5).toString()==='%PDF-':req.file.mimetype==='image/png'?b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):b[0]===0xff&&b[1]===0xd8&&b[2]===0xff;if(!signature)return fail(res,415,'O conteúdo do arquivo não corresponde ao formato declarado.');const table={expense:'expenses',cash:'cash_movements',sale:'sales'}[type];const valid=await pool.query(`SELECT id FROM ${table} WHERE id=$1 AND unit_id=$2`,[entity,u.id]);if(!valid.rowCount)return fail(res,404,'Registro relacionado não encontrado.');const dir=path.resolve(process.env.UPLOAD_DIR||path.join(__dirname,'data','uploads'));await fs.mkdir(dir,{recursive:true});const stored=id();await fs.writeFile(path.join(dir,stored),b,{flag:'wx'});const row={id:stored,unit_id:u.id,entity_type:type,entity_id:entity,original_name:path.basename(req.file.originalname).slice(0,200),stored_name:stored,mime_type:xml?'application/xml':req.file.mimetype,size_bytes:req.file.size,created_by:req.session.user.id};await inTx(async c=>{await c.query('INSERT INTO attachments(id,unit_id,entity_type,entity_id,original_name,stored_name,mime_type,size_bytes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',Object.values(row));await audit(c,req,u.id,'upload','attachment',row.id,null,{entity_type:type,entity_id:entity,name:row.original_name,size_bytes:row.size_bytes});});res.status(201).json({id:row.id,name:row.original_name,mime_type:row.mime_type,size_bytes:row.size_bytes});}catch(e){if(e instanceof multer.MulterError)return fail(res,413,'Arquivo excede o limite permitido.');next(e);}});
app.get('/api/attachments',allow('admin','owner','finance','auditor'),async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const values=[u.id],where=['a.unit_id=$1'];const type=['expense','cash','sale'].includes(req.query.entity_type)?req.query.entity_type:null;if(type){values.push(type);where.push(`a.entity_type=$${values.length}`);}const search=text(req.query.search,100);if(search){values.push(`%${search.replace(/[\\%_]/g,'\\$&')}%`);where.push(`a.original_name ILIKE $${values.length} ESCAPE '\\'`);}const from=validDate(req.query.from)?req.query.from:null,to=validDate(req.query.to)?req.query.to:null;if(from){values.push(from);where.push(`a.created_at >= $${values.length}::date`);}if(to){values.push(to);where.push(`a.created_at < ($${values.length}::date + interval '1 day')`);}if(!req.can('expenses.create'))where.push("a.entity_type<>'expense'");const r=await pool.query(`SELECT a.id,a.entity_type,a.entity_id,a.original_name,a.mime_type,a.size_bytes,a.created_at,u.name uploaded_by,COALESCE(e.supplier||' · '||e.description,m.category||' · '||m.description,s.channel||' · '||s.sale_date::text,'') entity_label FROM attachments a LEFT JOIN users u ON u.id=a.created_by LEFT JOIN expenses e ON a.entity_type='expense' AND e.id=a.entity_id LEFT JOIN cash_movements m ON a.entity_type='cash' AND m.id=a.entity_id LEFT JOIN sales s ON a.entity_type='sale' AND s.id=a.entity_id WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT 500`,values);res.json(r.rows);}catch(e){next(e);}});
app.get('/api/attachments/:id',async(req,res,next)=>{try{const u=await routeUnit(req,res);if(!u)return;const r=await pool.query('SELECT * FROM attachments WHERE id=$1 AND unit_id=$2',[req.params.id,u.id]);if(!r.rowCount)return fail(res,404,'Anexo não encontrado.');const row=r.rows[0];if(row.entity_type==='expense'&&!req.can('expenses.view'))return fail(res,403,'Seu perfil não pode acessar este anexo.');const dir=path.resolve(process.env.UPLOAD_DIR||path.join(__dirname,'data','uploads'));const file=path.join(dir,row.stored_name);res.setHeader('Content-Type',row.mime_type);res.setHeader('Content-Disposition',`${row.mime_type==='application/xml'?'attachment':'inline'}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`);res.setHeader('X-Content-Type-Options','nosniff');await audit(pool,req,u.id,'download','attachment',row.id,null,{name:row.original_name});res.sendFile(file);}catch(e){next(e);}});

registerTraceability(app,{pool,routeUnit,fail});
require('./reconciliation')(app,{pool,routeUnit,fail,inTx,id,audit,parseMoney,validDate,localToday,text});
app.get('/healthz',async(req,res)=>{try{await pool.query('SELECT 1');res.json({ok:true});}catch{res.status(503).json({ok:false});}});

app.use(express.static(path.join(__dirname,'public'),{index:'index.html',maxAge:isProd?'1h':0,setHeaders:(res,filePath)=>{if(path.extname(filePath)==='.html')res.setHeader('Cache-Control','no-cache, must-revalidate');}}));
app.get('/{*path}',(req,res,next)=>{if(req.path.startsWith('/api/'))return fail(res,404,'Rota não encontrada.');res.sendFile(path.join(__dirname,'public','index.html'),e=>e&&next(e));});
app.use((err,req,res,next)=>{console.error(JSON.stringify({level:'error',request_id:req.id,error_type:err.name,code:err.code}));if(res.headersSent)return next(err);if(err instanceof multer.MulterError){const limit=err.code==='LIMIT_FILE_COUNT'?'Foram enviados arquivos demais para esta operação.':err.code==='LIMIT_FILE_SIZE'?'Arquivo maior que o limite permitido ('+(Number(process.env.MAX_UPLOAD_MB)||10)+' MB).':'Não foi possível receber o arquivo enviado.';return res.status(413).json({error:limit,request_id:req.id});}const status=err.status||500;res.status(status).json({error:status>=500?'Erro interno. Informe o código de atendimento.':err.message,request_id:req.id});});

async function bootstrap() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não configurada.');
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32 || process.env.SESSION_SECRET.startsWith('generate-a-unique')) throw new Error('Configure SESSION_SECRET como um segredo aleatório único com pelo menos 32 caracteres.');
  dummyPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
  await migrate();
  await pool.query(`INSERT INTO business_units(id,name) VALUES('villa-cruz','Villa Cruz') ON CONFLICT(id) DO NOTHING`);
  const paymentMethodDefaults=[['Dinheiro',false],['Pix',false],['Cartão de crédito',true],['Cartão de débito',true],['Cartão alimentação',true]];
  for(const [name,feeApplicable] of paymentMethodDefaults)await pool.query(`INSERT INTO payment_methods(id,unit_id,name,fee_applicable) SELECT gen_random_uuid()::text,u.id,$1,$2 FROM business_units u WHERE NOT EXISTS(SELECT 1 FROM payment_methods p WHERE p.unit_id=u.id AND lower(p.name)=lower($1))`,[name,feeApplicable]);
  const count=await pool.query('SELECT count(*)::int n FROM users');
  if(count.rows[0].n===0){const email=text(process.env.ADMIN_EMAIL,254).toLowerCase(),password=String(process.env.ADMIN_PASSWORD||'');if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||password.length<12||Buffer.byteLength(password,'utf8')>72)throw new Error('Banco sem usuários: configure ADMIN_EMAIL e ADMIN_PASSWORD (senha temporária com pelo menos 12 caracteres e até 72 bytes em UTF-8).');const userId=id(),hash=await bcrypt.hash(password,12);await pool.query('INSERT INTO users(id,name,email,password_hash,role,must_change_password) VALUES($1,$2,$3,$4,$5,true)',[userId,'Administrador Villa Cruz',email,hash,'admin']);await pool.query("INSERT INTO user_units(user_id,unit_id) VALUES($1,'villa-cruz')",[userId]);console.log('Primeiro administrador criado; a troca da senha será exigida no primeiro acesso.');}
  const defaults=[['Faturamento','income',null],['Impostos e taxas','expense','deduction'],['CMV (regra pendente)','expense','cmv'],['Pessoal','expense','personnel'],['Operacional','expense','operating'],['Administrativa','expense','administrative'],['Ocupação','expense','occupancy'],['Financeira','expense','financial'],['Sem classificação','expense','other'],['Insumos','stock',null]];
  for(const [name,kind,group] of defaults)await pool.query(`INSERT INTO categories(id,unit_id,name,kind,dre_group) VALUES($1,'villa-cruz',$2,$3,$4) ON CONFLICT(unit_id,name,kind) DO NOTHING`,[id(),name,kind,group]);
  app.listen(port,'0.0.0.0',()=>console.log(`Villa Cruz Gestão disponível na porta ${port}`));
}
module.exports={app,pool,bootstrap,inTx,migrate};
if(require.main===module)bootstrap().catch(e=>{console.error('Falha ao iniciar:',e.message);process.exit(1);});
