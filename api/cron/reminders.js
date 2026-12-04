import { sendDueReminders } from '../../server/index.js';

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'CRON_SECRET não está configurado.' });
  if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Não autorizado.' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });

  await sendDueReminders();
  return res.status(200).json({ ok: true });
}
