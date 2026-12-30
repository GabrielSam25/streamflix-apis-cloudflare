// GET /api/catalogo-status — contagens públicas do catálogo D1 (sem segredo):
// itens, fila, elegíveis e estado da importação do Neon. Diagnóstico rápido
// de "catálogo vazio" sem precisar do secret do admin.
import { ensureSchema } from '../db.js';
export const config = { runtime: 'nodejs', maxDuration: 15 };
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (!req.db) return res.status(500).json({ ok: false, error: 'D1 não configurado' });
  try {
    await ensureSchema(req.db);
    const one = async (q) => (await req.db.prepare(q).first()) || {};
    const itens = await one("SELECT COUNT(*) AS n FROM catalog_items WHERE status='active'");
    const variantes = await one('SELECT COUNT(*) AS n FROM catalog_variants');
    const fila = await one('SELECT COUNT(*) AS n FROM tmdb_pending');
    const meta = await req.db.prepare('SELECT key, value FROM catalog_meta').all();
    const m = Object.fromEntries((meta.results || []).map((r) => [r.key, r.value]));
    return res.status(200).json({
      ok: true, banco: 'cloudflare-d1',
      itens: itens.n || 0, variantes: variantes.n || 0, pendentes: fila.n || 0,
      neon_import_done: m.neon_import_done || null,
      neon_import_last_try: m.neon_import_last_try || null,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
