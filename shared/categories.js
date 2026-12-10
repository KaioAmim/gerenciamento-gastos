export const CATEGORIES = [
  'Moradia',
  'Alimentação',
  'Transporte',
  'Saúde',
  'Educação',
  'Lazer',
  'Compras',
  'Assinaturas',
  'Fatura',
  'Salário',
  'Freelancer',
  'Outros'
];

const key = value => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const categoriesByKey = new Map(CATEGORIES.map(category => [key(category), category]));
const aliases = new Map([
  ['housing', 'Moradia'], ['home', 'Moradia'], ['rent', 'Moradia'], ['utilities', 'Moradia'],
  ['telecommunications', 'Moradia'], ['telecommunication', 'Moradia'], ['internet', 'Moradia'],
  ['food', 'Alimentação'], ['groceries', 'Alimentação'], ['restaurants', 'Alimentação'], ['dining', 'Alimentação'],
  ['transport', 'Transporte'], ['transportation', 'Transporte'], ['taxi and ride hailing', 'Transporte'],
  ['health', 'Saúde'], ['medical', 'Saúde'], ['pharmacy', 'Saúde'],
  ['education', 'Educação'], ['university', 'Educação'], ['school', 'Educação'], ['tuition', 'Educação'],
  ['entertainment', 'Lazer'], ['leisure', 'Lazer'],
  ['shopping', 'Compras'], ['retail', 'Compras'],
  ['subscriptions', 'Assinaturas'], ['subscription', 'Assinaturas'], ['streaming', 'Assinaturas'],
  ['invoice', 'Fatura'], ['bill payment', 'Fatura'], ['credit card payment', 'Fatura'],
  ['salary', 'Salário'], ['payroll', 'Salário'],
  ['freelance', 'Freelancer'], ['freelancing', 'Freelancer'], ['contract work', 'Freelancer']
]);

export function normalizeCategory(value) {
  const normalized = key(value);
  if (!normalized) return 'Outros';
  if (categoriesByKey.has(normalized)) return categoriesByKey.get(normalized);
  if (aliases.has(normalized)) return aliases.get(normalized);
  if (/\b(transfer|transfers|pix|same person)\b/.test(normalized)) return 'Outros';
  if (/\b(freelance|freelancer|contractor)\b/.test(normalized)) return 'Freelancer';
  if (/\b(university|education|school|tuition)\b/.test(normalized)) return 'Educação';
  if (/\b(taxi|ride hailing|transport|uber|99)\b/.test(normalized)) return 'Transporte';
  if (/\b(telecommunication|telecommunications|internet|utilities|housing|rent)\b/.test(normalized)) return 'Moradia';
  if (/\b(subscription|subscriptions|streaming)\b/.test(normalized)) return 'Assinaturas';
  if (/\b(credit card|invoice|bill payment|fatura)\b/.test(normalized)) return 'Fatura';
  if (/\b(salary|payroll)\b/.test(normalized)) return 'Salário';
  return 'Outros';
}

export const isIncomeCategory = value => ['Salário', 'Freelancer'].includes(normalizeCategory(value));
