import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createClient } from '@supabase/supabase-js';
import { rateLimit } from 'express-rate-limit';
import * as webpush from 'web-push';
import { CATEGORIES, isIncomeCategory, normalizeCategory } from '../shared/categories.js';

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
const storeReadCache = new Map();
const STORE_READ_CACHE_TTL_MS = 1_500;
const STORE_READ_CACHE_MAX_USERS = 300;
const loginAttemptStates = new Map();
const loginUnlockTokens = new Map();
app.use(helmet({ contentSecurityPolicy: false }));
const localOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:3001', 'http://localhost:3001'];
const vercelOrigins = [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL].filter(Boolean).map(value => `https://${value}`);
app.use(cors({ origin(origin, callback) { let trustedDevOrigin = false; if (origin) { try { const url = new URL(origin), host = url.hostname; const octets = host.split('.').map(Number); const privateLan = octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255) && (octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 169 && octets[1] === 254)); trustedDevOrigin = url.protocol === 'http:' && (['localhost','127.0.0.1'].includes(host) || privateLan) && (!url.port || /^\d+$/.test(url.port)); } catch {} } if (!origin || localOrigins.includes(origin) || trustedDevOrigin || vercelOrigins.includes(origin) || origin === process.env.APP_ORIGIN) return callback(null, true); callback(new Error('Origem não autorizada pela API.')); } }));
const limitResponse = { error: 'Muitas solicitações em pouco tempo. Aguarde um pouco e tente novamente.' };
const isPluggyWebhook = req => req.originalUrl?.split('?')[0] === '/api/open-finance/webhook';
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false, message: limitResponse, skip: req => req.path === '/health' || isPluggyWebhook(req) });
const expensiveLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Limite de sincronizações atingido. Aguarde 10 minutos para tentar novamente.' } });
app.use('/api', apiLimiter);
app.use('/api/open-finance', (req, res, next) => isPluggyWebhook(req) || !['POST','PATCH','DELETE'].includes(req.method) ? next() : expensiveLimiter(req, res, next));
app.use(express.json({ limit: '10mb', verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));

const emptyStore = () => ({ transactions: [], items: [], goals: [], budgets: {}, billRules: [], billPayments: {}, subscriptions: [], notificationLog: {}, categoryRules: [], financialAccounts: [], investments: [], loans: [], assetsUpdatedAt: null });
function normalizeStore(data = {}) {
  const empty = emptyStore();
  const transactions = Array.isArray(data.transactions) ? data.transactions : [];
  const seenExternalIds = new Set();
  const uniqueTransactions = transactions.filter(transaction => {
    if (transaction.source !== 'open-finance') return true;
    const externalId = transaction.external_id || transaction.id?.replace(/^of-/, '');
    if (!externalId) return true;
    if (seenExternalIds.has(externalId)) return false;
    seenExternalIds.add(externalId);
    transaction.external_id = externalId;
    return true;
  });
  return { ...empty, ...data,
    transactions: uniqueTransactions, items: Array.isArray(data.items) ? data.items : [], goals: Array.isArray(data.goals) ? data.goals : [],
    budgets: data.budgets && typeof data.budgets === 'object' ? data.budgets : {}, billRules: Array.isArray(data.billRules) ? data.billRules : [], billPayments: data.billPayments && typeof data.billPayments === 'object' ? data.billPayments : {},
    subscriptions: Array.isArray(data.subscriptions) ? data.subscriptions : [], notificationLog: data.notificationLog && typeof data.notificationLog === 'object' ? data.notificationLog : {}, categoryRules: Array.isArray(data.categoryRules) ? data.categoryRules : [],
    financialAccounts: Array.isArray(data.financialAccounts) ? data.financialAccounts : [], investments: Array.isArray(data.investments) ? data.investments : [], loans: Array.isArray(data.loans) ? data.loans : [], assetsUpdatedAt: data.assetsUpdatedAt || null,
    billLinkRules: Array.isArray(data.billLinkRules) ? data.billLinkRules : [] };
}
async function readStore() {
  const context = requestContext.getStore();
  if (!context?.userId || !context.supabase) throw new Error('Sessão Supabase ausente.');
  const { data, error } = await context.supabase.from('finora_user_data').select('data').eq('user_id', context.userId).maybeSingle();
  if (error) { const failure = new Error(error.message); failure.status = 503; throw failure; }
  return normalizeStore(data?.data || {});
}
async function readStoreCached() {
  const context = requestContext.getStore();
  if (!context?.userId) throw new Error('Sessão Supabase ausente.');
  const now = Date.now();
  const cached = storeReadCache.get(context.userId);
  if (cached?.data && cached.expiresAt > now) return structuredClone(cached.data);
  if (cached?.pending) return structuredClone(await cached.pending);

  const entry = { expiresAt: 0, data: null, pending: null };
  entry.pending = readStore().then(data => {
    entry.data = data;
    entry.expiresAt = Date.now() + STORE_READ_CACHE_TTL_MS;
    return data;
  }).finally(() => { entry.pending = null; });
  storeReadCache.set(context.userId, entry);
  if (storeReadCache.size > STORE_READ_CACHE_MAX_USERS) {
    for (const [userId, value] of storeReadCache) {
      if (!value.pending && value.expiresAt <= Date.now()) storeReadCache.delete(userId);
    }
    while (storeReadCache.size > STORE_READ_CACHE_MAX_USERS) storeReadCache.delete(storeReadCache.keys().next().value);
  }
  return structuredClone(await entry.pending);
}
async function writeStore(data) {
  const context = requestContext.getStore();
  if (!context?.userId || !context.supabase) throw new Error('Sessão Supabase ausente.');
  const { error } = await context.supabase.from('finora_user_data').upsert({ user_id: context.userId, data, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  if (error) { const failure = new Error(error.message); failure.status = 503; throw failure; }
  storeReadCache.delete(context.userId);
}
async function registerExternalIds(transactions) {
  const context = requestContext.getStore();
  if (!context?.userId || !context.supabase) throw new Error('Sessão Supabase ausente.');
  const rows = transactions.filter(transaction => transaction.source === 'open-finance' && transaction.external_id).map(transaction => ({ user_id: context.userId, external_id: transaction.external_id, transaction_id: transaction.id, updated_at: new Date().toISOString() }));
  for (let offset = 0; offset < rows.length; offset += 500) {
    const { error } = await context.supabase.from('finora_transaction_external_ids').upsert(rows.slice(offset, offset + 500), { onConflict: 'user_id,external_id' });
    if (error) { const failure = new Error(error.message); failure.status = 503; throw failure; }
  }
}
let apiKeyCache = { value: '', expires: 0 };
function localizePluggyError(message, codeDescription = '') {
  const source = String(message || '').trim();
  const normalized = source.toLowerCase();
  const code = String(codeDescription || '').toUpperCase();
  if (['ITEM_ALREADY_UPDATING', 'ITEM_IS_ALREADY_UPDATING'].includes(code)) return 'O banco já está sincronizando. Aguarde a conclusão para solicitar outra atualização.';
  if (code === 'CLIENT_IS_UPDATING_BEFORE_ALLOWED_FREQUENCY') return 'O banco foi atualizado recentemente e ainda não permite uma nova sincronização. Os dados disponíveis foram carregados.';
  if (code === 'ITEM_CREATION_LIMIT_EXCEEDED') return 'O limite de conexões bancárias desta aplicação foi atingido. Entre em contato com o suporte do Finora.';
  if (code === 'LAST_EXECUTION_HAD_LOGIN_ERROR') return 'A última sincronização falhou ao entrar na instituição. Reconecte o banco e confirme seus dados de acesso.';
  if (code === 'CLIENT_HAS_ITEM_UPDATES_DISABLED') return 'A instituição não permite atualizar esta conexão pelo aplicativo no momento. Tente novamente mais tarde.';
  if (/item\s+not\s+found/i.test(source)) return 'A conexão bancária não foi encontrada pela instituição. Reconecte o banco para continuar.';
  if (/item.*(?:can(?:not|'t)|cant)\s+be\s+updated/i.test(source)) return 'A conexão com este banco não pode ser atualizada no momento. Reconecte a instituição ou tente novamente mais tarde.';
  if (/invalid credentials|unauthori[sz]ed|authentication failed|invalid client/i.test(normalized)) return 'Não foi possível autenticar com a instituição financeira. Verifique a conexão e tente novamente.';
  if (/rate.?limit|too many requests/i.test(normalized)) return 'Muitas solicitações ao banco. Aguarde um pouco e tente novamente.';
  if (/[áàâãéêíóôõúç]/i.test(source) || /\b(não|falha|limite|conexão|instituição|banco|verifique|aguarde|tente)\b/i.test(source)) return source;
  return 'A instituição financeira não conseguiu concluir a solicitação. Tente novamente em instantes.';
}
async function pluggy(pathname, options = {}) {
  if (!process.env.PLUGGY_CLIENT_ID || !process.env.PLUGGY_CLIENT_SECRET) {
    const error = new Error('Configure PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET no arquivo .env para conectar o Open Finance.');
    error.status = 503; throw error;
  }
  if (!apiKeyCache.value || apiKeyCache.expires < Date.now()) {
    const auth = await fetch('https://api.pluggy.ai/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: process.env.PLUGGY_CLIENT_ID, clientSecret: process.env.PLUGGY_CLIENT_SECRET }) });
    const result = await auth.json();
    if (!auth.ok) { const error = new Error(localizePluggyError(result.message || 'Falha ao autenticar com a Pluggy.', result.codeDescription)); error.status = auth.status; error.codeDescription = result.codeDescription; throw error; }
    apiKeyCache = { value: result.apiKey, expires: Date.now() + 100 * 60 * 1000 };
  }
  const response = await fetch(`https://api.pluggy.ai${pathname}`, { ...options, headers: { 'X-API-KEY': apiKeyCache.value, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(localizePluggyError(body.message || 'A Pluggy não conseguiu concluir a solicitação.', body.codeDescription)); error.status = response.status; error.codeDescription = body.codeDescription; error.providerMessage = body.message || ''; throw error; }
  return body;
}
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(error => res.status(error.status || 500).json({ error: error.message || 'Erro interno.' }));
const normalizeMerchant = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');
function accountInstitution(account, fallback) {
  const candidates = [account.connector?.name, account.institution?.name, account.bankName, account.institutionName, account.connectorName, account.bank?.name];
  const explicit = candidates.find(value => value && !/^(meu\s*pluggy|pluggy|instituição conectada)$/i.test(String(value).trim()));
  if (explicit) return String(explicit).trim();
  const name = normalizeMerchant([account.name, account.marketingName, account.owner].filter(Boolean).join(' '));
  const banks = [['mercado pago','Mercado Pago'],['mercadopago','Mercado Pago'],['nubank','Nubank'],['nu pagamentos','Nubank'],['picpay','PicPay'],['itau','Itaú'],['iti','Itaú'],['banco do brasil','Banco do Brasil'],['bradesco','Bradesco'],['santander','Santander'],['banco inter','Inter'],['inter','Inter'],['caixa economica','Caixa'],['caixa','Caixa'],['c6 bank','C6 Bank'],['pagbank','PagBank'],['sicredi','Sicredi'],['sicoob','Sicoob']];
  const match = banks.find(([key]) => name.includes(key));
  const usableFallback = fallback && !/^(meu\s*pluggy|pluggy|instituição conectada)$/i.test(String(fallback).trim()) ? fallback : '';
  return match?.[1] || usableFallback || 'Instituição não identificada';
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
    const payment = data.billPayments[key], linked = data.transactions.find(tx => tx.id === payment?.transactionId && tx.source === 'open-finance' && tx.billKey === key && tx.status !== 'PENDING');
    return [{ key, ruleId: rule.id, description: rule.description, amount: rule.amount, category: normalizeCategory(rule.category), date, paid: Boolean(linked), transactionId: linked?.id || null, transactionDescription: linked?.description || null, frequency: rule.frequency, installment: rule.frequency === 'installment' ? delta + 1 : null, installmentsTotal: rule.frequency === 'installment' ? rule.installmentsTotal : null }];
  }).sort((a, b) => a.date.localeCompare(b.date));
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
function calendarCandidates(data, transaction) {
  const transactionDate = new Date(`${transaction.date}T12:00:00Z`);
  const monthKeys = [-1, 0, 1].map(offset => monthKey(new Date(Date.UTC(transactionDate.getUTCFullYear(), transactionDate.getUTCMonth() + offset, 1))));
  return monthKeys.flatMap(month => billInstances(data, month)).filter(bill => {
    const withinAmount = Math.abs(Number(transaction.amount) - Number(bill.amount)) <= Math.max(0.01, Number(bill.amount) * 0.05);
    return withinAmount && Math.abs(daysBetween(bill.date, transaction.date)) <= 3 && !bill.paid;
  });
}
function nearbyBillInstances(data, transaction) {
  const transactionDate = new Date(`${transaction.date}T12:00:00Z`);
  const months = [-1, 0, 1].map(offset => monthKey(new Date(Date.UTC(transactionDate.getUTCFullYear(), transactionDate.getUTCMonth() + offset, 1))));
  return months.flatMap(month => billInstances(data, month));
}
function applyBillLink(data, transaction, bill) {
  transaction.billOriginal ||= { category: transaction.category, includedInTotals: transaction.includedInTotals, isTransfer: transaction.isTransfer, type: transaction.type };
  transaction.billKey = bill.key;
  transaction.category = bill.category;
  transaction.includedInTotals = true;
  transaction.isTransfer = false;
  transaction.type = 'expense';
  delete transaction.billReviewCandidates;
  data.billPayments[bill.key] = { paid: true, transactionId: transaction.id, paidAt: new Date().toISOString() };
  return transaction;
}
function reconcileImportedExpense(data, transaction) {
  if (transaction.type !== 'expense' || transaction.status === 'PENDING' || transaction.isTransfer || transaction.billKey) return;
  const candidates = calendarCandidates(data, transaction);
  const description = normalizeMerchant(transaction.description);
  const learned = (data.billLinkRules || []).filter(rule => description.includes(normalizeMerchant(rule.merchant)));
  if (learned.length) {
    const preferredRule = learned.at(-1).billRuleId;
    const match = candidates.find(candidate => candidate.ruleId === preferredRule);
    if (match) { applyBillLink(data, transaction, match); return; }
  }
  const keywordMatches = candidates.filter(candidate => {
    const rule = data.billRules.find(entry => entry.id === candidate.ruleId);
    const keyword = normalizeMerchant(rule?.keyword || rule?.description);
    return keyword.length > 2 && description.includes(keyword);
  });
  if (keywordMatches.length === 1) { applyBillLink(data, transaction, keywordMatches[0]); return; }
  const exactMatches = nearbyBillInstances(data, transaction).filter(bill => !bill.paid && Math.abs(Number(transaction.amount) - Number(bill.amount)) < 0.01);
  if (exactMatches.length === 1) { applyBillLink(data, transaction, exactMatches[0]); return; }
  if (exactMatches.length > 1 && !keywordMatches.length) {
    transaction.billReviewCandidates = exactMatches.map(candidate => ({ key: candidate.key, description: candidate.description, amount: candidate.amount, date: candidate.date }));
    return;
  }
  const ranked = keywordMatches.length ? keywordMatches : candidates;
  if (!ranked.length) { delete transaction.billReviewCandidates; return; }
  if (ranked.length === 1) { applyBillLink(data, transaction, ranked[0]); return; }
  transaction.billReviewCandidates = ranked.map(candidate => ({ key: candidate.key, description: candidate.description, amount: candidate.amount, date: candidate.date }));
}
function reconcileImportedExpenses(data) {
  let changed = false;
  for (const transaction of data.transactions) {
    if (transaction.source !== 'open-finance') continue;
    const before = JSON.stringify([transaction.billKey || null, transaction.billReviewCandidates || null]);
    reconcileImportedExpense(data, transaction);
    if (before !== JSON.stringify([transaction.billKey || null, transaction.billReviewCandidates || null])) changed = true;
  }
  return changed;
}
function reconcileImportedTransfers(data) {
  const transactions = data.transactions.filter(transaction => transaction.source === 'open-finance' && transaction.status !== 'PENDING');
  let changed = false;
  for (const outgoing of transactions.filter(transaction => transaction.type === 'expense' && !transaction.isTransfer && !transaction.classificationOverride && !transaction.manualClassification)) {
    const incoming = transactions.find(transaction => {
      if (transaction.type !== 'income' || transaction.isTransfer || transaction.classificationOverride || transaction.manualClassification) return false;
      if (Math.abs(Number(transaction.amount) - Number(outgoing.amount)) > 0.01 || Math.abs(daysBetween(outgoing.date, transaction.date)) > 1) return false;
      const linkedAccounts = outgoing.account && transaction.account && outgoing.account !== transaction.account;
      const creditCardSettlement = normalizeCategory(outgoing.category) === 'Fatura' && normalizeCategory(transaction.category) === 'Fatura';
      return linkedAccounts || creditCardSettlement;
    });
    if (!incoming) continue;
    for (const transaction of [outgoing, incoming]) {
      if (transaction.type !== 'transfer' || !transaction.isTransfer) changed = true;
      transaction.type = 'transfer'; transaction.isTransfer = true; delete transaction.billReviewCandidates;
    }
  }
  return changed;
}
function upsertPluggyTransaction(data, item, row, email, transactionIndex) {
  const externalId = String(row.id || '');
  if (!externalId) return 'ignored';
  const transactionDate = String(row.date || '');
  const date = transactionDate.includes('T') ? dateKey(new Date(transactionDate)) : transactionDate.slice(0, 10);
  const rawAmount = Number(row.amount || 0), amount = Math.abs(rawAmount);
  if (!amount || !date) return 'ignored';
  const id = `of-${externalId}`;
  const description = String(row.description || row.merchant?.name || 'Transação bancária').slice(0, 100);
  const direction = String(row.type || '').toUpperCase();
  const type = direction === 'DEBIT' ? 'expense' : direction === 'CREDIT' ? 'income' : rawAmount < 0 ? 'expense' : 'income';
  const previousIndex = transactionIndex?.get(externalId) ?? data.transactions.findIndex(transaction => transaction.source === 'open-finance' && (transaction.external_id || transaction.id?.replace(/^of-/, '')) === externalId);
  const previous = previousIndex >= 0 ? data.transactions[previousIndex] : null;
  const transferDetails = [row.category, row.description, row.descriptionRaw, row.operationType, row.paymentData?.reason, row.paymentData?.payer?.name, row.paymentData?.receiver?.name, row.counterparty?.name].filter(Boolean).join(' ');
  const ownerEmail = String(email || '').toLowerCase();
  const counterparty = String(row.paymentData?.payer?.name || row.paymentData?.receiver?.name || row.counterparty?.name || '').toLowerCase();
  const ownerName = normalizeMerchant(requestContext.getStore()?.ownerName || '');
  const normalizedCounterparty = normalizeMerchant(counterparty);
  const emailName = normalizeMerchant(ownerEmail.split('@')[0]);
  const ownIdentityMatch = Boolean(counterparty && ((ownerEmail && counterparty === ownerEmail) || (emailName.length > 2 && normalizedCounterparty === emailName) || (ownerName.length > 2 && (normalizedCounterparty === ownerName || normalizedCounterparty.includes(ownerName)))));
  const bankCategory = normalizeCategory(row.category);
  const incomeCategory = isIncomeCategory(bankCategory) ? bankCategory : /salary|payroll|sal[aá]rio|folha/i.test(description) ? 'Salário' : /freelance|freelancer/i.test(description) ? 'Freelancer' : normalizeCategory(row.category || 'Outros');
  const classifyAsIncome = type === 'income' && isIncomeCategory(incomeCategory);
  const isTransfer = !classifyAsIncome && (ownIdentityMatch || /same\s*person\s*transfer|own\s+accounts?|transfer(?:e|ê)ncia\s+(?:entre\s+)?(?:minhas\s+)?contas\s+pr[oó]prias|transfer(?:e|ê)ncia\s+de\s+mesma\s+titularidade/i.test(transferDetails));
  const category = type === 'expense' ? categoryFor(data, description, row.category || 'Outros') : incomeCategory;
  const manualClassification = previous?.manualClassification === true;
  const preserveClassification = previous?.classificationOverride === true || manualClassification;
  const transaction = { id, external_id: externalId, description, amount, date, category: preserveClassification ? previous.category : category, type: preserveClassification ? previous.type : isTransfer ? 'transfer' : type, isTransfer: preserveClassification ? previous.isTransfer === true : isTransfer, includedInTotals: preserveClassification ? previous.includedInTotals : type !== 'expense' || previous?.includedInTotals === true, classificationOverride: previous?.classificationOverride === true || classifyAsIncome, manualClassification, status: row.status || 'POSTED', source: 'open-finance', account: row.accountId || null, itemId: item.id };
  if (previousIndex < 0) { data.transactions.push(transaction); transactionIndex?.set(externalId, data.transactions.length - 1); }
  else data.transactions[previousIndex] = { ...previous, ...transaction, category: previous.billKey ? previous.category : transaction.category, type: previous.billKey ? 'expense' : transaction.type, isTransfer: previous.billKey ? false : transaction.isTransfer, includedInTotals: previous.billKey ? true : transaction.includedInTotals, billKey: previous.billKey, billOriginal: previous.billOriginal };
  return previousIndex < 0 ? 'added' : 'updated';
}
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
        const notification = { id: logKey, title: `Lembrete de conta · ${bill.description}`, body: `${bill.category} · ${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(bill.amount)} · ${dateText}`, tag: `finora-${bill.key}-${reminderType}`, url: `${sub.appUrl || 'http://127.0.0.1:5173'}/?page=bills`, sentAt: new Date().toISOString(), read: false, billKey: bill.key };
        try { await webpush.sendNotification(sub, JSON.stringify(notification)); data.notificationLog[logKey] = notification; }
        catch (error) { if ([404, 410].includes(error.statusCode)) data.subscriptions = data.subscriptions.filter(entry => entry.id !== sub.id); else console.error('Falha ao enviar lembrete:', error.message); }
      }
      await writeStore(data);
    });
  } catch (error) { console.error('Falha ao verificar contas a vencer:', error.message); }
  finally { sendDueReminders.running = false; }
}

app.get('/api/health', (_req, res) => res.json({ ok: true, supabaseConfigured, openFinanceConfigured: Boolean(process.env.PLUGGY_CLIENT_ID && process.env.PLUGGY_CLIENT_SECRET) }));
app.post('/api/open-finance/webhook', wrap(async (req, res) => {
  const secret = process.env.PLUGGY_WEBHOOK_SECRET;
  if (!secret || !supabaseAdmin) return res.status(503).json({ error: 'Configure PLUGGY_WEBHOOK_SECRET e SUPABASE_SERVICE_ROLE_KEY para receber atualizações automáticas.' });
  const signature = String(req.get('x-pluggy-signature') || '').match(/t=(\d+),v1=([a-f0-9]+)/i);
  if (!signature || !req.rawBody || Math.abs(Date.now() / 1000 - Number(signature[1])) > 300) return res.status(401).json({ error: 'Assinatura do webhook inválida ou expirada.' });
  const expected = createHmac('sha256', secret).update(`${signature[1]}.`).update(req.rawBody).digest();
  const received = Buffer.from(signature[2], 'hex');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return res.status(401).json({ error: 'Assinatura do webhook inválida ou expirada.' });
  const event = req.body || {};
  if (event.clientId !== process.env.PLUGGY_CLIENT_ID) return res.status(202).json({ ok: true, ignored: true });
  const transactionEvent = ['transactions/created', 'transactions/updated'].includes(event.event);
  const itemEvent = ['item/created', 'item/updated', 'item/error', 'item/waiting_user_input', 'item/waiting_user_action'].includes(event.event);
  if (!transactionEvent && !itemEvent) return res.status(202).json({ ok: true, ignored: true });
  const itemId = String(event.itemId || ''), accountId = String(event.accountId || '');
  if (!itemId || (transactionEvent && !accountId)) return res.status(400).json({ error: 'Evento sem identificadores de conexão e conta.' });
  const { data: owners, error } = await supabaseAdmin.from('finora_user_data').select('user_id,data');
  if (error) throw error;
  const owner = (owners || []).find(row => (row.data?.items || []).some(item => item.id === itemId));
  if (!owner) return res.status(202).json({ ok: true, ignored: true });
  const fetchAll = async pathname => {
    const url = new URL(pathname, 'https://api.pluggy.ai'), rows = [];
    url.searchParams.set('pageSize', '100');
    for (let page = 1; page <= 100; page++) {
      url.searchParams.set('page', String(page));
      const result = await pluggy(`${url.pathname}${url.search}`), batch = Array.isArray(result) ? result : result.results || [];
      rows.push(...batch);
      if (page >= Number(result.totalPages || 1) || !batch.length) break;
    }
    return rows;
  };
  await requestContext.run({ userId: owner.user_id, supabase: supabaseAdmin, email: null }, async () => {
    const store = normalizeStore(owner.data), item = store.items.find(entry => entry.id === itemId);
    if (itemEvent) {
      item.status = event.event === 'item/error' ? 'LOGIN_ERROR' : event.event === 'item/waiting_user_input' || event.event === 'item/waiting_user_action' ? 'USER_AUTHORIZATION_PENDING' : 'UPDATED';
      item.lastWebhookAt = new Date().toISOString();
      if (event.error?.message) item.errorMessage = String(event.error.message).slice(0, 240);
      if (!['item/created', 'item/updated'].includes(event.event)) { await writeStore(store); return; }
      // A completed item event is the reliable signal that the institution finished
      // collecting data. Import here so new transactions do not wait for the next
      // browser refresh or for the user's next manual sync.
      const accounts = await fetchAll(`/accounts?itemId=${encodeURIComponent(itemId)}`);
      for (const account of accounts) {
        let cursor = '';
        for (let page = 0; page < 20; page++) {
          const query = new URLSearchParams({ accountId: account.id });
          if (cursor) query.set('after', cursor);
          const result = await pluggy(`/v2/transactions?${query}`);
          for (const row of result.results || []) upsertPluggyTransaction(store, item, row, null);
          if (!result.next) break;
          const next = new URL(result.next, 'https://api.pluggy.ai');
          cursor = new URLSearchParams(next.search).get('after') || '';
          if (!cursor) break;
        }
      }
      reconcileImportedTransfers(store);
      reconcileImportedExpenses(store);
      store.lastSyncAt = new Date().toISOString();
      await registerExternalIds(store.transactions);
      await writeStore(store);
      return;
    }
    let rows = [];
    if (event.event === 'transactions/created') {
      const link = event.createdTransactionsLinkV2 || event.createdTransactionsLink;
      if (!link) return;
      const url = new URL(link);
      if (url.hostname !== 'api.pluggy.ai') throw new Error('Endereço de transações do webhook não reconhecido.');
      let path = `${url.pathname}${url.search}`;
      for (let page = 0; page < 20 && path; page++) {
        const result = await pluggy(path), nextRows = Array.isArray(result) ? result : result.results || [];
        rows.push(...nextRows);
        if (!result.next) break;
        const next = new URL(result.next, 'https://api.pluggy.ai'); path = `${next.pathname}${next.search}`;
      }
    } else {
      const ids = Array.isArray(event.transactionIds) ? event.transactionIds : [];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const query = new URLSearchParams({ accountId, ids: ids.slice(offset, offset + 500).join(',') });
        const result = await pluggy(`/v2/transactions?${query}`);
        rows.push(...(Array.isArray(result) ? result : result.results || []));
      }
    }
    for (const row of rows) upsertPluggyTransaction(store, item, row, null);
    reconcileImportedTransfers(store);
    reconcileImportedExpenses(store);
    store.lastSyncAt = new Date().toISOString();
    await registerExternalIds(store.transactions);
    await writeStore(store);
  });
  res.json({ ok: true });
}));
app.get('/api/cron/reminders', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'CRON_SECRET não está configurado.' });
  if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Não autorizado.' });
  try { await sendDueReminders(); return res.json({ ok: true }); }
  catch (error) { return res.status(500).json({ error: error.message || 'Não foi possível verificar os lembretes.' }); }
});
function unlockEmailConfigured() { return Boolean(process.env.RESEND_API_KEY && process.env.AUTH_EMAIL_FROM && process.env.APP_ORIGIN); }
async function sendUnlockEmail(email, token) {
  if (!unlockEmailConfigured()) return false;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      from: process.env.AUTH_EMAIL_FROM,
      to: [email],
      subject: 'Solicitação de desbloqueio da sua conta Finora',
      html: `<p>Recebemos várias tentativas incorretas de acesso à sua conta Finora.</p><p>Se foi você, confirme abaixo para desbloquear o acesso. Se não foi, ignore esta mensagem.</p><p><a href="${process.env.APP_ORIGIN.replace(/\/$/, '')}/api/auth/unlock?token=${token}">Solicitar desbloqueio da conta</a></p><p>Por segurança, o link expira em 30 minutos.</p>`
    })
  });
  return response.ok;
}
function unlockPage(message, token = '') {
  const form = token ? `<p>Confirme que você solicitou o desbloqueio da sua conta.</p><form method="post" action="/api/auth/unlock"><input type="hidden" name="token" value="${token}"><button type="submit">Confirmar desbloqueio</button></form>` : '';
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Desbloqueio · Finora</title><body style="font:16px system-ui;max-width:480px;margin:12vh auto;padding:24px;color:#25283a"><h1>Finora</h1><p>${message}</p>${form}</body></html>`;
}
app.get('/api/auth/unlock', (req, res) => {
  const token = String(req.query.token || '');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const record = loginUnlockTokens.get(tokenHash);
  if (!record || record.expiresAt <= Date.now()) return res.status(400).type('html').send(unlockPage('Este link expirou ou já foi utilizado.'));
  return res.type('html').send(unlockPage('Desbloqueio da conta', token));
});
app.post('/api/auth/unlock', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
  const token = String(req.body?.token || '');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const record = loginUnlockTokens.get(tokenHash);
  if (!record || record.expiresAt <= Date.now()) {
    loginUnlockTokens.delete(tokenHash);
    return res.status(400).type('html').send(unlockPage('Este link expirou ou já foi utilizado.'));
  }
  const state = loginAttemptStates.get(record.key);
  if (state) loginAttemptStates.set(record.key, { ...state, failures: 0, lockLevel: 0, lockUntil: 0, unlockEmailSent: true, updatedAt: Date.now() });
  loginUnlockTokens.delete(tokenHash);
  return res.type('html').send(unlockPage('Conta desbloqueada. Você já pode voltar ao Finora e entrar novamente.'));
});
app.post('/api/auth/login', wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!supabaseConfigured) return res.status(503).json({ error: 'Configure VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY no arquivo .env.' });
  if (!email || email.length > 254 || !password || password.length > 128) return res.status(400).json({ error: 'Informe um e-mail e uma senha válidos.' });

  const key = createHash('sha256').update(email).digest('hex');
  const now = Date.now();
  let state = loginAttemptStates.get(key) || { failures: 0, lockLevel: 0, lockUntil: 0, updatedAt: now };
  if (state.updatedAt + 24 * 60 * 60 * 1000 <= now) state = { failures: 0, lockLevel: 0, lockUntil: 0, updatedAt: now };
  if (state.lockUntil > now) {
    const retryAfterSeconds = Math.ceil((state.lockUntil - now) / 1000);
    res.set('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({ error: 'Acesso temporariamente bloqueado.', retryAfterSeconds, lockLevel: state.lockLevel });
  }

  const authClient = createClient(supabaseUrl, supabaseAnonKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data, error } = await authClient.auth.signInWithPassword({ email, password });
  if (error) {
    if (/invalid login credentials|invalid_credentials/i.test(`${error.code || ''} ${error.message || ''}`)) {
      state.failures += 1;
      state.updatedAt = now;
      if (state.failures >= 5) {
        state.failures = 0;
        state.lockLevel = Math.min(state.lockLevel + 1, 3);
        const duration = [60_000, 5 * 60_000, 10 * 60_000][state.lockLevel - 1];
        state.lockUntil = now + duration;
        let unlockEmailSent = false;
        const unlockEmailDue = state.lockLevel === 3 && !state.unlockEmailSent;
        if (state.lockLevel === 3 && !state.unlockEmailSent) {
          const token = randomBytes(32).toString('base64url');
          const tokenHash = createHash('sha256').update(token).digest('hex');
          try {
            unlockEmailSent = await sendUnlockEmail(email, token);
            if (unlockEmailSent) {
              state.unlockEmailSent = true;
              loginUnlockTokens.set(tokenHash, { key, expiresAt: now + 30 * 60_000 });
            }
          } catch (mailError) { console.error('Falha ao enviar e-mail de desbloqueio:', mailError.message); }
        }
        loginAttemptStates.set(key, state);
        const retryAfterSeconds = Math.ceil(duration / 1000);
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({ error: `Acesso bloqueado por ${state.lockLevel === 1 ? '1 minuto' : state.lockLevel === 2 ? '5 minutos' : '10 minutos'}.`, retryAfterSeconds, lockLevel: state.lockLevel, unlockEmailDue, unlockEmailSent: state.unlockEmailSent });
      }
      loginAttemptStates.set(key, state);
    }
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }

  loginAttemptStates.delete(key);
  return res.json({ user: data.user, session: data.session });
}));
app.use('/api', async (req, res, next) => {
  if (req.path === '/health' || req.path === '/cron/reminders' || req.path === '/auth/login' || req.path === '/auth/unlock') return next();
  if (!supabaseConfigured) return res.status(503).json({ error: 'Configure VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY no arquivo .env.' });
  const token = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token || token.length > 8192) return res.status(401).json({ error: 'Entre na sua conta para acessar seus dados.' });
  try {
    const cacheKey = createHash('sha256').update(token).digest('hex'); let session = authSessionCache.get(cacheKey);
    if (!session || session.expiresAt <= Date.now()) {
      const authClient = createClient(supabaseUrl, supabaseAnonKey, { auth: { autoRefreshToken: false, persistSession: false } });
      const { data: { user }, error } = await authClient.auth.getUser(token);
      if (error || !user) return res.status(401).json({ error: 'Sua sessão expirou. Entre novamente.' });
      session = { userId: user.id, email: user.email, ownerName: user.user_metadata?.full_name || user.user_metadata?.name || '', supabase: createClient(supabaseUrl, supabaseAnonKey, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { autoRefreshToken: false, persistSession: false } }), expiresAt: Date.now() + 30_000 };
      if (authSessionCache.size > 500) for (const [key, value] of authSessionCache) if (value.expiresAt <= Date.now()) authSessionCache.delete(key);
      authSessionCache.set(cacheKey, session);
    }
    requestContext.run({ userId: session.userId, email: session.email, ownerName: session.ownerName, supabase: session.supabase }, next);
  } catch { return res.status(401).json({ error: 'Não foi possível validar sua sessão Supabase.' }); }
});
app.get('/api/bootstrap', wrap(async (_req, res) => {
  const data = await readStoreCached(), manual = data.transactions.filter(tx => tx.source === 'manual'), imported = data.transactions.filter(tx => tx.source === 'open-finance'), duplicates = [];
  for (const local of manual) for (const bank of imported) {
    if (local.type !== bank.type || Math.abs(Number(local.amount) - Number(bank.amount)) > 0.01) continue;
    const days = Math.abs(daysBetween(local.date, bank.date)); if (days > 3) continue;
    const a = normalizeMerchant(local.description), b = normalizeMerchant(bank.description);
    const similarity = a === b ? 1 : a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a)) ? .8 : 0;
    if (similarity) duplicates.push({ manualId: local.id, importedId: bank.id, description: local.description, importedDescription: bank.description, amount: local.amount, date: local.date, importedDate: bank.date, confidence: days === 0 && similarity === 1 ? 'high' : 'possible' });
  }
  const billReviewCount = data.transactions.filter(transaction => Array.isArray(transaction.billReviewCandidates) && transaction.billReviewCandidates.length > 1).length;
  res.json({ transactions: data.transactions, accounts: data.items.map(item => ({ id: item.id, connector: item.connector || 'Instituição conectada', connectorLogo: item.connectorLogo || '', connectorId: item.connectorId || null, status: item.status || 'UPDATED', updatedAt: item.updatedAt || item.createdAt })), goals: data.goals, assets: { accounts: data.financialAccounts, investments: data.investments, loans: data.loans, updatedAt: data.assetsUpdatedAt }, duplicates, categoryRules: data.categoryRules, lastSyncAt: data.lastSyncAt || null, billReviewCount });
}));
app.get('/api/transactions', wrap(async (_req, res) => {
  const data = await readStore();
  const transfersChanged = reconcileImportedTransfers(data), billsChanged = reconcileImportedExpenses(data);
  if (transfersChanged || billsChanged) await writeStore(data);
  res.json(data.transactions);
}));
app.get('/api/categories/rules', wrap(async (_req, res) => res.json((await readStoreCached()).categoryRules)));
app.post('/api/categories/rules', wrap(async (req, res) => {
  const merchant = String(req.body?.merchant || '').trim(), category = normalizeCategory(req.body?.category);
  if (merchant.length < 2 || merchant.length > 80 || !CATEGORIES.includes(category) || isIncomeCategory(category)) return res.status(400).json({ error: 'Informe um estabelecimento e uma categoria válidos.' });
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
app.get('/api/open-finance/assets', wrap(async (_req, res) => { const data = await readStoreCached(); res.json({ accounts: data.financialAccounts, investments: data.investments, loans: data.loans, updatedAt: data.assetsUpdatedAt }); }));
app.get('/api/goals', wrap(async (_req, res) => res.json((await readStoreCached()).goals || [])));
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
app.get('/api/budgets/:month', wrap(async (req, res) => res.json((await readStoreCached()).budgets[req.params.month] || {})));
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
app.get('/api/bills/rules', wrap(async (_req, res) => res.json((await readStoreCached()).billRules)));
app.post('/api/bills/rules', wrap(async (req, res) => {
  const { description, amount, category, day, startDate, frequency, installmentsTotal } = req.body || {};
  const [year, month, date] = String(startDate || '').split('-').map(Number);
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Number.isInteger(day) || day < 1 || day > 31 || !['once','monthly','installment'].includes(frequency) || !year || month < 1 || month > 12 || date < 1 || date > 31 || (frequency === 'installment' && (!Number.isInteger(installmentsTotal) || installmentsTotal < 2 || installmentsTotal > 48))) return res.status(400).json({ error: 'Confira descrição, valor, vencimento e recorrência.' });
  const data = await readStore(); const rule = { id: randomUUID(), description: String(description).trim().slice(0, 100), amount: Number(amount), category: normalizeCategory(category || 'Outros'), day, startDate: `${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(date).padStart(2,'0')}`, frequency, installmentsTotal: frequency === 'installment' ? installmentsTotal : null, active: true };
  data.billRules.push(rule); reconcileImportedExpenses(data); await writeStore(data); res.status(201).json(rule);
}));
app.patch('/api/bills/rules/:id', wrap(async (req, res) => {
  const { description, amount, category, day, startDate, frequency, installmentsTotal } = req.body || {};
  const [year, month, date] = String(startDate || '').split('-').map(Number);
  if (!String(description || '').trim() || !Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Number.isInteger(day) || day < 1 || day > 31 || !['once','monthly','installment'].includes(frequency) || !year || month < 1 || month > 12 || date < 1 || date > 31 || (frequency === 'installment' && (!Number.isInteger(installmentsTotal) || installmentsTotal < 2 || installmentsTotal > 48))) return res.status(400).json({ error: 'Confira descrição, valor, vencimento e recorrência.' });
  const data = await readStore(), rule = data.billRules.find(entry => entry.id === req.params.id);
  if (!rule) return res.status(404).json({ error: 'Regra de conta não encontrada.' });
  Object.assign(rule, { description: String(description).trim().slice(0, 100), amount: Number(amount), category: normalizeCategory(category || 'Outros'), day, startDate: `${String(year).padStart(4,'0')}-${String(month).padStart(2,'0')}-${String(date).padStart(2,'0')}`, frequency, installmentsTotal: frequency === 'installment' ? installmentsTotal : null });
  for (const tx of data.transactions) if (tx.billKey?.startsWith(`${rule.id}:`)) tx.category = rule.category;
  reconcileImportedExpenses(data);
  await writeStore(data); res.json(rule);
}));
app.delete('/api/bills/rules/:id', wrap(async (req, res) => {
  const data = await readStore(), id = req.params.id, rule = data.billRules.find(entry => entry.id === id);
  if (!rule) return res.status(404).json({ error: 'Regra de conta não encontrada.' });
  const keys = Object.keys(data.billPayments).filter(key => key.startsWith(`${id}:`));
  for (const tx of data.transactions) if (tx.billKey?.startsWith(`${id}:`)) { const snapshot = tx.billOriginal; if (snapshot) { tx.category = snapshot.category; tx.includedInTotals = snapshot.includedInTotals; tx.isTransfer = snapshot.isTransfer; } delete tx.billKey; delete tx.billOriginal; }
  keys.forEach(key => { delete data.billPayments[key]; }); data.transactions = data.transactions.filter(tx => !keys.some(key => tx.id === `scheduled-${key}`));
  data.billRules = data.billRules.filter(entry => entry.id !== id); data.notificationLog = Object.fromEntries(Object.entries(data.notificationLog).filter(([key]) => !key.includes(`:${id}:`)));
  await writeStore(data); res.status(204).end();
}));
app.get('/api/bills', wrap(async (req, res) => res.json(billInstances(await readStoreCached(), req.query.month))));
app.get('/api/month-data', wrap(async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Informe um mês válido.' });
  const data = await readStoreCached();
  res.json({ bills: billInstances(data, month), billRules: data.billRules, budgets: data.budgets[month] || {} });
}));
app.get('/api/notifications', wrap(async (_req, res) => {
  const data = await readStore();
  const notifications = Object.entries(data.notificationLog).map(([id, entry]) => {
    if (entry && typeof entry === 'object' && entry.title) return { id, title: entry.title, body: entry.body || '', url: entry.url || '/?page=bills', sentAt: entry.sentAt || '', read: entry.read === true };
    const parts = id.split(':'), month = parts.at(-2), reminderType = parts.at(-1), billKey = parts.slice(1, -1).join(':');
    if (!/^\d{4}-\d{2}$/.test(month || '')) return null;
    const bill = billInstances(data, month).find(item => item.key === billKey);
    if (!bill) return null;
    const sentAt = typeof entry === 'string' ? entry : entry?.sentAt || '';
    const dateText = reminderType === 'due-today' ? 'vence hoje' : 'lembrete de vencimento';
    return { id, title: `Lembrete de conta · ${bill.description}`, body: `${bill.category} · ${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(bill.amount)} · ${dateText}`, url: '/?page=bills', sentAt, read: entry?.read === true };
  }).filter(Boolean).sort((a, b) => Date.parse(b.sentAt || '') - Date.parse(a.sentAt || '')).slice(0, 50);
  res.json({ notifications, unreadCount: notifications.filter(item => !item.read).length });
}));
app.post('/api/notifications/read', wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(id => typeof id === 'string').slice(0, 100) : [];
  const data = await readStore();
  for (const id of ids) {
    const entry = data.notificationLog[id];
    if (entry && typeof entry === 'object') entry.read = true;
    else if (typeof entry === 'string') data.notificationLog[id] = { sentAt: entry, read: true };
  }
  if (ids.length) await writeStore(data);
  res.json({ ok: true });
}));
app.get('/api/push/public-key', (_req, res) => {
  if (!pushConfigured) return res.status(503).json({ error: 'Configure as chaves VAPID no servidor para ativar lembretes com o app fechado.' });
  const publicKey = Buffer.from(process.env.VAPID_PUBLIC_KEY.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (publicKey.length !== 65 || publicKey[0] !== 4) return res.status(503).json({ error: 'A chave pública de notificações está inválida. Revise a configuração VAPID no servidor.' });
  return res.json({ key: process.env.VAPID_PUBLIC_KEY });
});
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
  const normalizedCategory = type === 'expense' ? categoryFor(data, cleanDescription, category) : normalizeCategory(category || 'Salário');
  const normalizedType = isIncomeCategory(normalizedCategory) ? 'income' : type;
  const tx = { id: randomUUID(), description: cleanDescription, amount: Number(amount), date, category: normalizedCategory, type: normalizedType, source: 'manual' };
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
  transaction.category = type === 'expense' ? normalizeCategory(category) : normalizeCategory(category || 'Salário');
  transaction.type = isIncomeCategory(transaction.category) ? 'income' : type;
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
  if (transaction.billKey) return res.status(409).json({ error: 'A categoria desta saída vem da conta vinculada. Remova o vínculo para alterar a categoria.' });
  transaction.category = category;
  transaction.classificationOverride = true;
  if (isIncomeCategory(category) && !transaction.manualClassification) {
    transaction.type = 'income'; transaction.isTransfer = false; transaction.includedInTotals = true;
  }
  await writeStore(data); res.json(transaction);
}));
app.patch('/api/transactions/:id/included', wrap(async (req, res) => {
  if (typeof req.body?.included !== 'boolean') return res.status(400).json({ error: 'Informe se o gasto deve entrar nos totais.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (transaction.source !== 'open-finance' || transaction.status === 'PENDING') return res.status(409).json({ error: 'A correção manual só se aplica a lançamentos efetivados do Open Finance.' });
  if (transaction.billKey) return res.status(409).json({ error: 'Esta saída está vinculada a uma conta e já é contabilizada. Remova o vínculo para alterar isso.' });
  transaction.includedInTotals = req.body.included;
  transaction.manualClassification = true;
  await writeStore(data); res.json(transaction);
}));
app.patch('/api/transactions/:id/classification', wrap(async (req, res) => {
  const classification = req.body?.classification;
  if (!['income', 'expense', 'transfer', 'excluded'].includes(classification)) return res.status(400).json({ error: 'Selecione uma classificação válida.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (transaction.source !== 'open-finance' || transaction.status === 'PENDING') return res.status(409).json({ error: 'A correção manual só se aplica a lançamentos efetivados do Open Finance.' });
  if (transaction.billKey) return res.status(409).json({ error: 'Remova o vínculo com a conta planejada antes de corrigir a classificação.' });
  transaction.manualClassification = true;
  transaction.isTransfer = classification === 'transfer';
  transaction.type = classification === 'income' ? 'income' : classification === 'expense' ? 'expense' : classification === 'transfer' ? 'transfer' : transaction.type;
  transaction.includedInTotals = classification !== 'excluded' && classification !== 'transfer';
  if (classification === 'income' && !isIncomeCategory(transaction.category)) transaction.category = 'Outros';
  if (classification === 'expense' && isIncomeCategory(transaction.category)) transaction.category = 'Outros';
  await writeStore(data); res.json(transaction);
}));
app.patch('/api/transactions/:id/bill', wrap(async (req, res) => {
  const billKey = req.body?.billKey;
  if (billKey !== null && typeof billKey !== 'string') return res.status(400).json({ error: 'Selecione uma conta válida.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (transaction.source !== 'open-finance' || transaction.type !== 'expense' || transaction.status === 'PENDING' || isIncomeCategory(transaction.category)) return res.status(409).json({ error: 'Vincule uma saída efetivada do Open Finance.' });
  const target = billKey ? billInstances(data, billKey.split(':').at(-1)).find(item => item.key === billKey) : null;
  if (billKey && !target) return res.status(404).json({ error: 'Conta agendada não encontrada.' });
  const existingPayment = target && data.billPayments[target.key];
  if (target && existingPayment?.transactionId && existingPayment.transactionId !== transaction.id && data.transactions.some(tx => tx.id === existingPayment.transactionId && tx.source === 'open-finance' && tx.billKey === target.key && tx.status !== 'PENDING')) return res.status(409).json({ error: 'Esta conta já está vinculada a outra saída.' });
  const oldKey = transaction.billKey;
  if (oldKey) {
    const snapshot = transaction.billOriginal;
    if (snapshot) { transaction.category = snapshot.category; transaction.includedInTotals = snapshot.includedInTotals; transaction.isTransfer = snapshot.isTransfer; transaction.type = snapshot.type || 'expense'; }
    delete transaction.billKey; delete transaction.billOriginal;
    if (data.billPayments[oldKey]?.transactionId === transaction.id) delete data.billPayments[oldKey];
    data.transactions = data.transactions.filter(tx => tx.id !== `scheduled-${oldKey}`);
  }
  if (target) {
    transaction.billOriginal ||= { category: transaction.category, includedInTotals: transaction.includedInTotals, isTransfer: transaction.isTransfer, type: transaction.type };
    transaction.billKey = target.key; transaction.category = target.category; transaction.includedInTotals = true; transaction.isTransfer = false;
    transaction.type = 'expense';
    data.billPayments[target.key] = { paid: true, transactionId: transaction.id, paidAt: new Date().toISOString() };
    data.transactions = data.transactions.filter(tx => tx.id !== `scheduled-${target.key}`);
    const merchant = String(transaction.description || '').trim();
    const learnedRule = data.billLinkRules.find(rule => normalizeMerchant(rule.merchant) === normalizeMerchant(merchant));
    if (learnedRule) learnedRule.billRuleId = target.ruleId;
    else data.billLinkRules.push({ id: randomUUID(), merchant, billRuleId: target.ruleId });
  }
  await writeStore(data); res.json(transaction);
}));
app.patch('/api/transactions/:id/bill-review', wrap(async (req, res) => {
  const billKey = req.body?.billKey;
  if (billKey !== null && typeof billKey !== 'string') return res.status(400).json({ error: 'Escolha uma conta ou descarte esta sugestão.' });
  const data = await readStore(), transaction = data.transactions.find(row => row.id === req.params.id);
  if (!transaction || !Array.isArray(transaction.billReviewCandidates)) return res.status(404).json({ error: 'Sugestão de vínculo não encontrada.' });
  if (billKey === null) { delete transaction.billReviewCandidates; await writeStore(data); return res.json(transaction); }
  if (!transaction.billReviewCandidates.some(candidate => (typeof candidate === 'string' ? candidate : candidate.key) === billKey)) return res.status(409).json({ error: 'A conta escolhida não faz parte das sugestões.' });
  const bill = billInstances(data, billKey.split(':').at(-1)).find(candidate => candidate.key === billKey);
  if (!bill || bill.paid) return res.status(409).json({ error: 'Esta conta já foi paga ou não está mais disponível.' });
  const activeLink = data.transactions.some(row => row.id !== transaction.id && row.billKey === billKey && row.status !== 'PENDING');
  if (activeLink) return res.status(409).json({ error: 'Esta conta já está vinculada a outra saída.' });
  applyBillLink(data, transaction, bill);
  const merchant = String(transaction.description || '').trim();
  const learnedRule = data.billLinkRules.find(rule => normalizeMerchant(rule.merchant) === normalizeMerchant(merchant));
  if (learnedRule) learnedRule.billRuleId = bill.ruleId;
  else data.billLinkRules.push({ id: randomUUID(), merchant, billRuleId: bill.ruleId });
  await writeStore(data); res.json(transaction);
}));
app.delete('/api/transactions/:id', wrap(async (req, res) => {
  const data = await readStore(); const item = data.transactions.find(tx => tx.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  if (item.source === 'open-finance') return res.status(409).json({ error: 'Lançamentos importados são preservados como histórico.' });
  if (item.source === 'scheduled') return res.status(409).json({ error: 'Altere o pagamento pelo calendário de contas.' });
  data.transactions = data.transactions.filter(tx => tx.id !== req.params.id); for (const [key, payment] of Object.entries(data.billPayments)) if (payment?.transactionId === req.params.id) delete data.billPayments[key]; await writeStore(data); res.status(204).end();
}));
app.post('/api/open-finance/connect-token', wrap(async (_req, res) => {
  const options = { clientUserId: requestContext.getStore()?.userId || 'finora-local-user' };
  if (process.env.APP_ORIGIN && process.env.PLUGGY_WEBHOOK_SECRET && supabaseAdmin) options.webhookUrl = `${process.env.APP_ORIGIN.replace(/\/$/, '')}/api/open-finance/webhook`;
  const result = await pluggy('/connect_token', { method: 'POST', body: JSON.stringify({ options }) });
  res.json({ accessToken: result.accessToken });
}));
app.post('/api/open-finance/items', wrap(async (req, res) => {
  const id = String(req.body?.itemId || ''); if (!/^[\w-]{8,100}$/.test(id)) return res.status(400).json({ error: 'Identificador de conexão inválido.' });
  const suppliedConnector = String(req.body?.connector || '').trim().slice(0, 100);
  const store = await readStore();
  let item = store.items.find(entry => entry.id === id);
  if (!item) { item = { id, createdAt: new Date().toISOString() }; store.items.push(item); }
  if (suppliedConnector) item.connector = suppliedConnector;
  try {
    const details = await pluggy(`/items/${encodeURIComponent(id)}`);
    item.connector = details.connector?.name || details.connectorName || item.connector || 'Instituição conectada';
    item.connectorLogo = details.connector?.imageUrl || item.connectorLogo || '';
    item.connectorId = details.connector?.id || item.connectorId || null;
    item.status = details.status || item.status || 'UPDATED';
    item.updatedAt = details.updatedAt || item.updatedAt || new Date().toISOString();
  } catch {}
  await writeStore(store);
  res.status(201).json({ ok: true, connector: item.connector || 'Instituição conectada' });
}));
app.get('/api/open-finance/items', wrap(async (_req, res) => {
  const store = await readStore();
  const items = await Promise.all(store.items.map(async entry => {
    const item = await pluggy(`/items/${encodeURIComponent(entry.id)}`);
    return { id: item.id, connector: item.connector?.name || item.connectorName || 'Instituição conectada', status: item.status, updatedAt: item.updatedAt };
  })); res.json(items);
}));
app.post('/api/open-finance/sync', wrap(async (_req, res) => {
  const store = await readStore(); let added = 0, updated = 0, refreshRequested = false, refreshPending = false; const syncedAccounts = [], syncedInvestments = [], syncedLoans = [], unavailableLoanItems = [], unavailableItems = new Set(), pendingItems = new Set();
  const transactionIndex = new Map();
  store.transactions.forEach((transaction, index) => {
    if (transaction.source === 'open-finance') transactionIndex.set(transaction.external_id || transaction.id?.replace(/^of-/, ''), index);
  });
  const isMissingItem = error => error?.codeDescription === 'ITEM_NOT_FOUND' || /item\s+not\s+found/i.test(error?.providerMessage || '');
  const isNewItem = item => {
    const createdAt = Date.parse(item.createdAt || '');
    return Number.isFinite(createdAt) && Date.now() - createdAt < 5 * 60 * 1000;
  };
  const isTemporarilyUnavailableForNewItem = (error, item) => {
    const createdAt = Date.parse(item.createdAt || '');
    return Number.isFinite(createdAt) && Date.now() - createdAt < 30 * 60 * 1000 && [400, 404, 409, 425, 503].includes(error?.status);
  };
  const isExecutionInProgress = item => item?.status === 'UPDATING' || ['CREATED', 'LOGIN_IN_PROGRESS', 'LOGIN_MFA_IN_PROGRESS', 'ACCOUNTS_IN_PROGRESS', 'CREDITCARDS_IN_PROGRESS', 'TRANSACTIONS_IN_PROGRESS', 'INVESTMENT_TRANSACTIONS_IN_PROGRESS', 'PAYMENT_DATA_IN_PROGRESS', 'IDENTITY_IN_PROGRESS', 'MERGING'].includes(item?.executionStatus);
  const institutionRefreshItems = new Set();
  if (_req.body?.requestInstitutionSync !== false) {
    const now = Date.now(), minimumInterval = 60 * 60 * 1000;
    for (const item of store.items) {
      const lastRequestedAt = Date.parse(item.lastSyncRequestedAt || '');
      if (Number.isFinite(lastRequestedAt) && now - lastRequestedAt < minimumInterval) continue;
      try { await pluggy(`/items/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({}) }); }
      catch (error) {
        if (isMissingItem(error)) { if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; continue; } unavailableItems.add(item.id); continue; }
        if (error.codeDescription === 'MEU_PLUGGY_ITEM_UPDATE_NOT_ALLOWED') { institutionRefreshItems.add(item.id); refreshPending = true; continue; }
        if (['ITEM_ALREADY_UPDATING', 'ITEM_IS_ALREADY_UPDATING', 'CLIENT_IS_UPDATING_BEFORE_ALLOWED_FREQUENCY'].includes(error.codeDescription)) {
          institutionRefreshItems.add(item.id);
          item.lastSyncRequestedAt = new Date(now).toISOString();
          refreshPending = true;
          continue;
        }
        throw error;
      }
      item.lastSyncRequestedAt = new Date(now).toISOString();
      institutionRefreshItems.add(item.id);
      refreshRequested = true;
    }
  }
  const fetchAll = async pathname => {
    const url = new URL(pathname, 'https://api.pluggy.ai'), results = []; url.searchParams.set('pageSize', '100');
    for (let page = 1; page <= 100; page++) { url.searchParams.set('page', String(page)); const response = await pluggy(`${url.pathname}${url.search}`), rows = Array.isArray(response) ? response : response.results || []; results.push(...rows); if (page >= Number(response.totalPages || 1) || !rows.length) break; }
    return results;
  };
  // A Pluggy can deliver a transaction well after its financial date. Incremental
  // sync must use createdAtFrom so late-posted transactions are not missed.
  const createdAtFrom = Number.isFinite(Date.parse(store.lastSyncAt || ''))
    ? new Date(Date.parse(store.lastSyncAt) - 7 * 24 * 60 * 60 * 1000).toISOString()
    : null;
  const previouslySyncedAccountIds = new Set(store.financialAccounts.map(account => account.id));
  for (const item of store.items) {
    if (unavailableItems.has(item.id) || pendingItems.has(item.id)) continue;
    const itemPath = `/items/${encodeURIComponent(item.id)}`;
    let details;
    try { details = await pluggy(itemPath); }
    catch (error) {
      if (!isMissingItem(error)) throw error;
      if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; continue; }
      unavailableItems.add(item.id); continue;
    }
    item.connector = details.connector?.name || details.connectorName || item.connector || 'Instituição conectada';
    item.connectorLogo = details.connector?.imageUrl || item.connectorLogo || '';
    item.connectorId = details.connector?.id || item.connectorId || null;
    item.status = details.status || item.status || 'UPDATED';
    item.executionStatus = details.executionStatus || item.executionStatus || '';
    item.updatedAt = details.updatedAt || new Date().toISOString();
    if (isExecutionInProgress(details)) { pendingItems.add(item.id); refreshPending = true; continue; }
    let accounts, investments, loans;
    try { accounts = await fetchAll(`/accounts?itemId=${encodeURIComponent(item.id)}`); }
    catch (error) {
      if (isMissingItem(error)) {
        if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; }
        else unavailableItems.add(item.id);
        continue;
      }
      if (isTemporarilyUnavailableForNewItem(error, item)) { pendingItems.add(item.id); refreshPending = true; continue; }
      throw error;
    }
    const [investmentsResult, loansResult] = await Promise.allSettled([
      fetchAll(`/investments?itemId=${encodeURIComponent(item.id)}`),
      fetchAll(`/loans?itemId=${encodeURIComponent(item.id)}`)
    ]);
    if (investmentsResult.status === 'fulfilled') investments = investmentsResult.value;
    else if (isMissingItem(investmentsResult.reason)) { if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; continue; } unavailableItems.add(item.id); continue; }
    else if (![400, 403, 404].includes(investmentsResult.reason.status)) throw investmentsResult.reason;
    else investments = [];
    if (loansResult.status === 'fulfilled') loans = loansResult.value;
    else if (isMissingItem(loansResult.reason)) { if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; continue; } unavailableItems.add(item.id); continue; }
    else if ([400, 403, 404].includes(loansResult.reason.status)) { loans = []; unavailableLoanItems.push(item.id); }
    else throw loansResult.reason;
    syncedInvestments.push(...investments.map(asset => ({ id: asset.id, itemId: item.id, name: asset.name || asset.subtype || 'Investimento', type: asset.type || 'OTHER', subtype: asset.subtype || '', balance: Number(asset.balance ?? asset.amountWithdrawal ?? asset.amount) || 0, currencyCode: asset.currencyCode || 'BRL', date: asset.date || null, status: asset.status || null })));
    syncedLoans.push(...loans.map(loan => ({ id: loan.id, itemId: item.id, name: loan.productName || loan.kind || 'Crédito contratado', kind: loan.kind || 'LOAN', balance: loan.payments?.contractOutstandingBalance == null ? null : Number(loan.payments.contractOutstandingBalance), contractAmount: Number(loan.contractAmount) || 0, currencyCode: loan.currencyCode || 'BRL', remainingInstallments: Number(loan.installments?.contractRemainingNumber) || 0, updatedAt: loan.date || null })));
    const requestRealtimeBalances = _req.body?.requestRealtimeBalances === true && !institutionRefreshItems.has(item.id);
    const realtimeBalances = requestRealtimeBalances ? await Promise.all(accounts.map(async account => {
      try { return await pluggy(`/accounts/${encodeURIComponent(account.id)}/balance`); } catch { return null; }
    })) : [];
    accounts.forEach((account, index) => {
      const realtimeBalance = realtimeBalances[index];
      const liveBalance = realtimeBalance?.balance;
      const balance = liveBalance != null && Number.isFinite(Number(liveBalance)) ? Number(liveBalance) : account.balance == null || !Number.isFinite(Number(account.balance)) ? null : Number(account.balance);
      syncedAccounts.push({ id: account.id, itemId: item.id, connector: accountInstitution(account, item.connector || 'Instituição conectada'), provider: item.connector || null, name: account.name || account.marketingName || 'Conta', type: account.type, subtype: account.subtype, number: String(account.number || '').slice(-4), balance, currencyCode: realtimeBalance?.currencyCode || account.currencyCode || 'BRL', creditData: account.creditData ? { brand: account.creditData.brand, availableCreditLimit: account.creditData.availableCreditLimit, creditLimit: account.creditData.creditLimit, balanceDueDate: account.creditData.balanceDueDate, minimumPayment: account.creditData.minimumPayment, status: account.creditData.status } : null, bankData: account.bankData ? { closingBalance: realtimeBalance?.closingBalance ?? account.bankData.closingBalance, automaticallyInvestedBalance: realtimeBalance?.automaticallyInvestedBalance ?? account.bankData.automaticallyInvestedBalance, overdraftUsedLimit: account.bankData.overdraftUsedLimit } : null });
    });
    let transactionPages;
    try {
      transactionPages = await Promise.all(accounts.map(async account => {
        const rows = []; let cursor = '';
        for (let page = 0; page < 20; page++) {
          const query = new URLSearchParams({ accountId: account.id });
          if (previouslySyncedAccountIds.has(account.id) && createdAtFrom) query.set('createdAtFrom', createdAtFrom);
          if (cursor) query.set('after', cursor);
          const response = await pluggy(`/v2/transactions?${query}`);
          rows.push(...(response.results || []));
          if (!response.next) break;
          const next = new URL(response.next, 'https://api.pluggy.ai'); cursor = new URLSearchParams(next.search).get('after') || '';
        }
        return rows;
      }));
    } catch (error) {
      if (isMissingItem(error)) {
        if (isNewItem(item)) { pendingItems.add(item.id); refreshPending = true; }
        else unavailableItems.add(item.id);
        continue;
      }
      if (isTemporarilyUnavailableForNewItem(error, item)) { pendingItems.add(item.id); refreshPending = true; continue; }
      throw error;
    }
    for (const rows of transactionPages) for (const row of rows) {
      const result = upsertPluggyTransaction(store, item, row, requestContext.getStore()?.email, transactionIndex);
      if (result === 'added') added++;
      else if (result === 'updated') updated++;
    }
  }
  if (unavailableItems.size) {
    store.items = store.items.filter(item => !unavailableItems.has(item.id));
    // Keep previously synced balances and investment records for audit/history; only the broken connection is removed.
    syncedAccounts.push(...store.financialAccounts.filter(account => unavailableItems.has(account.itemId)));
    syncedInvestments.push(...store.investments.filter(investment => unavailableItems.has(investment.itemId)));
    syncedLoans.push(...store.loans.filter(loan => unavailableItems.has(loan.itemId)));
    const uniqueByItemAndId = rows => [...new Map(rows.map(row => [`${row.itemId}:${row.id}`, row])).values()];
    syncedAccounts.splice(0, syncedAccounts.length, ...uniqueByItemAndId(syncedAccounts));
    syncedInvestments.splice(0, syncedInvestments.length, ...uniqueByItemAndId(syncedInvestments));
    syncedLoans.splice(0, syncedLoans.length, ...uniqueByItemAndId(syncedLoans));
  }
  reconcileImportedTransfers(store);
  reconcileImportedExpenses(store);
  store.lastSyncAt = new Date().toISOString();
  store.financialAccounts = syncedAccounts; store.investments = syncedInvestments; store.loans = syncedLoans; store.assetsUpdatedAt = new Date().toISOString();
  await registerExternalIds(store.transactions);
  await writeStore(store); res.json({ added, updated, refreshRequested, refreshPending, pendingItemCount: pendingItems.size, syncedAt: store.lastSyncAt, assetsUpdatedAt: store.assetsUpdatedAt, unavailableLoanItems, unavailableItemCount: unavailableItems.size });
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
