import { Redis } from '@upstash/redis';

// Mencari kredensial Upstash REST di environment, apa pun awalan namanya
// (KV_REST_API_URL, UPSTASH_REDIS_REST_URL, atau yang memakai prefix khusus dari Vercel).
function findRedis() {
  const env = process.env;
  const keys = Object.keys(env).filter((k) => !/READ_ONLY/.test(k));
  const urlKey =
    keys.find((k) => /REST.*URL$/.test(k) && /^https:\/\//.test(env[k] || '')) ;
  if (!urlKey) return null;
  const tokenKey =
    (env[urlKey.replace(/URL$/, 'TOKEN')] && urlKey.replace(/URL$/, 'TOKEN')) ||
    keys.find((k) => /REST.*TOKEN$/.test(k)) ||
    keys.find((k) => /TOKEN$/.test(k));
  if (!tokenKey) return null;
  return new Redis({ url: env[urlKey], token: env[tokenKey], automaticDeserialization: false });
}
let redis;

// Daftar nama yang sudah dipakai (huruf kecil), supaya satu nama hanya dimiliki satu pemain.
const NAMES_KEY = 'bn:names';
const cleanName = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 16);

const validLevel = (l) => Number.isInteger(l) && l >= 0 && l <= 9;

// Tantangan harian memakai tanggal UTC (YYYYMMDD); hanya tanggal sekitar hari ini yang diterima.
function validDaily(d) {
  if (!/^\d{8}$/.test(String(d))) return false;
  const t = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
  return Math.abs(Date.now() - t) <= 2 * 86400000;
}

// Mengembalikan kunci Redis untuk level biasa atau tantangan harian, atau null jika tidak valid.
function keyFor(src) {
  if (src.daily !== undefined) return validDaily(String(src.daily)) ? `bn:lb:d:${src.daily}` : null;
  const level = Number(src.level);
  return validLevel(level) ? `bn:lb:${level}` : null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    redis = redis || findRedis();
    if (!redis) return res.status(500).json({ error: 'Redis belum tersambung: variabel REST URL/TOKEN tidak ditemukan' });
    if (req.method === 'GET') {
      const k = keyFor(req.query);
      if (!k) return res.status(400).json({ error: 'level tidak valid' });
      const raw = await redis.zrange(k, 0, 19, { withScores: true });
      const rows = [];
      for (let i = 0; i < raw.length; i += 2) rows.push({ name: String(raw[i]), time: Number(raw[i + 1]) });
      return res.status(200).json({ rows });
    }

    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
      const name = cleanName(b.name);

      // Pendaftaran nama: tolak (409) jika nama sudah dipakai, tanpa membedakan huruf besar/kecil.
      if (b.action === 'register') {
        if (name.length < 2) return res.status(400).json({ error: 'nama tidak valid' });
        // Skor lama yang tampil di leaderboard sebelum fitur ini ada juga dianggap sudah dipakai.
        const p = redis.pipeline();
        for (let i = 0; i < 10; i++) p.zscore(`bn:lb:${i}`, name);
        const found = await p.exec();
        if (found.some((x) => x !== null && x !== undefined)) return res.status(409).json({ error: 'nama sudah dipakai' });
        const added = await redis.sadd(NAMES_KEY, name.toLowerCase());
        if (!added) return res.status(409).json({ error: 'nama sudah dipakai' });
        return res.status(200).json({ ok: true });
      }

      const time = Number(b.time);
      const k = keyFor(b);
      // Batas dasar agar skor mustahil (misalnya 0 detik) ditolak.
      if (name.length < 2 || !k || !(time >= 3) || time > 86400) {
        return res.status(400).json({ error: 'data tidak valid' });
      }
      // lt: hanya perbarui jika waktu baru lebih cepat dari rekor pemain itu.
      await redis.sadd(NAMES_KEY, name.toLowerCase());
      await redis.zadd(k, { lt: true }, { score: time, member: name });
      if (b.daily !== undefined) await redis.expire(k, 3 * 86400);
      const rank = await redis.zrank(k, name);
      return res.status(200).json({ rank: rank + 1 });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'method tidak didukung' });
  } catch (e) {
    return res.status(500).json({ error: 'server error' });
  }
}
