// Vercel Serverless Function — İki Cihaz Canlı Ortak İlerleme (Upstash Redis REST API)
// Hem UPSTASH_REDIS_REST_* hem eski KV_REST_API_* ortam değişkenlerini otomatik destekler.

const MAX_WORD_ID = 1000;
const VALID_PROFILES = new Set(['shared', 'p1', 'p2']);
const VALID_STATUS = new Set(['new', 'mastered', 'review']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ROOM_RE = /^[a-z0-9_-]{3,48}$/;
const WORD_FIELD_RE = /^w:(shared|p1|p2):([1-9]\d{0,3})$/;
const META_FIELD_RE = /^m:(shared|p1|p2)$/;

const DEFAULT_NAMES = {
  shared: 'Ortak Liste',
  p1: 'Kişi 1',
  p2: 'Kişi 2',
};

function getRedisConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return { url, token, configured: Boolean(url && token) };
}

async function redisCmd(cfg, args) {
  const resp = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    throw new Error(`Redis response parse failed (${resp.status})`);
  }
  if (!resp.ok || data?.error) {
    throw new Error(data?.error || `Redis HTTP ${resp.status}`);
  }
  return data.result;
}

function parseHashResult(raw) {
  const out = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 2) {
      out[raw[i]] = raw[i + 1];
    }
    return out;
  }
  if (typeof raw === 'object') {
    return { ...raw };
  }
  return out;
}

function safeJsonParse(str) {
  if (typeof str !== 'string') return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function sanitizeRoom(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '');
  return ROOM_RE.test(cleaned) ? cleaned : '';
}

function validateWordId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_WORD_ID ? String(n) : null;
}

function validateEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw.s;
  if (!VALID_STATUS.has(s)) return null;
  const tNum = Number(raw.t);
  const t = Number.isFinite(tNum) && tNum > 0 ? Math.floor(tNum) : Date.now();
  const d = s === 'mastered' && typeof raw.d === 'string' && DATE_RE.test(raw.d) ? raw.d : '';
  return { s, t, d };
}

function sanitizeName(val, fallback) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim().slice(0, 28);
  return trimmed || fallback;
}

function defaultMeta(profile) {
  return {
    name: DEFAULT_NAMES[profile] || 'Liste',
    dailyGoal: 25,
    updatedAt: 0,
    resetAt: 0,
  };
}

function validateMeta(profile, raw) {
  const base = defaultMeta(profile);
  if (!raw || typeof raw !== 'object') return base;
  const goalNum = Number(raw.dailyGoal);
  const dailyGoal = Number.isFinite(goalNum)
    ? Math.min(200, Math.max(1, Math.round(goalNum)))
    : 25;
  const updatedAtNum = Number(raw.updatedAt);
  const resetAtNum = Number(raw.resetAt);
  return {
    name: sanitizeName(raw.name, base.name),
    dailyGoal,
    updatedAt: Number.isFinite(updatedAtNum) && updatedAtNum > 0 ? Math.floor(updatedAtNum) : 0,
    resetAt: Number.isFinite(resetAtNum) && resetAtNum > 0 ? Math.floor(resetAtNum) : 0,
  };
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return {};
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(204).end();
  }

  const cfg = getRedisConfig();
  if (!cfg.configured) {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: 'REDIS_NOT_CONFIGURED',
      message: 'Upstash Redis ortam değişkenleri henüz tanımlanmamış.',
    });
  }

  // İsteğe bağlı erişim şifresi (Vercel Environment Variables altına APP_PIN eklersen devreye girer)
  const requiredPin = (process.env.APP_PIN || '').trim();
  const body = req.method === 'POST' ? parseBody(req) : null;
  if (requiredPin) {
    const providedPin = String(
      req.headers['x-app-pin'] || req.query?.pin || body?.pin || ''
    ).trim();
    if (providedPin !== requiredPin) {
      return res.status(401).json({
        ok: false,
        configured: true,
        pinRequired: true,
        error: 'INVALID_PIN',
        message: 'Geçersiz erişim şifresi (APP_PIN).',
      });
    }
  }

  try {
    if (req.method === 'GET') {
      const room = sanitizeRoom(req.query?.room);
      if (!room) {
        return res.status(400).json({
          ok: false,
          configured: true,
          error: 'INVALID_ROOM',
          message: 'Oda kodu en az 3 karakter olmalı (harf, rakam, - veya _).',
        });
      }

      const key = `vocab:b2:${room}`;
      const rawHash = await redisCmd(cfg, ['HGETALL', key]);
      const hash = parseHashResult(rawHash);

      const words = { shared: {}, p1: {}, p2: {} };
      const meta = {
        shared: defaultMeta('shared'),
        p1: defaultMeta('p1'),
        p2: defaultMeta('p2'),
      };

      for (const [field, valStr] of Object.entries(hash)) {
        const mMatch = field.match(META_FIELD_RE);
        if (mMatch) {
          const parsed = safeJsonParse(valStr);
          if (parsed) meta[mMatch[1]] = validateMeta(mMatch[1], parsed);
        }
      }

      for (const [field, valStr] of Object.entries(hash)) {
        const wMatch = field.match(WORD_FIELD_RE);
        if (!wMatch) continue;
        const profile = wMatch[1];
        const id = validateWordId(wMatch[2]);
        if (!id) continue;
        const entry = validateEntry(safeJsonParse(valStr));
        if (!entry) continue;
        if (entry.t <= (meta[profile].resetAt || 0)) continue;
        words[profile][id] = entry;
      }

      return res.status(200).json({
        ok: true,
        configured: true,
        room,
        words,
        meta,
        serverTime: Date.now(),
      });
    }

    if (req.method === 'POST') {
      const room = sanitizeRoom(body?.room);
      if (!room) {
        return res.status(400).json({
          ok: false,
          configured: true,
          error: 'INVALID_ROOM',
          message: 'Oda kodu en az 3 karakter olmalı (harf, rakam, - veya _).',
        });
      }

      const key = `vocab:b2:${room}`;
      const action = body?.action || 'update';

      if (action === 'update') {
        const profile = VALID_PROFILES.has(body.profile) ? body.profile : null;
        const id = validateWordId(body.id);
        const entry = validateEntry({ s: body.status, t: body.ts, d: body.d });
        if (!profile || !id || !entry) {
          return res.status(400).json({ ok: false, error: 'INVALID_ENTRY' });
        }

        const wField = `w:${profile}:${id}`;
        const mField = `m:${profile}`;
        const pair = await redisCmd(cfg, ['HMGET', key, wField, mField]);
        const existing = Array.isArray(pair) ? validateEntry(safeJsonParse(pair[0])) : null;
        const existingMeta = Array.isArray(pair) ? validateMeta(profile, safeJsonParse(pair[1])) : defaultMeta(profile);

        if (existingMeta.resetAt && entry.t <= existingMeta.resetAt) {
          return res.status(200).json({
            ok: true,
            applied: false,
            reason: 'RESET_NEWER',
            resetAt: existingMeta.resetAt,
            serverTime: Date.now(),
          });
        }

        if (existing && existing.t > entry.t) {
          return res.status(200).json({
            ok: true,
            applied: false,
            profile,
            id,
            entry: existing,
            serverTime: Date.now(),
          });
        }

        await redisCmd(cfg, ['HSET', key, wField, JSON.stringify(entry)]);
        return res.status(200).json({
          ok: true,
          applied: true,
          profile,
          id,
          entry,
          serverTime: Date.now(),
        });
      }

      if (action === 'meta') {
        const profile = VALID_PROFILES.has(body.profile) ? body.profile : null;
        if (!profile || !body.meta) {
          return res.status(400).json({ ok: false, error: 'INVALID_META' });
        }
        const mField = `m:${profile}`;
        const existingRaw = await redisCmd(cfg, ['HGET', key, mField]);
        const existing = validateMeta(profile, safeJsonParse(existingRaw));
        const incoming = validateMeta(profile, body.meta);
        if (!incoming.updatedAt) incoming.updatedAt = Date.now();
        incoming.resetAt = Math.max(existing.resetAt || 0, incoming.resetAt || 0);

        if (existing.updatedAt > incoming.updatedAt) {
          return res.status(200).json({
            ok: true,
            applied: false,
            profile,
            meta: existing,
            serverTime: Date.now(),
          });
        }

        await redisCmd(cfg, ['HSET', key, mField, JSON.stringify(incoming)]);
        return res.status(200).json({
          ok: true,
          applied: true,
          profile,
          meta: incoming,
          serverTime: Date.now(),
        });
      }

      if (action === 'bulk') {
        const rawHash = await redisCmd(cfg, ['HGETALL', key]);
        const hash = parseHashResult(rawHash);
        const toWrite = [];
        let writtenCount = 0;

        const effectiveMeta = {
          shared: validateMeta('shared', safeJsonParse(hash['m:shared'])),
          p1: validateMeta('p1', safeJsonParse(hash['m:p1'])),
          p2: validateMeta('p2', safeJsonParse(hash['m:p2'])),
        };

        if (body.meta && typeof body.meta === 'object') {
          for (const profile of VALID_PROFILES) {
            if (!body.meta[profile]) continue;
            const inc = validateMeta(profile, body.meta[profile]);
            const cur = effectiveMeta[profile];
            inc.resetAt = Math.max(cur.resetAt || 0, inc.resetAt || 0);
            if (inc.updatedAt >= cur.updatedAt) {
              effectiveMeta[profile] = inc;
              toWrite.push(`m:${profile}`, JSON.stringify(inc));
            }
          }
        }

        if (body.words && typeof body.words === 'object') {
          for (const profile of VALID_PROFILES) {
            const pWords = body.words[profile];
            if (!pWords || typeof pWords !== 'object') continue;
            const resetAt = effectiveMeta[profile].resetAt || 0;
            for (const [rawId, rawVal] of Object.entries(pWords)) {
              const id = validateWordId(rawId);
              if (!id) continue;
              const entry = validateEntry(rawVal);
              if (!entry) continue;
              if (entry.t <= resetAt) continue;
              const wField = `w:${profile}:${id}`;
              const existing = validateEntry(safeJsonParse(hash[wField]));
              if (existing && existing.t > entry.t) continue;
              toWrite.push(wField, JSON.stringify(entry));
            }
          }
        }

        const CHUNK_ARGS = 300;
        for (let i = 0; i < toWrite.length; i += CHUNK_ARGS) {
          const slice = toWrite.slice(i, i + CHUNK_ARGS);
          await redisCmd(cfg, ['HSET', key, ...slice]);
          writtenCount += slice.length / 2;
        }

        return res.status(200).json({
          ok: true,
          writtenCount,
          serverTime: Date.now(),
        });
      }

      if (action === 'resetProfile') {
        const profile = VALID_PROFILES.has(body.profile) ? body.profile : null;
        if (!profile || body.confirm !== 'SIFIRLA') {
          return res.status(400).json({ ok: false, error: 'CONFIRM_REQUIRED' });
        }

        const mField = `m:${profile}`;
        const existingRaw = await redisCmd(cfg, ['HGET', key, mField]);
        const existing = validateMeta(profile, safeJsonParse(existingRaw));

        const allKeys = await redisCmd(cfg, ['HKEYS', key]);
        const prefix = `w:${profile}:`;
        const fieldsToDel = Array.isArray(allKeys)
          ? allKeys.filter((k) => typeof k === 'string' && k.startsWith(prefix))
          : [];

        for (let i = 0; i < fieldsToDel.length; i += 300) {
          const slice = fieldsToDel.slice(i, i + 300);
          await redisCmd(cfg, ['HDEL', key, ...slice]);
        }

        const now = Date.now();
        const newMeta = {
          ...existing,
          updatedAt: now,
          resetAt: now,
        };
        await redisCmd(cfg, ['HSET', key, mField, JSON.stringify(newMeta)]);

        return res.status(200).json({
          ok: true,
          reset: true,
          profile,
          meta: newMeta,
          serverTime: now,
        });
      }

      return res.status(400).json({ ok: false, error: 'UNKNOWN_ACTION' });
    }

    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return res.status(405).json({ ok: false, error: 'METHOD_NOT_ALLOWED' });
  } catch (err) {
    console.error('Progress API error:', err);
    return res.status(500).json({
      ok: false,
      configured: true,
      error: 'SERVER_ERROR',
      message: 'Veritabanına ulaşırken hata oluştu.',
    });
  }
}
