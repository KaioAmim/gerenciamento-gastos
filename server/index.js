import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createClient } from '@supabase/supabase-js';
import { rateLimit } from 'express-rate-limit';
import * as webpush from 'web-push';
import { CATEGORIES, normalizeCategory } from '../shared/categories.js';

const app = express();
const port = Number(process.env.PORT || 3001);
const host = process.env.HOST || '0.0.0.0';
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
const here = path.dirname(fileURLToPath(import.meta.url));
const requestContext = new AsyncLocalStorage();
const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);
const supabaseAdmin = supabaseConfigured && supabaseServiceKey ? createClient(supabaseUrl, supabaseServiceKey, { auth: { autoRefreshToken: false, persistSession: false } }) : null;
const authSessionCache = new Map();
app.use(helmet({ contentSecurityPolicy: false }));
const localOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:3001', 'http://localhost:3001'];
const vercelOrigins = [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL].filter(Boolean).map(value => `https://${value}`);
app.use(cors({ origin(origin, callback) { let trustedDevOrigin = false; if (origin) { try { const url = new URL(origin), host = url.hostname; const octets = host.split('.').map(Number); const privateLan = octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255) && (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 169 && octets[1] === 254)); trustedDevOrigin = url.protocol === 'http:' && (['localhost','127.0.0.1'].includes(host) || privateLan) && (!url.port || /^\d+$/.test(url.port)); } catch {} } if (!origin || localOrigins.includes(origin) || trustedDevOrigin || vercelOrigins.includes(origin) || origin === process.env.APP_ORIGIN) return callback(null, true); callback(new Error('Origem não autorizada pela API.')); } }));
const limitResponse = { error: 'Muitas solicitações em pouco tempo. Aguarde um pouco e tente novamente.' };
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false, message: limitResponse, skip: req => req.path === '/health' });
const expensiveLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Limite de sincronizações atingido. Aguarde 10 minutos para tentar novamente.' } });
app.use('/api', apiLimiter);
app.use('/api/open-finance', (req, res, next) => ['POST','PATCH','DELETE'].includes(req.method) ? expensiveLimiter(req, res, next) : next());
app.use(express.json({ limit: '10mb' }));

const emptyStore = () => ({ transactions: [], items: [], goals: [], budgets: {}, billRules: [], billPayments: {}, subscriptions: [], notificationLog: {}, categoryRules: [], financialAccounts: [], investments: [], loans: [], assetsUpdatedAt: null });
function normalizeStore(data = {}) {
  const empty = emptyStore();
  return { ...empty, ...data,
    transactions: Array.isArray(data.transactions) ? data.transactions : [], items: Array.isArray(data.items) ? data.items : [], goals: Array.isArray(data.goals) ? data.goals : [],
    budgets: data.budgets && typeof data.budgets === 'object' ? data.budgets : {}, billRules: Array.isArray(data.billRules) ? data.billRules : [], billPayments: data.billPayments && typeof data.billPayments === 'object' ? data.billPayments : {},
    subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [], notificationLog: data.notificationLog && typeof data.notificationLog === 'object' ? data.notificationLog : {}, categoryRules: Array.isArray(data.categoryRules) ? data.categoryRules : [],
    financialAccounts: Array.isArray(data.financialAccounts) ? data.financialAccounts : [], investments: Array.isArray(data.investments) ? data.investments : [], loans: Array.isArray(data.loans) ? data.loans : [], assetsUpdatedAt: data.assetsUpdatedAt || null };
}
async function readStore() {
  const context = requestContext.getStore();
  if (!context?.userId || !context.supabase) throw new Error('Sessão Supabase ausente.');
  const { data, error } = await context.supabase.from('finora_user_data').select('data').eq('user_id', context.userId).maybeSingle();
  if (error) { const failure = new Error(error.message); failure.status = 503; throw failure; }
  return normalizeStore(data?.data || {});
}
async function writeStore(data) {
  const context = requestContext.getStore();
  if (!context?.userId || !context.supabase) throw new Error('Sessão Supabase ausente.');
  const { error } = await context.supabase.from('finora_user_data').upsert({ user_id: context.userId, data, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) { const failure = new Error(error.message); failure.status = 503; throw failure; }
}
let apiKeyCache = { value: '', expires: 0 };
async function pluggy(pathname, options = {}) {
  if (!process.env.PLUGGY_CLIENT_ID || !process.env.PLUGGY_CLIENT_SECRET) {
    const error = new Error('Configure PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET no arquivo .env para conectar o Open Finance.');
    error.status = 503; throw error;
  }
  if (!apiKeyCache.value || apiKeyCache.expires < Date.now()) {
    const auth = await fetch('https://api.pluggy.ai/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: process.env.PLUGGY_CLIENT_ID, clientSecret: process.env.PLUGGY_CLIENT_SECRET }) });
    const result = await auth.json();
    if (!auth.ok) throw new Error(result.message || 'Falha ao autenticar com a Pluggy.');
    apiKeyCache = { value: result.apiKey, expires: Date.now() + 100 * 60 * 1000 };
  }
  const response = await fetch(`https://api.pluggy.ai${pathname}`, { ...options, headers: { 'X-API-KEY': apiKeyCache.value, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(body.message || 'A Pluggy não conseguiu concluir a solicitação.'); error.status = response.status; throw error; }
  return body;
}
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(error => res.status(error.status || 500).json({ error: error.message || 'Erro interno.' }));
const normalizeMerchant = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');
function accountInstitution(account, fallback) {
  const explicit = account.connector?.name || account.institution?.name || account.bankName || account.institutionName;
  if (explicit) return explicit;
  const name = normalizeMerchant([account.name, account.marketingName, account.owner].filter(Boolean).join(' '));
  const banks = [['mercado pago','Mercado Pago'],['mercadopago','Mercado Pago'],['nubank','Nubank'],['nu pagamentos','Nubank'],['picpay','PicPay'],['itau','Itaú'],['iti','Itaú'],['banco do brasil','Banco do Brasil'],['bradesco','Bradesco'],['santander','Santander'],['banco inter','Inter'],['inter','Inter'],['caixa economica','Caixa'],['caixa','Caixa'],['c6 bank','C6 Bank'],['pagbank','PagBank'],['sicredi','Sicredi'],['sicoob','Sicoob']];
  const match = banks.find(([key]) => name.includes(key));
  return match?.[1] || fallback || 'Instituição conectada';
}
function categoryFor(data, description, fallback = 'Outros') {
  const merchant = normalizeMerchant(description);
  const rule = (data.categoryRules || []).find(entry => merchant.includes(normalizeMerchant(entry.merchant)));
  if (rule) return normalizeCategory(rule.category);
  const history = (data.transactions || []).filter(tx => tx.type === 'expense' && normalizeMerchant(tx.description) === merchant && tx.category && normalizeCategory(tx.category) !== 'Outros');
  return history.length ? normalizeCategory(history.reduce((best, tx, _i, rows) => rows.filter(row => normalizeCategory(row.category) === normalizeCategory(tx.category)).length > rows.filter(row => normalizeCategory(row.category) === normalizeCategory(best)).length ? tx.category : best, history[0].category)) : normalizeCategory(fallback);
}
const pushConfigured = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (pushConfigured) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
const dateKey = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const monthKey = date => dateKey(date).slice(0, 7);
function billInstances(data, month) {
  if (!/^\d{4}-\d{2}$/.test(month || '')) return [];
  const [year, monthNo] = month.split('-').map(Number); if (monthNo < 1 || monthNo > 12) return [];
  const daysInMonth = new Date(year, monthNo, 0).getDate();
  return (data.billRules || []).filter(rule => rule.active !== false).flatMap(rule => {
    const [startYear, startMonth] = rule.startDate.slice(0, 7).split('-').map(Number);
    const delta = (year - startYear) * 12 + (monthNo - startMonth);
    if (delta < 0 || (rule.frequency === 'once' && delta !== 0) || (rule.frequency === 'installment' && delta >= rule.installmentsTotal)) return [];
    const dueDay = delta === 0 ? Number(rule.startDate.slice(-2)) : Number(rule.day);
    const day = Math.min(daysInMonth, dueDay || 1), date = `${month}-${String(day).padStart(2, '0')}`;
    const key = `${rule.id}:${month}`;
    return [{ key, ruleId: rule.id, description: rule.description, amount: rule.amount, category: normalizeCategory(rule.category), date, paid: Boolean(data.billPayments[key]?.paid), frequency: rule.frequency, installment: rule.frequency === 'installment' ? delta + 1 : null, installmentsTotal: rule.frequency === 'installment' ? rule.installmentsTotal : null }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
async function sendDueReminders() {
  if (!pushConfigured || !supabaseAdmin || sendDueReminders.running) return;
  sendDueReminders.running = true;
  try {
    const { data: rows, error } = await supabaseAdmin.from('finora_user_data').select('user_id,data');
    if (error) throw error;
    for (const row of rows || []) await requestContext.run({ userId: row.user_id, supabase: supabaseAdmin }, async () => {
      const data = normalizeStore(row.data); if (!data.subscriptions.length) return;
      const today = dateKey(new Date()), [y, m] = today.slice(0, 7).split('-').map(Number), nextMonth = monthKey(new Date(y, m, 1));
      const bills = [...billInstances(data, today.slice(0, 7)), ...billInstances(data, nextMonth)];
      for (const sub of data.subscriptions) for (const bill of bills) {
        if (bill.paid) continue;
        const days = daysBetween(today, bill.date); if (days < 0 || days > (sub.reminderDays ?? 3)) continue;
        const reminderType = days === 0 ? 'due-today' : 'upcoming';
        const logKey = `${sub.id}:${bill.key}:${reminderType}`; if (data.notificationLog[logKey]) continue;
        const dateText = days === 0 ? 'vence hoje' : days === 1 ? 'vence amanhã' : `vence em ${days} dias`;
        const payload = JSON.stringify({ title: `Lembrete de conta · ${bill.description}`, body: `${bill.category} · ${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(bill.amount)} · ${dateText}`, tag: `finora-${bill.key}-${reminderType}`, url: `${sub.appUrl || 'http://127.0.0.1:5173'}/?page=bills` });
        try { await webpush.sendNotification(sub, payload); data.notificationLog[logKey] = new Date().toISOString(); }
        catch (error) { if ([404, 410].includes(error.statusCode)) data.subscriptions = data.subscriptions.filter(entry => entry.id !== sub.id); else console.error('Falha ao enviar lembrete:', error.message); }
      }
      await writeStore(data);
    });
  } catch (error) { console.error('Falha ao verificar contas a vencer:', error.message); }
  finally { sendDueReminders.running = false; }
}

app.get('/api/health', (_req, res) => res.json({ ok: true, supabaseConfigured, openFinanceConfigured: Boolean(process.env.PLUGGY_CLIENT_ID && process.env.PLUGGY_CLIENT_SECRET) }));
app.get('/api/cron/reminders', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'CRON_SECRET não está configurado.' });
  if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Não autorizado.' });
  try { await sendDueReminders(); return res.json({ ok: true }); }
  catch (error) { return res.status(500).json({ error: error.message || 'Não foi possível verificar os lembretes.' }); }
});
app.use('/api', async (req, res, next) => {
  if (req.path === '/health' || req.path === '/cron/reminders') return next();
  if (!supabaseConfigured) return res.status(503).json({ error: 'Configure VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY no arquivo .env.' });
  const token = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token || token.length > 8192) return res.status(401).json({ error: 'Entre na sua conta para acessar seus dados.' });
  try {
    const cacheKey = createHash('sha256').update(token).digest('hex'); let session = authSessionCache.get(cacheKey);
    if (!session || session.expiresAt <= Date.now()) {
      const authClient = createClient(supabaseUrl, supabaseAnonKey, { auth: { autoRefreshToken: false, persistSession: false } });
      const { data: { user }, error } = await authClient.auth.getUser(token);
      if (error || !user) return res.status(401).json({ error: 'Sua sessão expirou. Entre novamente.' });
      session = { userId: user.id, email: user.email, supabase: createClient(supabaseUrl, supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { autoRefreshToken: false, persistSession: false } }), expiresAt: Date.now() + 30_000 };
      if (authSessionCache.size > 500) for (const [key, value] of authSessionCache) if (value.expiresAt <= Date.now()) authSessionCache.delete(key);
      authSessionCache.set(cacheKey, session);
    }
    requestContext.run({ userId: session.userId, email: session.email, supabase: session.supabase }, next);
  } catch { return res.status(401).json({ error: 'Não foi possível validar sua sessão Supabase.' }); }
});
app.get('/api/bootstrap', wrap(async (_req, res) => {
  const data = await readStore(), manual = data.transactions.filter(tx => tx.source === 'manual'), imported = data.transactions.filter(tx => tx.source === 'open-finance'), duplicates = [];
  for (const local of manual) for (const bank of imported) {
    if (local.type !== bank.type || Math.abs(Number(local.amount) - Number(bank.amount)) > 0.01) continue;
    const days = Math.abs(daysBetween(local.date, bank.date)); if (days > 3) continue;
    const a = normalizeMerchant(local.description), b = normalizeMerchant(bank.description);
    const similarity = a === b ? 1 : a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a)) ? .8 : 0;
    if (similarity) duplicates.push({ manualId: local.id, importedId: bank.id, description: local.description, importedDescription: bank.description, amount: local.amount, date: local.date, importedDate: bank.date, confidence: days === 0 && similarity === 1 ? 'high' : 'possible' });
  }
  res.json({ transactions: data.transactions, accounts: data.items.map(item => ({ id: item.id, connector: item.connector || 'Instituição conectada', status: item.status || 'UPDATED', updatedAt: item.updatedAt || item.createdAt })), goals: data.goals, assets: { accounts: data.financialAccounts, investments: data.investments, loans: data.loans, updatedAt: data.assetsUpdatedAt }, duplicates, categoryRules: data.categoryRules });
}));
app.get('/api/transactions', wrap(async (_req, res) => res.json((await readStore()).transactions)));
app.get('/api/categories/rules', wrap(async (_req, res) => res.json((await readStore()).categoryRules)));
app.post('/api/categories/rules', wrap(async (req, res) => {
  const merchant = String(req.body?.merchant || '').trim(), category = normalizeCategory(req.body?.category);
  if (merchant.length < 2 || merchant.length > 80 || !CATEGORIES.includes(category) || ['Salário','Freelancer'].includes(category)) return res.status(400).json({ error: 'Informe um estabelecimento e uma categoria válidos.' });
  const data = await readStore(), normalized = normalizeMerchant(merchant);
  const rule = data.categoryRules.find(entry => normalizeMerchant(entry.merchant) === normalized);
  if (rule) rule.category = category; else data.categoryRules.push({ id: randomUUID(), merchant, category });
  data.transactions = data.transactions.map(tx => normalizeMerchant(tx.description).includes(normalized) ? { ...tx, category } : tx);
  await writeStore(data); res.status(201).json(data.categoryRules.find(entry => normalizeMerchant(entry.merchant) === normalized));
}));
app.delete('/api/categories/rules/:id', wrap(async (req, res) => { const data = await readStore(); data.categoryRules = data.categoryRules.filter(rule => rule.id !== req.params.id); await writeStore(data); res.status(204).end(); }));
app.get('/api/reconciliation/duplicates', wrap(async (_req, res) => {
  const { transactions } = await readStore(), manual = transactions.filter(tx => tx.source === 'manual'), imported = transactions.filter(tx => tx.source === 'open-finance'), pairs = [];
  for (const local of manual) for (const bank of imported) {
    if (local.type !== bank.type || Math.abs(Number(local.amount) - Number(bank.amount)) > 0.01) continue;
    const days = Math.abs(daysBetween(local.date, bank.date)); if (days > 3) continue;
    const a = normalizeMerchant(local.description), b = normalizeMerchant(bank.description);
    const similarity = a === b ? 1 : a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a)) ? .8 : 0;
    if (similarity) pairs.push({ manualId: local.id, importedId: bank.id, description: local.description, importedDescription: bank.description, amount: local.amount, date: local.date, importedDate: bank.date, confidence: days === 0 && similarity === 1 ? 'high' : 'possible' });
  }
  res.json(pairs);
}));
app.get('/api/open-finance/assets', wrap(async (_req, res) => { const data = await readStore(); res.json({ accounts: data.financialAccounts, investments: data.investments, loans: data.loans, updatedAt: data.assetsUpdatedAt }); }));
app.get('/api/goals', wrap(async (_req, res) => res.json((await readStore()).goals || [])));
app.post('/api/goals', wrap(async (req, res) => {
  const { name, target } = req.body || {};
  if (!String(name || '').trim() || !Number.isFinite(Number(target)) || Number(target) <= 0) return res.status(400).json({ error: 'Informe o nome e um valor de meta positivo.' });
  const data = await readStore(); const goal = { id: randomUUID(), name: String(name).trim().slice(0, 80), target: Number(target), saved: 0 };
  data.goals = data.goals || []; data.goals.push(goal); await writeStore(data); res.status(201).json(goal);
}));
app.patch('/api/goals/:id', wrap(async (req, res) => {
  const { name, target } = req.body || {};
  if (!String(name || '').trim() || !Number.isFinite(Number(target)) || Number(target) <= 0) return res.status(400).json({ error: 'Informe o nome e um valor de meta positivo.' });
  const data = await readStore(), goal = (data.goals || []).find(item => item.id === req.params.id);
  if (!goal) return res.status(404).json({ error: 'Meta não encontrada.' });
  goal.name = String(name).trim().slice(0, 80); goal.target = Number(target); await writeStore(data); res.json(goal);
}));
app.post('/api/goals/:id/deposits', wrap(async (req, res) => {
  const amount = Number(req.body?.amount); if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Informe um aporte positivo.' });
  const data = await readStore(); const goal = (data.goals || []).find(item => item.id === req.params.id);
  if (!goal) return res.status(404).json({ error: 'Meta não encontrada.' });
  goal.saved = Number(goal.saved || 0) + amount; await writeStore(data); res.json(goal);
}));
app.delete('/api/goals/:id', wrap(async (req, res) => {
  const data = await readStore(); const goals = data.goals || [];
  if (!goals.some(goal => goal.id === req.params.id)) return res.status(404).json({ error: 'Meta não encontrada.' });
  data.goals = goals.filter(goal => goal.id !== req.params.id); await writeStore(data); res.status(204).end();
}));
app.get('/api/budgets/:month', wrap(async (req, res) => res.json((await readStore()).budgets[req.params.month] || {})));
app.put('/api/budgets/:month/:category', wrap(async (req, res) => {
  const { month, category } = req.params, amount = Number(req.body?.amount);
  if (!/^\d{4}-\d{2}$/.test(month) || !/^[\p{L}0-9 _-]{1,40}$/u.test(category) || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Informe uma categoria e um limite mensal válido.' });
  const data = await readStore(); data.budgets[month] = data.budgets[month] || {}; data.budgets[month][category] = amount; await writeStore(data); res.json({ category, amount });
}));
app.delete('/api/budgets/:month/:category', wrap(async (req, res) => {
  const data = await readStore(), month = req.params.month, category = req.params.category;
  if (data.budgets[month]) { delete data.budgets[month][category]; if (!Object.keys(data.budgets[month]).length) delete data.budgets[month]; }
  await writeStore(data); res.status(204).end();
}));
app.get('/api/bills/rules', wrap(async (_req, res) => res.json((await readStore()).billRules)));
app.post('/api/bills/rules', wrap(async (req, res) => {
  const { description, amount, category, day, startDate, frequency, installmentsTotal } = req.body || {};
  const [year, month, date] = String(startDate || '').split('-').map(Number);
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Number.isInteger(day) || day < 1 || day > 31 || !['once','monthly','installment'].includes(frequency) || !year || month < 1 || month > 12 || date < 1 || date > 31 || (frequency === 'installment' && (!Number.isInteger(installmentsTotal) || installmentsTotal < 2 || installmentsTotal > 48))) return res.status(400).json({ error: 'Confira descrição, valor, vencimento e recorrência.' });
  const data = await readStore(); const rule = { id: randomUUID(), description: String(description).trim().slice(0, 100), amount: Number(amount), category: normalizeCategory(category || 'Outros'), day, startDate: `${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(date).padStart(2,'0')}`, frequency, installmentsTotal: frequency === 'installment' ? installmentsTotal : null, active: true };
  data.billRules.push(rule); await writeStore(data); res.status(201).json(rule);
}));
app.patch('/api/bills/rules/:id', wrap(async (req, res) => {
  const { description, amount, category, day, startDate, frequency, installmentsTotal } = req.body || {};
  const [year, month, date] = String(startDate || '').split('-').map(Number);
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Number.isInteger(day) || day < 1 || day > 31 || !['once','monthly','installment'].includes(frequency) || !year || month < 1 || month > 12 || date < 1 || date > 31 || (frequency === 'installment' && (!Number.isInteger(installmentsTotal) || installmentsTotal < 2 || installmentsTotal > 48))) return res.status(400).json({ error: 'Confira descrição, valor, vencimento e recorrência.' });
  const data = await readStore(), rule = data.billRules.find(entry => entry.id === req.params.id);
  if (!rule) return res.status(404).json({ error: 'Regra de conta não encontrada.' });
  Object.assign(rule, { description: String(description).trim().slice(0, 100), amount: Number(amount), category: normalizeCategory(category || 'Outros'), day, startDate: `${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(date).padStart(2,'0')}`, frequency, installmentsTotal: frequency === 'installment' ? installmentsTotal : null });
  await writeStore(data); res.json(rule);
}));
app.delete('/api/bills/rules/:id', wrap(async (req, res) => {
  const data = await readStore(), id = req.params.id, rule = data.billRules.find(entry => entry.id === id);
  if (!rule) return res.status(404).json({ error: 'Regra de conta não encontrada.' });
  const keys = Object.keys(data.billPayments).filter(key => key.startsWith(`${id}:`));
  keys.forEach(key => { if (!data.billPayments[key]?.paid) delete data.billPayments[key]; });
  data.billRules = data.billRules.filter(entry => entry.id !== id); data.notificationLog = Object.fromEntries(Object.entries(data.notificationLog).filter(([key]) => !key.includes(`:${id}:`)));
  await writeStore(data); res.status(204).end();
}));
app.get('/api/bills', wrap(async (req, res) => res.json(billInstances(await readStore(), req.query.month))));
app.patch('/api/bills/:key', wrap(async (req, res) => {
  const key = req.params.key, paid = req.body?.paid;
  if (typeof paid !== 'boolean') return res.status(400).json({ error: 'Informe o estado de pagamento.' });
  const data = await readStore(), bill = billInstances(data, key.split(':').at(-1)).find(item => item.key === key);
  if (!bill) return res.status(404).json({ error: 'Conta agendada não encontrada.' });
  if (paid) {
    let tx = data.transactions.find(item => item.id === `scheduled-${key}`);
    if (!tx) { tx = { id: `scheduled-${key}`, description: bill.description, amount: bill.amount, date: bill.date, category: bill.category, type: 'expense', source: 'scheduled', billKey: key }; data.transactions.push(tx); }
    data.billPayments[key] = { paid: true, transactionId: tx.id, paidAt: new Date().toISOString() };
  } else {
    const transactionId = data.billPayments[key]?.transactionId;
    if (transactionId && data.transactions.some(item => item.id === transactionId && item.source === 'scheduled')) data.transactions = data.transactions.filter(item => item.id !== transactionId);
    data.billPayments[key] = { paid: false };
  }
  await writeStore(data); res.json({ ...bill, paid });
}));
app.get('/api/push/public-key', (_req, res) => pushConfigured ? res.json({ key: process.env.VAPID_PUBLIC_KEY }) : res.status(503).json({ error: 'Configure as chaves VAPID no .env para ativar lembretes com o app fechado.' }));
app.post('/api/push/subscribe', wrap(async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ error: 'Configure as chaves VAPID no .env para ativar notificações.' });
  const subscription = req.body?.subscription;
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth || typeof subscription.endpoint !== 'string' || subscription.endpoint.length > 2048) return res.status(400).json({ error: 'Assinatura de notificação inválida.' });
  const data = await readStore(), existing = data.subscriptions.find(item => item.endpoint === subscription.endpoint);
  let appUrl; try { appUrl = new URL(req.body?.appUrl); } catch { return res.status(400).json({ error: 'Endereço do app inválido.' }); }
  if (req.get('origin') !== appUrl.origin || (appUrl.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(appUrl.hostname))) return res.status(400).json({ error: 'A assinatura deve vir da origem segura do aplicativo.' });
  const saved = { id: existing?.id || randomUUID(), endpoint: subscription.endpoint, keys: subscription.keys, appUrl: appUrl.origin, reminderDays: 3 };
  if (existing) Object.assign(existing, saved); else data.subscriptions.push(saved);
  await writeStore(data); res.json({ ok: true, reminderDays: saved.reminderDays });
}));
app.delete('/api/push/subscribe', wrap(async (req, res) => {
  const endpoint = req.body?.endpoint, data = await readStore(); data.subscriptions = data.subscriptions.filter(item => item.endpoint !== endpoint); await writeStore(data); res.status(204).end();
}));
app.post('/api/transactions', wrap(async (req, res) => {
  const { description, amount, date, category, type } = req.body || {};
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Confira descrição, valor, data e tipo.' });
  const data = await readStore();
  const cleanDescription = String(description).trim().slice(0, 100);
  const tx = { id: randomUUID(), description: cleanDescription, amount: Number(amount), date, category: type === 'expense' ? categoryFor(data, cleanDescription, category) : normalizeCategory(category || 'Salário'), type, source: 'manual' };
  data.transactions.unshift(tx); await writeStore(data); res.status(201).json(tx);
}));
app.patch('/api/transactions/:id', wrap(async (req, res) => {
  const { description, amount, date, category, type } = req.body || {};
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Confira descrição, valor, data e tipo.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (transaction.source === 'scheduled') return res.status(409).json({ error: 'Este lançamento é agendado e deve ser alterado pelo calendário.' });
  transaction.description = String(description).trim().slice(0, 100);
  transaction.amount = Number(amount);
  transaction.date = date;
  transaction.type = type;
  transaction.category = type === 'expense' ? normalizeCategory(category) : normalizeCategory(category || 'Salário');
  await writeStore(data); res.json(transaction);
}));
app.post('/api/transactions/import-legacy', wrap(async (req, res) => {
  const rows = req.body?.transactions;
  const incomingGoals = Array.isArray(req.body?.goals) ? req.body.goals : [];
  if (!Array.isArray(rows) || rows.length > 5000 || incomingGoals.length > 300) return res.status(400).json({ error: 'Arquivo legado inválido ou grande demais.' });
  const data = await readStore(); const known = new Set(data.transactions.map(tx => tx.id)); let added = 0;
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || known.has(row.id) || !String(row.description || '').trim() || !Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(row.date || '') || !['income','expense'].includes(row.type)) continue;
    data.transactions.push({ id: row.id, description: String(row.description).trim().slice(0,100), amount: Number(row.amount), date: row.date, category: normalizeCategory(row.category || (row.type === 'income' ? 'Salário' : 'Outros')), type: row.type, source: 'manual', paid: Boolean(row.paid) });
    known.add(row.id); added++;
  }
  data.goals = data.goals || []; const knownGoals = new Set(data.goals.map(goal => goal.id));
  for (const goal of incomingGoals) {
    if (!goal || typeof goal.id !== 'string' || knownGoals.has(goal.id) || !String(goal.name || '').trim() || !Number.isFinite(Number(goal.target)) || Number(goal.target) <= 0) continue;
    data.goals.push({ id: goal.id, name: String(goal.name).trim().slice(0,80), target: Number(goal.target), saved: Math.max(0,Number(goal.saved)||0) }); knownGoals.add(goal.id);
  }
  await writeStore(data); res.json({ added });
}));
app.patch('/api/transactions/:id/category', wrap(async (req, res) => {
  const category = normalizeCategory(req.body?.category);
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: 'Selecione uma categoria válida.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  transaction.category = category; await writeStore(data); res.json(transaction);
}));
app.patch('/api/transactions/:id/included', wrap(async (req, res) => {
  if (typeof req.body?.included !== 'boolean') return res.status(400).json({ error: 'Informe se o gasto deve entrar nos totais.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (transaction.source !== 'open-finance' || transaction.type !== 'expense') return res.status(409).json({ error: 'A opção só se aplica às despesas importadas pelo Open Finance.' });
  transaction.includedInTotals = req.body.included;
  await writeStore(data); res.json(transaction);
}));
app.delete('/api/transactions/:id', wrap(async (req, res) => {
  const data = await readStore(); const item = data.transactions.find(tx => tx.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (item.source === 'open-finance') return res.status(409).json({ error: 'Lançamentos importados são preservados como histórico.' });
  if (item.source === 'scheduled') return res.status(409).json({ error: 'Altere o pagamento pelo calendário de contas.' });
  data.transactions = data.transactions.filter(tx => tx.id !== req.params.id); await writeStore(data); res.status(204).end();
}));
app.post('/api/open-finance/connect-token', wrap(async (_req, res) => {
  const result = await pluggy('/connect_token', { method: 'POST', body: JSON.stringify({ options: { clientUserId: requestContext.getStore()?.userId || 'finora-local-user' } }) });
  res.json({ accessToken: result.accessToken });
}));
app.post('/api/open-finance/items', wrap(async (req, res) => {
  const id = String(req.body?.itemId || ''); if (!/^[\w-]{8,100}$/.test(id)) return res.status(400).json({ error: 'Identificador de conexão inválido.' });
  const store = await readStore();
  if (!store.items.some(item => item.id === id)) { store.items.push({ id, createdAt: new Date().toISOString() }); await writeStore(store); }
  res.status(201).json({ ok: true });
}));
app.get('/api/open-finance/items', wrap(async (_req, res) => {
  const store = await readStore();
  const items = await Promise.all(store.items.map(async entry => {
    const item = await pluggy(`/items/${encodeURIComponent(entry.id)}`);
    return { id: item.id, connector: item.connector?.name || item.connectorName || 'Instituição conectada', status: item.status, updatedAt: item.updatedAt };
  })); res.json(items);
}));
app.post('/api/open-finance/sync', wrap(async (_req, res) => {
  const store = await readStore(); let added = 0, updated = 0, refreshRequested = false; const syncedAccounts = [], syncedInvestments = [], syncedLoans = [], unavailableLoanItems = [];
  if (_req.body?.requestInstitutionSync !== false) {
    const now = Date.now(), minimumInterval = 60 * 60 * 1000;
    for (const item of store.items) {
      const lastRequestedAt = Date.parse(item.lastSyncRequestedAt || '');
      if (Number.isFinite(lastRequestedAt) && now - lastRequestedAt < minimumInterval) continue;
      await pluggy(`/items/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({}) });
      item.lastSyncRequestedAt = new Date(now).toISOString();
      refreshRequested = true;
    }
  }
  const fetchAll = async pathname => {
    const url = new URL(pathname, 'https://api.pluggy.ai'), results = []; url.searchParams.set('pageSize', '100');
    for (let page = 1; page <= 100; page++) { url.searchParams.set('page', String(page)); const response = await pluggy(`${url.pathname}${url.search}`), rows = Array.isArray(response) ? response : response.results || []; results.push(...rows); if (page >= Number(response.totalPages || 1) || !rows.length) break; }
    return results;
  };
  const transactionIndices = new Map(store.transactions.map((transaction, index) => [transaction.id, index]));
  for (const item of store.items) {
    const itemPath = `/items/${encodeURIComponent(item.id)}`;
    const [detailsResult, accountsResult, investmentsResult, loansResult] = await Promise.allSettled([
      pluggy(itemPath),
      fetchAll(`/accounts?itemId=${encodeURIComponent(item.id)}`),
      fetchAll(`/investments?itemId=${encodeURIComponent(item.id)}`),
      fetchAll(`/loans?itemId=${encodeURIComponent(item.id)}`)
    ]);
    if (detailsResult.status === 'fulfilled') { const details = detailsResult.value; item.connector = details.connector?.name || details.connectorName || item.connector || 'Instituição conectada'; item.status = details.status || item.status || 'UPDATED'; item.updatedAt = details.updatedAt || new Date().toISOString(); }
    if (accountsResult.status === 'rejected') throw accountsResult.reason;
    const accounts = accountsResult.value;
    if (investmentsResult.status === 'fulfilled') syncedInvestments.push(...investmentsResult.value.map(asset => ({ id: asset.id, itemId: item.id, name: asset.name || asset.subtype || 'Investimento', type: asset.type || 'OTHER', subtype: asset.subtype || '', balance: Number(asset.balance ?? asset.amountWithdrawal ?? asset.amount) || 0, currencyCode: asset.currencyCode || 'BRL', date: asset.date || null, status: asset.status || null })));
    else if (![400, 403, 404].includes(investmentsResult.reason.status)) throw investmentsResult.reason;
    if (loansResult.status === 'fulfilled') syncedLoans.push(...loansResult.value.map(loan => ({ id: loan.id, itemId: item.id, name: loan.productName || loan.kind || 'Crédito contratado', kind: loan.kind || 'LOAN', balance: loan.payments?.contractOutstandingBalance == null ? null : Number(loan.payments.contractOutstandingBalance), contractAmount: Number(loan.contractAmount) || 0, currencyCode: loan.currencyCode || 'BRL', remainingInstallments: Number(loan.installments?.contractRemainingNumber) || 0, updatedAt: loan.date || null })));
    else if ([400, 403, 404].includes(loansResult.reason.status)) unavailableLoanItems.push(item.id); else throw loansResult.reason;
    const realtimeBalances = await Promise.all(accounts.map(async account => {
      try { return await pluggy(`/accounts/${encodeURIComponent(account.id)}/balance`); } catch { return null; }
    }));
    accounts.forEach((account, index) => {
      const liveBalance = realtimeBalances[index]?.balance;
      const balance = liveBalance != null && Number.isFinite(Number(liveBalance)) ? Number(liveBalance) : account.balance == null || !Number.isFinite(Number(account.balance)) ? null : Number(account.balance);
      syncedAccounts.push({ id: account.id, itemId: item.id, connector: accountInstitution(account, item.connector || 'Instituição conectada'), provider: item.connector || null, name: account.name || account.marketingName || 'Conta', type: account.type, subtype: account.subtype, number: String(account.number || '').slice(-4), balance, currencyCode: realtimeBalances[index]?.currencyCode || account.currencyCode || 'BRL', creditData: account.creditData ? { brand: account.creditData.brand, availableCreditLimit: account.creditData.availableCreditLimit, creditLimit: account.creditData.creditLimit, balanceDueDate: account.creditData.balanceDueDate, minimumPayment: account.creditData.minimumPayment, status: account.creditData.status } : null, bankData: account.bankData ? { closingBalance: realtimeBalances[index]?.closingBalance ?? account.bankData.closingBalance, automaticallyInvestedBalance: realtimeBalances[index]?.automaticallyInvestedBalance ?? account.bankData.automaticallyInvestedBalance, overdraftUsedLimit: account.bankData.overdraftUsedLimit } : null });
    });
    const transactionPages = await Promise.all(accounts.map(async account => {
      const rows = []; let cursor = '';
      for (let page = 0; page < 20; page++) {
        const response = await pluggy(`/v2/transactions?accountId=${encodeURIComponent(account.id)}${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`);
        rows.push(...(response.results || []));
        if (!response.next) break;
        const next = new URL(response.next, 'https://api.pluggy.ai'); cursor = new URLSearchParams(next.search).get('after') || '';
      }
      return rows;
    }));
    for (const rows of transactionPages) for (const row of rows) {
      const id = `of-${row.id}`;
      const rawAmount = Number(row.amount || 0), amount = Math.abs(rawAmount);
      if (!amount || !row.date) continue;
      const description = String(row.description || row.merchant?.name || 'Transação bancária').slice(0, 100), direction = String(row.type || '').toUpperCase(), type = direction === 'DEBIT' ? 'expense' : direction === 'CREDIT' ? 'income' : rawAmount < 0 ? 'expense' : 'income';
      const transactionDate = String(row.date || '');
      const date = transactionDate.includes('T') ? dateKey(new Date(transactionDate)) : transactionDate.slice(0, 10);
      const previous = transactionIndices.has(id) ? store.transactions[transactionIndices.get(id)] : null;
      const transferDetails = [row.category, row.description, row.descriptionRaw, row.operationType, row.paymentData?.reason].filter(Boolean).join(' ');
      const isTransfer = /same\s*person\s*transfer|transfer(?:e|ê)ncia\s+(?:entre\s+)?(?:minhas\s+)?contas\s+pr[oó]prias|transfer(?:e|ê)ncia\s+de\s+mesma\s+titularidade/i.test(transferDetails);
      const transaction = { id, description, amount, date, category: type === 'expense' ? categoryFor(store, description, row.category || 'Outros') : normalizeCategory(row.category || 'Outros'), type, isTransfer, includedInTotals: type !== 'expense' || previous?.includedInTotals === true, status: row.status || 'POSTED', source: 'open-finance', account: row.accountId || null, itemId: item.id };
      const existingIndex = transactionIndices.get(id);
      if (existingIndex === undefined) { transactionIndices.set(id, store.transactions.length); store.transactions.push(transaction); added++; }
      else { store.transactions[existingIndex] = { ...store.transactions[existingIndex], ...transaction }; updated++; }
    }
  }
  store.financialAccounts = syncedAccounts; store.investments = syncedInvestments; store.loans = syncedLoans; store.assetsUpdatedAt = new Date().toISOString();
  await writeStore(store); res.json({ added, updated, refreshRequested, assetsUpdatedAt: store.assetsUpdatedAt, unavailableLoanItems });
}));
app.delete('/api/open-finance/items/:id', wrap(async (req, res) => {
  const store = await readStore(); const id = req.params.id;
  await pluggy(`/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
  store.items = store.items.filter(item => item.id !== id);
  store.transactions = store.transactions.filter(tx => tx.itemId !== id);
  store.financialAccounts = store.financialAccounts.filter(account => account.itemId !== id);
  store.investments = store.investments.filter(investment => investment.itemId !== id);
  store.loans = store.loans.filter(loan => loan.itemId !== id);
  await writeStore(store); res.status(204).end();
}));

app.use('/api', (_req, res) => res.status(404).json({ error: 'Rota da API não encontrada.' }));
app.use((error, req, res, next) => { if (req.path.startsWith('/api')) return res.status(error.status || 500).json({ error: error.message || 'Erro interno da API.' }); next(error); });

export { sendDueReminders };
export default app;

if (process.env.VERCEL) {
  // Vercel serves the Vite build separately and invokes this Express app as a Function.
} else {
  app.use(express.static(path.join(here, '../dist')));
  app.use((_req, res) => res.sendFile(path.join(here, '../dist/index.html'), error => { if (error) res.status(404).send('Execute npm run build antes de abrir a versão de produção.'); }));
  app.listen(port, host, () => {
    console.log(`Finora disponível em http://${host}:${port}`);
    if (pushConfigured) { sendDueReminders(); setInterval(sendDueReminders, 60_000).unref(); }
  });
}
