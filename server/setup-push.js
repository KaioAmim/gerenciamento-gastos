import 'dotenv/config';
import * as webpush from 'web-push';
import fs from 'node:fs/promises';

const path = new URL('../.env', import.meta.url);
let content = '';
try { content = await fs.readFile(path, 'utf8'); } catch {}
if (/^VAPID_PUBLIC_KEY=.+$/m.test(content) && /^VAPID_PRIVATE_KEY=.+$/m.test(content)) {
  console.log('As chaves VAPID já estão configuradas em .env.');
} else {
  const keys = webpush.generateVAPIDKeys();
  content = content.replace(/^VAPID_PUBLIC_KEY=.*\r?\n?/m, '').replace(/^VAPID_PRIVATE_KEY=.*\r?\n?/m, '');
  content += `${content.endsWith('\n') || !content ? '' : '\n'}VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=${process.env.VAPID_SUBJECT || 'mailto:finora-local@example.com'}\n`;
  await fs.writeFile(path, content, { mode: 0o600 });
  console.log('Chaves VAPID geradas em .env. Mantenha esse arquivo fora do Git.');
}
