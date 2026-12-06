import crypto from 'node:crypto';

async function redis(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Faltam variáveis UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN');
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });
  if (!r.ok) throw new Error(`Upstash HTTP ${r.status}`);
  const data = await r.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const subscription = body.subscription;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ ok: false, error: 'PushSubscription inválida' });
    }

    const subId = crypto.createHash('sha256').update(subscription.endpoint).digest('hex').slice(0, 24);

    if (req.method === 'DELETE' || body.action === 'unsubscribe') {
      await redis(['HDEL', 'sf_subs', subId]);
      return res.status(200).json({ ok: true, removed: true });
    }

    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    const cleanReminders = Array.isArray(body.reminders)
      ? body.reminders
          .filter(r => r && r.id && (r.type === 'movie' || r.type === 'tv'))
          .slice(0, 80)
          .map(r => ({
            id: Number(r.id),
            type: r.type,
            title: String(r.title || '').slice(0, 120),
            releaseDate: String(r.releaseDate || '').slice(0, 10),
            poster_path: String(r.poster_path || '').slice(0, 140)
          }))
      : [];

    const record = {
      subId,
      subscription,
      reminders: cleanReminders,
      updatedAt: Date.now()
    };

    await redis(['HSET', 'sf_subs', subId, JSON.stringify(record)]);
    return res.status(200).json({ ok: true, subId, reminders: cleanReminders.length });
  } catch (err) {
    console.error('[push-subscribe]', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}
