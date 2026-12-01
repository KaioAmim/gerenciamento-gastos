import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ownerEmail = process.env.LEGACY_OWNER_EMAIL?.trim().toLowerCase();
if (!url || !serviceKey || !ownerEmail) throw new Error('Defina SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY e LEGACY_OWNER_EMAIL no .env antes de migrar.');

const supabase = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
const { data: { users }, error: userError } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
if (userError) throw userError;
const user = users.find(entry => entry.email?.toLowerCase() === ownerEmail);
if (!user) throw new Error('Não encontrei esse e-mail entre os usuários do Supabase Auth. Crie a conta antes da migração.');

const sourceFile = path.join(here, 'data.json');
const raw = await fs.readFile(sourceFile, 'utf8');
const legacy = JSON.parse(raw);
if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('server/data.json não contém um objeto Finora válido.');
const { data: current, error: currentError } = await supabase.from('finora_user_data').select('user_id').eq('user_id', user.id).maybeSingle();
if (currentError) throw currentError;
if (current) throw new Error('Esta conta já possui dados no Supabase. A migração foi interrompida para evitar sobrescrever informações.');

const { error } = await supabase.from('finora_user_data').insert({ user_id: user.id, data: legacy, updated_at: new Date().toISOString() });
if (error) throw error;
console.log('Dados locais importados para a conta informada. O arquivo de origem foi mantido.');
