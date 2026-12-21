// B1+ -> B2 | 1.000 İngilizce Kelime Takip Uygulaması
// Vercel + Upstash Redis iki cihaz canlı senkronizasyon + çevrimdışı yerel destek

(() => {
  'use strict';

  const STORAGE_KEY = 'b2_vocab_state_v1';
  const POLL_INTERVAL_MS = 15000;
  const PAGE_SIZE = 40;
  const COMPARE_PAGE_SIZE = 40;
  const PROFILES = ['shared', 'p1', 'p2'];
  const ROOM_RE = /^[a-z0-9_-]{3,48}$/;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  const DEFAULT_NAMES = {
    shared: 'Ortak Liste',
    p1: 'Kişi 1',
    p2: 'Kişi 2',
  };

  const PROFILE_TAGS = {
    shared: 'Ortak',
    p1: 'Profil 1',
    p2: 'Profil 2',
  };

  const PROFILE_AVATARS = {
    shared: 'O',
    p1: '1',
    p2: '2',
  };

  // ---------- Kelime Verisini Hazırla ----------

  const CATS = window.WORD_CATS || {};
  const RAW_WORDS = [
    ...(Array.isArray(window.WORDS_PART_1) ? window.WORDS_PART_1 : []),
    ...(Array.isArray(window.WORDS_PART_2) ? window.WORDS_PART_2 : []),
  ];

  const WORDS = RAW_WORDS.map((row) => ({
    id: Number(row[0]),
    en: String(row[1] || ''),
    pos: String(row[2] || ''),
    cat: String(row[3] || ''),
    catLabel: CATS[row[3]] || String(row[3] || 'Genel'),
    tr: String(row[4] || ''),
    exEn: String(row[5] || ''),
    exTr: String(row[6] || ''),
  })).sort((a, b) => a.id - b.id);

  const TOTAL_WORDS = WORDS.length;
  const WORD_MAP = new Map(WORDS.map((w) => [w.id, w]));

  // ---------- Durum (State) ----------

  function defaultMeta(profile) {
    return {
      name: DEFAULT_NAMES[profile] || 'Liste',
      dailyGoal: 25,
      updatedAt: 0,
      resetAt: 0,
    };
  }

  function createEmptyState() {
    return {
      theme: 'dark',
      activeProfile: 'shared',
      room: '',
      pin: '',
      lastSyncAt: 0,
      words: { shared: {}, p1: {}, p2: {} },
      meta: {
        shared: defaultMeta('shared'),
        p1: defaultMeta('p1'),
        p2: defaultMeta('p2'),
      },
      pendingOps: {
        words: {}, // key: `${profile}:${id}` -> { profile, id, s, t, d }
        meta: {},  // key: profile -> { profile, meta }
      },
    };
  }

  let state = loadState();
  let ui = {
    mode: 'list',          // 'list' | 'flashcards' | 'compare'
    search: '',
    category: 'all',
    status: 'all',         // 'all' | 'new' | 'review' | 'mastered'
    sort: 'id-asc',        // 'id-asc' | 'id-desc' | 'az' | 'za' | 'review-first'
    page: 1,
    fcIndex: 0,
    fcFlipped: false,
    fcShuffled: false,
    fcOrder: WORDS.map((w) => w.id),
    compareFilter: 'bothMastered', // 'bothMastered' | 'onlyP1' | 'onlyP2' | 'bothNeed'
    comparePage: 1,
    syncState: 'local',    // 'local' | 'syncing' | 'synced' | 'offline' | 'error'
    syncMessage: '',
    pinRequired: false,
    redisMissing: false,
    clockOffset: 0,
    isPulling: false,
    isFlushing: false,
    pollTimer: null,
    searchTimer: null,
    cachedDeck: [],
  };

  // ---------- Yardımcılar ----------

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function todayStr() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function nowTs(prevTs = 0) {
    const est = Math.floor(Date.now() + ui.clockOffset);
    return Math.max(est, (Number(prevTs) || 0) + 1);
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

  function sanitizeName(val, fallback) {
    if (typeof val !== 'string') return fallback;
    const trimmed = val.trim().slice(0, 28);
    return trimmed || fallback;
  }

  function clampGoal(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 25;
    return Math.min(200, Math.max(1, Math.round(n)));
  }

  function normalizeText(str) {
    return String(str || '').toLocaleLowerCase('tr');
  }

  function formatRelativeTime(ts) {
    if (!ts) return 'Henüz yok';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 10) return 'Az önce';
    if (diffSec < 60) return `${diffSec} sn önce`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} dk önce`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr} sa önce`;
    const d = new Date(ts);
    return d.toLocaleDateString('tr-TR', { day: '2-digit', month: '2-digit' });
  }

  function validateEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const s = raw.s;
    if (s !== 'new' && s !== 'mastered' && s !== 'review') return null;
    const t = Number(raw.t);
    if (!Number.isFinite(t) || t <= 0) return null;
    const d = s === 'mastered' && typeof raw.d === 'string' && DATE_RE.test(raw.d) ? raw.d : '';
    return { s, t: Math.floor(t), d };
  }

  function validateMeta(profile, raw) {
    const base = defaultMeta(profile);
    if (!raw || typeof raw !== 'object') return base;
    return {
      name: sanitizeName(raw.name, base.name),
      dailyGoal: clampGoal(raw.dailyGoal),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Math.floor(Number(raw.updatedAt)) : 0,
      resetAt: Number.isFinite(Number(raw.resetAt)) && Number(raw.resetAt) > 0 ? Math.floor(Number(raw.resetAt)) : 0,
    };
  }

  function loadState() {
    const empty = createEmptyState();
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return empty;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return empty;

      empty.theme = parsed.theme === 'light' ? 'light' : 'dark';
      empty.activeProfile = PROFILES.includes(parsed.activeProfile) ? parsed.activeProfile : 'shared';
      empty.room = sanitizeRoom(parsed.room || '');
      empty.pin = typeof parsed.pin === 'string' ? parsed.pin.trim() : '';
      empty.lastSyncAt = Number(parsed.lastSyncAt) || 0;

      for (const p of PROFILES) {
        empty.meta[p] = validateMeta(p, parsed.meta?.[p]);
        const pWords = parsed.words?.[p];
        if (pWords && typeof pWords === 'object') {
          for (const [idStr, entryRaw] of Object.entries(pWords)) {
            const id = Number(idStr);
            if (!Number.isInteger(id) || id < 1 || id > 1000) continue;
            const entry = validateEntry(entryRaw);
            if (!entry) continue;
            if (entry.t <= (empty.meta[p].resetAt || 0)) continue;
            empty.words[p][id] = entry;
          }
        }
      }

      if (parsed.pendingOps && typeof parsed.pendingOps === 'object') {
        if (parsed.pendingOps.words && typeof parsed.pendingOps.words === 'object') {
          for (const [k, op] of Object.entries(parsed.pendingOps.words)) {
            if (!op || !PROFILES.includes(op.profile)) continue;
            const id = Number(op.id);
            const entry = validateEntry(op);
            if (!Number.isInteger(id) || id < 1 || id > 1000 || !entry) continue;
            empty.pendingOps.words[k] = { profile: op.profile, id, ...entry };
          }
        }
        if (parsed.pendingOps.meta && typeof parsed.pendingOps.meta === 'object') {
          for (const p of PROFILES) {
            if (parsed.pendingOps.meta[p]?.meta) {
              empty.pendingOps.meta[p] = {
                profile: p,
                meta: validateMeta(p, parsed.pendingOps.meta[p].meta),
              };
            }
          }
        }
      }
      return empty;
    } catch {
      return empty;
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Depolama kotası dolarsa sessizce devam et
    }
  }

  function getWordEntry(profile, id) {
    return state.words[profile]?.[id] || null;
  }

  function getWordStatus(profile, id) {
    const entry = getWordEntry(profile, id);
    return entry ? entry.s : 'new';
  }

  function getProfileStats(profile) {
    const dict = state.words[profile] || {};
    const today = todayStr();
    let mastered = 0;
    let review = 0;
    let todayMastered = 0;

    for (const w of WORDS) {
      const e = dict[w.id];
      if (!e) continue;
      if (e.s === 'mastered') {
        mastered++;
        if (e.d === today) todayMastered++;
      } else if (e.s === 'review') {
        review++;
      }
    }
    const remaining = Math.max(0, TOTAL_WORDS - mastered - review);
    const pct = TOTAL_WORDS ? Math.round((mastered / TOTAL_WORDS) * 100) : 0;
    return { mastered, review, remaining, todayMastered, pct };
  }

  function hasPendingOps() {
    return (
      Object.keys(state.pendingOps.words).length > 0 ||
      Object.keys(state.pendingOps.meta).length > 0
    );
  }

  // ---------- Toast Bildirimleri ----------

  function showToast(message, type = 'ok', duration = 2600) {
    const container = $('toastContainer');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast ${type === 'warn' ? 'toast-warn' : type === 'err' ? 'toast-err' : 'toast-ok'}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  // ---------- Sesli Telaffuz ----------

  let cachedEnVoice = null;

  function pickEnglishVoice() {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    const enUS = voices.find((v) => v.lang === 'en-US');
    const enGB = voices.find((v) => v.lang === 'en-GB');
    const anyEn = voices.find((v) => /^en[-_]/i.test(v.lang));
    cachedEnVoice = enUS || enGB || anyEn || null;
    return cachedEnVoice;
  }

  if ('speechSynthesis' in window) {
    pickEnglishVoice();
    window.speechSynthesis.onvoiceschanged = () => {
      cachedEnVoice = null;
      pickEnglishVoice();
    };
  }

  function speakWord(text) {
    if (!('speechSynthesis' in window)) {
      showToast('Bu tarayıcı sesli okumayı desteklemiyor.', 'warn');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-US';
      utter.rate = 0.92;
      const voice = cachedEnVoice || pickEnglishVoice();
      if (voice) utter.voice = voice;
      window.speechSynthesis.speak(utter);
    } catch {
      showToast('Ses çalınamadı.', 'warn');
    }
  }

  // ---------- Tema ----------

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    const btn = $('themeToggleBtn');
    if (btn) {
      btn.textContent = state.theme === 'light' ? '🌙' : '☀️';
      btn.title = state.theme === 'light' ? 'Koyu temaya geç' : 'Açık temaya geç';
      btn.setAttribute('aria-label', btn.title);
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', state.theme === 'light' ? '#f8fafc' : '#4f46e5');
    }
  }

  // ---------- Senkronizasyon (Vercel API + Upstash Redis) ----------

  function buildAuthHeaders(extra = {}) {
    const headers = { ...extra };
    if (state.pin) headers['x-app-pin'] = state.pin;
    return headers;
  }

  function updateSyncPill() {
    const pill = $('syncPill');
    const txt = $('syncText');
    if (!pill || !txt) return;

    pill.classList.remove('is-synced', 'is-syncing', 'is-local', 'is-error', 'is-offline');

    if (!state.room) {
      pill.classList.add('is-local');
      txt.textContent = 'Yerel Mod';
      pill.title = 'İki cihaz canlı senkronizasyon için tıklayıp oda kodu bağla.';
      return;
    }

    if (!navigator.onLine) {
      pill.classList.add('is-offline');
      txt.textContent = 'Çevrimdışı';
      pill.title = 'İnternet yok. Değişiklikler kuyrukta bekliyor.';
      return;
    }

    if (ui.syncState === 'syncing') {
      pill.classList.add('is-syncing');
      txt.textContent = 'Eşitleniyor…';
      pill.title = `Oda: ${state.room}`;
    } else if (ui.syncState === 'synced') {
      pill.classList.add('is-synced');
      txt.textContent = 'Canlı • ' + state.room.slice(0, 12);
      pill.title = `Oda: ${state.room} | Son eşitleme: ${formatRelativeTime(state.lastSyncAt)}`;
    } else if (ui.syncState === 'error') {
      pill.classList.add('is-error');
      txt.textContent = ui.pinRequired ? 'PIN Gerekli' : ui.redisMissing ? 'Redis Eksik' : 'Bağlantı Hatası';
      pill.title = ui.syncMessage || 'Senkronizasyon hatası — ayarları açmak için tıkla.';
    } else {
      pill.classList.add('is-local');
      txt.textContent = 'Bağlanıyor…';
      pill.title = `Oda: ${state.room}`;
    }
  }

  function renderSyncNotice() {
    const box = $('syncNotice');
    if (!box) return;
    box.className = 'notice-box';

    if (!state.room) {
      box.textContent = 'Henüz bir oda kodu bağlı değil. İki cihazın aynı kelimeleri canlı görmesi için ikisinde de aynı oda kodunu gir (örnek: ahmet-elif-b2).';
      return;
    }

    if (ui.redisMissing) {
      box.classList.add('notice-warn');
      box.textContent = 'Sunucuda Upstash Redis ortam değişkenleri (UPSTASH_REDIS_REST_URL / TOKEN) henüz tanımlanmamış. Şimdilik veriler bu cihazda yerel olarak güvenle saklanıyor.';
      return;
    }

    if (ui.pinRequired) {
      box.classList.add('notice-err');
      box.textContent = 'Bu sunucu erişim şifresi (APP_PIN) istiyor. Doğru PIN kodunu aşağıya girip tekrar bağlan.';
      return;
    }

    if (ui.syncState === 'synced') {
      box.classList.add('notice-ok');
      const pendingCount = Object.keys(state.pendingOps.words).length + Object.keys(state.pendingOps.meta).length;
      const pendingInfo = pendingCount ? ` (${pendingCount} bekleyen değişiklik)` : '';
      box.textContent = `"${state.room}" odasına canlı bağlısın. Son eşitleme: ${formatRelativeTime(state.lastSyncAt)}${pendingInfo}.`;
      return;
    }

    if (ui.syncState === 'error') {
      box.classList.add('notice-err');
      box.textContent = ui.syncMessage || 'Buluta ulaşırken sorun oluştu. Biraz sonra tekrar dene.';
      return;
    }

    box.textContent = `"${state.room}" odasına bağlanılıyor…`;
  }

  function updateClockFromServer(serverTime) {
    const st = Number(serverTime);
    if (Number.isFinite(st) && st > 0) {
      ui.clockOffset = st - Date.now();
    }
  }

  function mergeServerSnapshot(data) {
    let changed = false;
    updateClockFromServer(data.serverTime);

    for (const p of PROFILES) {
      const serverMeta = validateMeta(p, data.meta?.[p]);
      const localMeta = state.meta[p];
      const serverReset = serverMeta.resetAt || 0;
      const localReset = localMeta.resetAt || 0;

      // Sunucuda daha yeni sıfırlama yapıldıysa eski yerel kelimeleri temizle
      if (serverReset > localReset) {
        const pWords = state.words[p];
        for (const [idStr, entry] of Object.entries(pWords)) {
          if (entry.t <= serverReset) {
            delete pWords[idStr];
            changed = true;
          }
        }
        // Eski bekleyen kuyruk öğelerini sil
        for (const [opKey, op] of Object.entries(state.pendingOps.words)) {
          if (op.profile === p && op.t <= serverReset) {
            delete state.pendingOps.words[opKey];
          }
        }
        localMeta.resetAt = serverReset;
        changed = true;
      }

      if (serverMeta.updatedAt > localMeta.updatedAt) {
        state.meta[p] = {
          ...serverMeta,
          resetAt: Math.max(localMeta.resetAt || 0, serverReset),
        };
        changed = true;
      }

      const effectiveReset = state.meta[p].resetAt || 0;
      const sWords = data.words?.[p];
      if (sWords && typeof sWords === 'object') {
        for (const [idStr, rawEntry] of Object.entries(sWords)) {
          const id = Number(idStr);
          if (!Number.isInteger(id) || id < 1 || id > 1000) continue;
          const entry = validateEntry(rawEntry);
          if (!entry || entry.t <= effectiveReset) continue;
          const cur = state.words[p][id];
          if (!cur || entry.t > cur.t) {
            state.words[p][id] = entry;
            changed = true;
          }
        }
      }
    }

    return changed;
  }

  async function pullFromCloud({ silent = false } = {}) {
    if (!state.room) {
      ui.syncState = 'local';
      updateSyncPill();
      renderSyncNotice();
      return false;
    }

    if (!navigator.onLine) {
      ui.syncState = 'offline';
      updateSyncPill();
      renderSyncNotice();
      return false;
    }

    if (ui.isPulling) return false;
    ui.isPulling = true;
    if (!silent) {
      ui.syncState = 'syncing';
      updateSyncPill();
    }

    try {
      const resp = await fetch(`/api/progress?room=${encodeURIComponent(state.room)}`, {
        method: 'GET',
        headers: buildAuthHeaders(),
        cache: 'no-store',
      });
      const data = await resp.json().catch(() => ({}));

      if (resp.status === 503 || data.error === 'REDIS_NOT_CONFIGURED') {
        ui.redisMissing = true;
        ui.pinRequired = false;
        ui.syncState = 'error';
        ui.syncMessage = data.message || 'Upstash Redis henüz yapılandırılmamış.';
        updateSyncPill();
        renderSyncNotice();
        return false;
      }

      if (resp.status === 401 || data.error === 'INVALID_PIN') {
        ui.pinRequired = true;
        ui.redisMissing = false;
        ui.syncState = 'error';
        ui.syncMessage = data.message || 'Geçersiz erişim şifresi (APP_PIN).';
        updateSyncPill();
        renderSyncNotice();
        return false;
      }

      if (!resp.ok || !data.ok) {
        ui.redisMissing = false;
        ui.pinRequired = false;
        ui.syncState = 'error';
        ui.syncMessage = data.message || `Sunucu hatası (${resp.status})`;
        updateSyncPill();
        renderSyncNotice();
        if (!silent) showToast(ui.syncMessage, 'err');
        return false;
      }

      ui.redisMissing = false;
      ui.pinRequired = false;
      ui.syncMessage = '';

      const changed = mergeServerSnapshot(data);
      state.lastSyncAt = Date.now();
      saveState();

      ui.syncState = 'synced';
      updateSyncPill();
      renderSyncNotice();

      if (changed) {
        renderAll();
      }

      // Bekleyen yerel değişiklik varsa şimdi gönder
      if (hasPendingOps()) {
        await flushPendingOps();
      }
      return true;
    } catch {
      ui.syncState = 'error';
      ui.syncMessage = 'Sunucuya bağlanılamadı.';
      updateSyncPill();
      renderSyncNotice();
      if (!silent) showToast('Bulut bağlantısı kurulamadı.', 'warn');
      return false;
    } finally {
      ui.isPulling = false;
    }
  }

  async function postApi(payload) {
    const body = { ...payload, room: state.room };
    const resp = await fetch('/api/progress', {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    return { resp, data };
  }

  async function pushWordOp(profile, id, entry) {
    const opKey = `${profile}:${id}`;
    if (!state.room) return;

    state.pendingOps.words[opKey] = { profile, id, ...entry };
    saveState();

    if (!navigator.onLine || ui.redisMissing || ui.pinRequired) {
      updateSyncPill();
      return;
    }

    try {
      const { resp, data } = await postApi({
        action: 'update',
        profile,
        id,
        status: entry.s,
        ts: entry.t,
        d: entry.d,
      });

      if (resp.status === 503 || data.error === 'REDIS_NOT_CONFIGURED') {
        ui.redisMissing = true;
        ui.syncState = 'error';
        updateSyncPill();
        return;
      }

      if (resp.status === 401 || data.error === 'INVALID_PIN') {
        ui.pinRequired = true;
        ui.syncState = 'error';
        updateSyncPill();
        return;
      }

      if (!resp.ok || !data.ok) {
        ui.syncState = 'error';
        ui.syncMessage = data.message || 'Kaydedilemedi, tekrar denenecek.';
        updateSyncPill();
        return;
      }

      updateClockFromServer(data.serverTime);

      // Eğer kullanıcı biz beklerken bu kelimeyi tekrar değiştirdiyse kuyruktan silme
      const curOp = state.pendingOps.words[opKey];
      if (curOp && curOp.t === entry.t) {
        delete state.pendingOps.words[opKey];
      }

      if (data.applied === false && data.reason === 'RESET_NEWER') {
        await pullFromCloud({ silent: true });
      } else if (data.applied === false && data.entry) {
        const srvEntry = validateEntry(data.entry);
        const curLocal = state.words[profile][id];
        if (srvEntry && (!curLocal || srvEntry.t > curLocal.t)) {
          state.words[profile][id] = srvEntry;
          renderAll();
        }
      }

      state.lastSyncAt = Date.now();
      saveState();
      ui.syncState = 'synced';
      updateSyncPill();
      renderSyncNotice();
    } catch {
      ui.syncState = navigator.onLine ? 'error' : 'offline';
      updateSyncPill();
    }
  }

  async function pushMetaOp(profile, metaObj) {
    if (!state.room) return;
    state.pendingOps.meta[profile] = { profile, meta: { ...metaObj } };
    saveState();

    if (!navigator.onLine || ui.redisMissing || ui.pinRequired) {
      updateSyncPill();
      return;
    }

    try {
      const { resp, data } = await postApi({
        action: 'meta',
        profile,
        meta: metaObj,
      });

      if (!resp.ok || !data.ok) {
        if (resp.status === 503) ui.redisMissing = true;
        if (resp.status === 401) ui.pinRequired = true;
        ui.syncState = 'error';
        updateSyncPill();
        return;
      }

      updateClockFromServer(data.serverTime);
      const curPending = state.pendingOps.meta[profile];
      if (curPending && curPending.meta.updatedAt === metaObj.updatedAt) {
        delete state.pendingOps.meta[profile];
      }

      if (data.applied === false && data.meta) {
        state.meta[profile] = validateMeta(profile, data.meta);
        renderAll();
      }

      state.lastSyncAt = Date.now();
      saveState();
      ui.syncState = 'synced';
      updateSyncPill();
      renderSyncNotice();
    } catch {
      ui.syncState = navigator.onLine ? 'error' : 'offline';
      updateSyncPill();
    }
  }

  async function flushPendingOps() {
    if (!state.room || !navigator.onLine || ui.isFlushing || !hasPendingOps()) return;
    ui.isFlushing = true;

    try {
      const wordsPayload = { shared: {}, p1: {}, p2: {} };
      const metaPayload = {};
      const sentWordKeys = [];
      const sentMetaKeys = [];

      for (const [k, op] of Object.entries(state.pendingOps.words)) {
        wordsPayload[op.profile][String(op.id)] = { s: op.s, t: op.t, d: op.d };
        sentWordKeys.push([k, op.t]);
      }

      for (const [p, op] of Object.entries(state.pendingOps.meta)) {
        metaPayload[p] = op.meta;
        sentMetaKeys.push([p, op.meta.updatedAt]);
      }

      const { resp, data } = await postApi({
        action: 'bulk',
        words: wordsPayload,
        meta: metaPayload,
      });

      if (resp.ok && data.ok) {
        updateClockFromServer(data.serverTime);
        for (const [k, ts] of sentWordKeys) {
          if (state.pendingOps.words[k]?.t === ts) delete state.pendingOps.words[k];
        }
        for (const [p, ts] of sentMetaKeys) {
          if (state.pendingOps.meta[p]?.meta?.updatedAt === ts) delete state.pendingOps.meta[p];
        }
        state.lastSyncAt = Date.now();
        saveState();
        ui.syncState = 'synced';
        updateSyncPill();
        renderSyncNotice();
      }
    } catch {
      // Sonraki döngüde tekrar dene
    } finally {
      ui.isFlushing = false;
    }
  }

  async function pushAllLocalToCloud() {
    if (!state.room) {
      showToast('Önce bir oda kodu bağla.', 'warn');
      return;
    }
    const btn = $('pushLocalBtn');
    if (btn) btn.disabled = true;
    ui.syncState = 'syncing';
    updateSyncPill();

    try {
      const wordsPayload = { shared: {}, p1: {}, p2: {} };
      for (const p of PROFILES) {
        for (const [idStr, entry] of Object.entries(state.words[p])) {
          wordsPayload[p][idStr] = entry;
        }
      }

      const { resp, data } = await postApi({
        action: 'bulk',
        words: wordsPayload,
        meta: state.meta,
      });

      if (!resp.ok || !data.ok) {
        if (resp.status === 503) ui.redisMissing = true;
        if (resp.status === 401) ui.pinRequired = true;
        ui.syncState = 'error';
        ui.syncMessage = data.message || 'Yükleme başarısız oldu.';
        showToast(ui.syncMessage, 'err');
      } else {
        updateClockFromServer(data.serverTime);
        state.pendingOps = { words: {}, meta: {} };
        state.lastSyncAt = Date.now();
        saveState();
        ui.syncState = 'synced';
        showToast(`${data.writtenCount || 0} kayıt buluta eşitlendi.`);
        await pullFromCloud({ silent: true });
      }
    } catch {
      showToast('Sunucuya ulaşılamadı.', 'err');
    } finally {
      if (btn) btn.disabled = false;
      updateSyncPill();
      renderSyncNotice();
    }
  }

  function startPolling() {
    if (ui.pollTimer) clearInterval(ui.pollTimer);
    ui.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && state.room && navigator.onLine) {
        pullFromCloud({ silent: true });
      }
    }, POLL_INTERVAL_MS);
  }

  // ---------- Kelime Durumu Güncelleme ----------

  function setWordStatus(id, newStatus, { autoAdvance = false } = {}) {
    const profile = state.activeProfile;
    const prevEntry = getWordEntry(profile, id);
    const prevStatus = prevEntry ? prevEntry.s : 'new';

    // Aynı duruma tekrar tıklandıysa listede yeniye çekmek ister mi? Hayır, sadece açık reset butonu sıfırlasın.
    if (prevStatus === newStatus && !autoAdvance) return;

    const ts = nowTs(prevEntry?.t || 0);
    const d = newStatus === 'mastered' ? todayStr() : '';
    const entry = { s: newStatus, t: ts, d };

    if (newStatus === 'new') {
      // 'new' kaydını da zaman damgasıyla sakla ki diğer cihazdaki 'mastered' durumunu ezebilsin
      state.words[profile][id] = entry;
    } else {
      state.words[profile][id] = entry;
    }

    saveState();

    // Flashcard akıllı ilerleme
    if (autoAdvance && ui.mode === 'flashcards') {
      const stillMatchesFilter = ui.status === 'all' || ui.status === newStatus;
      ui.fcFlipped = false;
      if (stillMatchesFilter) {
        if (ui.fcIndex < ui.cachedDeck.length - 1) ui.fcIndex++;
      } else {
        // Kart listeden düşecek; sonraki kart aynı indekse kayar
      }
    }

    renderAll();
    pushWordOp(profile, id, entry);
  }

  // ---------- Filtreleme & Sıralama ----------

  function getFilteredWords({ ignoreStatus = false } = {}) {
    const profile = state.activeProfile;
    const q = normalizeText(ui.search.trim());
    const cat = ui.category;
    const statusFilter = ignoreStatus ? 'all' : ui.status;

    const filtered = WORDS.filter((w) => {
      if (cat !== 'all' && w.cat !== cat) return false;
      if (statusFilter !== 'all') {
        if (getWordStatus(profile, w.id) !== statusFilter) return false;
      }
      if (q) {
        const hay = normalizeText(`${w.id} ${w.en} ${w.tr} ${w.catLabel} ${w.exEn} ${w.exTr}`);
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (ui.mode === 'flashcards' && ui.fcShuffled) {
      const posMap = new Map(ui.fcOrder.map((id, idx) => [id, idx]));
      filtered.sort((a, b) => (posMap.get(a.id) ?? 9999) - (posMap.get(b.id) ?? 9999));
      return filtered;
    }

    switch (ui.sort) {
      case 'id-desc':
        filtered.sort((a, b) => b.id - a.id);
        break;
      case 'az':
        filtered.sort((a, b) => a.en.localeCompare(b.en, 'en'));
        break;
      case 'za':
        filtered.sort((a, b) => b.en.localeCompare(a.en, 'en'));
        break;
      case 'review-first': {
        const rank = { review: 0, new: 1, mastered: 2 };
        filtered.sort((a, b) => {
          const ra = rank[getWordStatus(profile, a.id)];
          const rb = rank[getWordStatus(profile, b.id)];
          return ra !== rb ? ra - rb : a.id - b.id;
        });
        break;
      }
      default:
        filtered.sort((a, b) => a.id - b.id);
    }

    return filtered;
  }

  function shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  // ---------- Render Fonksiyonları ----------

  function renderProfileBar() {
    const bar = $('profileBar');
    if (!bar) return;

    bar.innerHTML = PROFILES.map((p) => {
      const meta = state.meta[p];
      const st = getProfileStats(p);
      const isActive = state.activeProfile === p;
      return `
        <button type="button" class="profile-card ${isActive ? 'is-active' : ''}" data-profile="${p}" aria-pressed="${isActive}">
          <div class="profile-top">
            <div class="profile-name-wrap">
              <span class="profile-avatar">${escapeHtml(PROFILE_AVATARS[p])}</span>
              <span class="profile-name">${escapeHtml(meta.name)}</span>
            </div>
            <span class="profile-tag">${escapeHtml(PROFILE_TAGS[p])}</span>
          </div>
          <div class="profile-stats-line">
            <span><strong>${st.mastered}</strong> / ${TOTAL_WORDS} öğrenildi</span>
            <span>%${st.pct}</span>
          </div>
          <div class="mini-progress-track">
            <div class="mini-progress-fill" style="width:${st.pct}%"></div>
          </div>
        </button>
      `;
    }).join('');
  }

  function renderStats() {
    const p = state.activeProfile;
    const st = getProfileStats(p);
    const meta = state.meta[p];
    const goal = meta.dailyGoal || 25;
    const goalPct = Math.min(100, Math.round((st.todayMastered / goal) * 100));

    $('statMastered').textContent = String(st.mastered);
    $('statMasteredSub').textContent = `%${st.pct} tamamlandı (${TOTAL_WORDS} içinden)`;
    $('statReview').textContent = String(st.review);
    $('statNew').textContent = String(st.remaining);

    $('goalTitle').textContent = `Günlük Hedef (${meta.name})`;
    $('goalCount').textContent = `${st.todayMastered} / ${goal}`;
    $('goalFill').style.width = `${goalPct}%`;
    $('goalFootText').textContent =
      st.todayMastered >= goal
        ? 'Bugünkü hedef tamamlandı! 🎉'
        : `Hedefe ${goal - st.todayMastered} kelime kaldı`;
  }

  function renderCategorySelect() {
    const sel = $('categorySelect');
    if (!sel || sel.options.length > 1) return;
    const frag = document.createDocumentFragment();
    for (const [code, label] of Object.entries(CATS)) {
      const opt = document.createElement('option');
      opt.value = code;
      opt.textContent = label;
      frag.appendChild(opt);
    }
    sel.appendChild(frag);
  }

  function renderFilterChips() {
    const container = $('filterChips');
    if (!container) return;

    const baseWords = getFilteredWords({ ignoreStatus: true });
    let cAll = baseWords.length;
    let cNew = 0;
    let cRev = 0;
    let cMas = 0;
    const p = state.activeProfile;

    for (const w of baseWords) {
      const s = getWordStatus(p, w.id);
      if (s === 'mastered') cMas++;
      else if (s === 'review') cRev++;
      else cNew++;
    }

    const chips = [
      { key: 'all', label: 'Tümü', count: cAll, cls: '' },
      { key: 'new', label: 'Yeni', count: cNew, cls: '' },
      { key: 'review', label: 'Tekrar Et', count: cRev, cls: 'chip-amber' },
      { key: 'mastered', label: 'Öğrendim', count: cMas, cls: 'chip-green' },
    ];

    container.innerHTML = chips.map((c) => `
      <button type="button" class="chip ${c.cls} ${ui.status === c.key ? 'is-active' : ''}" data-status="${c.key}">
        ${c.label} <span class="chip-count">${c.count}</span>
      </button>
    `).join('');
  }

  function renderPagination(containerEl, totalItems, pageSize, currentPage, onPageAttr) {
    if (!containerEl) return;
    const totalPages = Math.ceil(totalItems / pageSize);
    if (totalPages <= 1) {
      containerEl.innerHTML = '';
      return;
    }

    const parts = [];
    parts.push(`<button type="button" class="page-btn" ${onPageAttr}="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''} aria-label="Önceki sayfa">‹</button>`);

    const pages = new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1]);
    const sorted = Array.from(pages).filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);

    let prev = 0;
    for (const n of sorted) {
      if (prev && n - prev > 1) {
        parts.push('<span class="page-ellipsis">…</span>');
      }
      parts.push(`<button type="button" class="page-btn ${n === currentPage ? 'is-active' : ''}" ${onPageAttr}="${n}">${n}</button>`);
      prev = n;
    }

    parts.push(`<button type="button" class="page-btn" ${onPageAttr}="${currentPage + 1}" ${currentPage >= totalPages ? 'disabled' : ''} aria-label="Sonraki sayfa">›</button>`);
    containerEl.innerHTML = parts.join('');
  }

  function renderListView() {
    const grid = $('wordGrid');
    const pag = $('pagination');
    if (!grid) return;

    const list = getFilteredWords();
    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (ui.page > totalPages) ui.page = totalPages;
    if (ui.page < 1) ui.page = 1;

    const metaText = $('listMetaText');
    if (metaText) {
      metaText.textContent = `${list.length} kelime gösteriliyor • Sayfa ${ui.page}/${totalPages}`;
    }

    if (!list.length) {
      grid.innerHTML = `
        <div class="empty-state" style="grid-column: 1 / -1;">
          <div class="empty-state-icon">🔍</div>
          <h3>Eşleşen kelime bulunamadı</h3>
          <p>Arama metnini temizlemeyi veya kategori/durum filtresini değiştirmeyi dene.</p>
          <button type="button" class="btn btn-secondary btn-sm" id="clearFiltersBtn">Filtreleri Temizle</button>
        </div>
      `;
      if (pag) pag.innerHTML = '';
      return;
    }

    const start = (ui.page - 1) * PAGE_SIZE;
    const slice = list.slice(start, start + PAGE_SIZE);
    const p = state.activeProfile;

    grid.innerHTML = slice.map((w) => {
      const entry = getWordEntry(p, w.id);
      const status = entry ? entry.s : 'new';
      const dateText = status === 'mastered' && entry?.d ? `Öğrenildi: ${entry.d}` : '';
      return `
        <article class="word-card status-${status}" data-word-id="${w.id}">
          <div class="word-card-head">
            <div class="word-en-group">
              <div class="word-title-line">
                <span class="word-id">#${w.id}</span>
                <span class="word-en">${escapeHtml(w.en)}</span>
              </div>
              <div class="word-badges">
                <span class="pos-badge">${escapeHtml(w.pos)}</span>
                <span class="cat-badge">${escapeHtml(w.catLabel)}</span>
              </div>
            </div>
            <button type="button" class="speak-btn" data-speak="${escapeHtml(w.en)}" title="İngilizce telaffuzu dinle" aria-label="${escapeHtml(w.en)} telaffuzunu dinle">🔊</button>
          </div>

          <div class="word-tr">${escapeHtml(w.tr)}</div>

          <div class="word-example">
            <span class="word-example-en">"${escapeHtml(w.exEn)}"</span>
            <span class="word-example-tr">${escapeHtml(w.exTr)}</span>
          </div>

          <div class="word-card-actions">
            <button type="button" class="status-btn btn-mastered ${status === 'mastered' ? 'is-selected' : ''}" data-set-status="mastered" data-id="${w.id}">✓ Öğrendim</button>
            <button type="button" class="status-btn btn-review ${status === 'review' ? 'is-selected' : ''}" data-set-status="review" data-id="${w.id}">↺ Tekrar</button>
            <button type="button" class="status-btn btn-reset ${status === 'new' ? 'is-selected' : ''}" data-set-status="new" data-id="${w.id}" title="Yeni durumuna sıfırla">Sıfırla</button>
          </div>

          ${dateText ? `<div class="word-card-foot"><span>${escapeHtml(dateText)}</span></div>` : ''}
        </article>
      `;
    }).join('');

    renderPagination(pag, list.length, PAGE_SIZE, ui.page, 'data-page');
  }

  function renderFlashcardView() {
    const deck = getFilteredWords();
    ui.cachedDeck = deck;

    const metaText = $('listMetaText');
    if (metaText) metaText.textContent = `${deck.length} kart hazır`;

    const stage = $('fcStageWrap');
    const empty = $('fcEmpty');
    const controls = $('fcControlsWrap');

    if (!deck.length) {
      if (stage) stage.classList.add('hidden');
      if (controls) controls.classList.add('hidden');
      if (empty) empty.classList.remove('hidden');
      $('fcCounter').innerHTML = '0 <span>/ 0</span>';
      $('fcProgressFill').style.width = '0%';
      return;
    }

    if (stage) stage.classList.remove('hidden');
    if (controls) controls.classList.remove('hidden');
    if (empty) empty.classList.add('hidden');

    if (ui.fcIndex >= deck.length) ui.fcIndex = deck.length - 1;
    if (ui.fcIndex < 0) ui.fcIndex = 0;

    const w = deck[ui.fcIndex];
    const status = getWordStatus(state.activeProfile, w.id);
    const statusLabel = status === 'mastered' ? '✓ Öğrenildi' : status === 'review' ? '↺ Tekrar' : 'Yeni';

    $('fcCounter').innerHTML = `${ui.fcIndex + 1} <span>/ ${deck.length}</span>`;
    $('fcProgressFill').style.width = `${Math.round(((ui.fcIndex + 1) / deck.length) * 100)}%`;

    const badgesHtml = `
      <span class="word-id">#${w.id}</span>
      <span class="pos-badge">${escapeHtml(w.pos)}</span>
      <span class="cat-badge">${escapeHtml(w.catLabel)}</span>
      <span class="cat-badge">${statusLabel}</span>
    `;

    $('fcFrontMeta').innerHTML = badgesHtml;
    $('fcBackMeta').innerHTML = badgesHtml;
    $('fcWord').textContent = w.en;
    $('fcMeaning').textContent = w.tr;
    $('fcExEn').textContent = `"${w.exEn}"`;
    $('fcExTr').textContent = w.exTr;
    $('fcFrontSpeakBtn').dataset.speak = w.en;
    $('fcBackSpeakBtn').dataset.speak = w.en;

    const card = $('fcCard');
    card.classList.toggle('is-flipped', ui.fcFlipped);

    $('fcPrevBtn').disabled = ui.fcIndex <= 0;
    $('fcNextBtn').disabled = ui.fcIndex >= deck.length - 1;

    const shuffleBtn = $('fcShuffleBtn');
    if (shuffleBtn) {
      shuffleBtn.textContent = ui.fcShuffled ? '🔀 Karışık: Açık' : '🔀 Karıştır';
      shuffleBtn.classList.toggle('btn-primary', ui.fcShuffled);
      shuffleBtn.classList.toggle('btn-secondary', !ui.fcShuffled);
    }
  }

  function renderCompareView() {
    const p1Meta = state.meta.p1;
    const p2Meta = state.meta.p2;
    const p1St = getProfileStats('p1');
    const p2St = getProfileStats('p2');

    $('compareCards').innerHTML = [
      { key: 'p1', meta: p1Meta, st: p1St },
      { key: 'p2', meta: p2Meta, st: p2St },
    ].map(({ meta, st }) => `
      <div class="compare-profile-card">
        <div class="compare-card-head">
          <span class="compare-card-title">${escapeHtml(meta.name)}</span>
          <span class="compare-pct">%${st.pct}</span>
        </div>
        <div class="mini-progress-track">
          <div class="mini-progress-fill" style="width:${st.pct}%"></div>
        </div>
        <div class="compare-mini-grid">
          <div class="compare-mini-item">
            <span style="color:var(--green-text)">Öğrenilen</span>
            <strong>${st.mastered}</strong>
          </div>
          <div class="compare-mini-item">
            <span style="color:var(--amber-text)">Tekrar</span>
            <strong>${st.review}</strong>
          </div>
          <div class="compare-mini-item">
            <span style="color:var(--text-muted)">Kalan</span>
            <strong>${st.remaining}</strong>
          </div>
        </div>
      </div>
    `).join('');

    const groups = {
      bothMastered: [],
      onlyP1: [],
      onlyP2: [],
      bothNeed: [],
    };

    for (const w of WORDS) {
      const s1 = getWordStatus('p1', w.id);
      const s2 = getWordStatus('p2', w.id);
      if (s1 === 'mastered' && s2 === 'mastered') groups.bothMastered.push(w);
      else if (s1 === 'mastered' && s2 !== 'mastered') groups.onlyP1.push(w);
      else if (s2 === 'mastered' && s1 !== 'mastered') groups.onlyP2.push(w);
      else groups.bothNeed.push(w);
    }

    const boxes = [
      { key: 'bothMastered', lbl: 'İkinizin de Bildiği', val: groups.bothMastered.length },
      { key: 'onlyP1', lbl: `Sadece ${p1Meta.name}`, val: groups.onlyP1.length },
      { key: 'onlyP2', lbl: `Sadece ${p2Meta.name}`, val: groups.onlyP2.length },
      { key: 'bothNeed', lbl: 'İkinizin de Çalışacağı', val: groups.bothNeed.length },
    ];

    $('compareSummary').innerHTML = boxes.map((b) => `
      <button type="button" class="mini-stat-box ${ui.compareFilter === b.key ? 'is-active' : ''}" data-cfilter="${b.key}">
        <span class="lbl">${escapeHtml(b.lbl)}</span>
        <span class="val">${b.val}</span>
      </button>
    `).join('');

    const activeList = groups[ui.compareFilter] || [];
    const totalPages = Math.max(1, Math.ceil(activeList.length / COMPARE_PAGE_SIZE));
    if (ui.comparePage > totalPages) ui.comparePage = totalPages;

    const info = $('compareFilterInfo');
    if (info) {
      info.textContent = `${activeList.length} kelime listeleniyor • Sayfa ${ui.comparePage}/${totalPages}`;
    }

    const listEl = $('compareList');
    if (!activeList.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🤝</div>
          <h3>Bu grupta henüz kelime yok</h3>
          <p>${escapeHtml(p1Meta.name)} ve ${escapeHtml(p2Meta.name)} profillerinde kelime işaretledikçe burası otomatik güncellenir.</p>
        </div>
      `;
      $('comparePagination').innerHTML = '';
      return;
    }

    const start = (ui.comparePage - 1) * COMPARE_PAGE_SIZE;
    const slice = activeList.slice(start, start + COMPARE_PAGE_SIZE);

    const statusBadge = (name, st) => {
      const cls = st === 'mastered' ? 'is-mastered' : st === 'review' ? 'is-review' : '';
      const txt = st === 'mastered' ? '✓ Öğrendi' : st === 'review' ? '↺ Tekrar' : 'Yeni';
      return `<span class="c-badge ${cls}">${escapeHtml(name)}: ${txt}</span>`;
    };

    listEl.innerHTML = slice.map((w) => `
      <div class="compare-row">
        <div class="compare-word-info">
          <span class="compare-word-en"><span class="word-id">#${w.id}</span> ${escapeHtml(w.en)} <span class="cat-badge">${escapeHtml(w.catLabel)}</span></span>
          <span class="compare-word-tr">${escapeHtml(w.tr)}</span>
        </div>
        <div class="compare-badges">
          ${statusBadge(p1Meta.name, getWordStatus('p1', w.id))}
          ${statusBadge(p2Meta.name, getWordStatus('p2', w.id))}
        </div>
      </div>
    `).join('');

    renderPagination($('comparePagination'), activeList.length, COMPARE_PAGE_SIZE, ui.comparePage, 'data-cpage');
  }

  function renderModeTabsAndViews() {
    document.querySelectorAll('#modeTabs .mode-tab').forEach((btn) => {
      const active = btn.dataset.mode === ui.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    $('toolbar').classList.toggle('hidden', ui.mode === 'compare');
    $('listView').classList.toggle('hidden', ui.mode !== 'list');
    $('flashcardView').classList.toggle('hidden', ui.mode !== 'flashcards');
    $('compareView').classList.toggle('hidden', ui.mode !== 'compare');
  }

  function renderAll() {
    renderProfileBar();
    renderStats();
    renderCategorySelect();
    renderModeTabsAndViews();
    updateSyncPill();

    if (ui.mode === 'list') {
      renderFilterChips();
      renderListView();
    } else if (ui.mode === 'flashcards') {
      renderFilterChips();
      renderFlashcardView();
    } else {
      renderCompareView();
    }
  }

  // ---------- Modallar ----------

  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('is-open');
    el.setAttribute('aria-hidden', 'true');
    if (!document.querySelector('.modal-backdrop.is-open')) {
      document.body.style.overflow = '';
    }
  }

  function openSyncModal() {
    $('roomInput').value = state.room;
    $('pinInput').value = state.pin;
    renderSyncNotice();
    openModal('syncModal');
  }

  function openSettingsModal() {
    $('nameSharedInput').value = state.meta.shared.name;
    $('nameP1Input').value = state.meta.p1.name;
    $('nameP2Input').value = state.meta.p2.name;
    $('dailyGoalInput').value = state.meta[state.activeProfile].dailyGoal;
    $('resetConfirmInput').value = '';
    $('resetProfileLabel').textContent = state.meta[state.activeProfile].name;
    openModal('settingsModal');
  }

  // ---------- Dışa / İçe Aktarma ve Profil Sıfırlama ----------

  function exportJson() {
    const payload = {
      app: 'b1-b2-kelime-ortak',
      version: 1,
      exportedAt: new Date().toISOString(),
      meta: state.meta,
      words: state.words,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `b2-kelime-yedek-${todayStr()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('Yedek dosyası indirildi.');
  }

  function handleImportFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const data = JSON.parse(String(reader.result || ''));
        if (!data || typeof data !== 'object' || !data.words) {
          showToast('Geçersiz yedek dosyası formatı.', 'err');
          return;
        }
        let importedCount = 0;
        for (const p of PROFILES) {
          if (data.meta?.[p]) {
            const m = validateMeta(p, data.meta[p]);
            if (m.updatedAt >= state.meta[p].updatedAt) {
              state.meta[p] = m;
              state.pendingOps.meta[p] = { profile: p, meta: m };
            }
          }
          const srcWords = data.words[p];
          if (srcWords && typeof srcWords === 'object') {
            for (const [idStr, rawEntry] of Object.entries(srcWords)) {
              const id = Number(idStr);
              if (!Number.isInteger(id) || id < 1 || id > 1000) continue;
              const entry = validateEntry(rawEntry);
              if (!entry) continue;
              const cur = state.words[p][id];
              if (!cur || entry.t >= cur.t) {
                state.words[p][id] = entry;
                state.pendingOps.words[`${p}:${id}`] = { profile: p, id, ...entry };
                importedCount++;
              }
            }
          }
        }
        saveState();
        renderAll();
        showToast(`${importedCount} kelime kaydı içe aktarıldı.`);
        if (state.room) await flushPendingOps();
      } catch {
        showToast('Yedek dosyası okunamadı.', 'err');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  async function resetActiveProfile() {
    const confirmVal = $('resetConfirmInput').value.trim().toLocaleUpperCase('tr');
    if (confirmVal !== 'SIFIRLA') {
      showToast('Onaylamak için kutuya SIFIRLA yaz.', 'warn');
      return;
    }

    const p = state.activeProfile;
    const btn = $('resetProfileBtn');
    if (btn) btn.disabled = true;

    try {
      if (state.room && navigator.onLine && !ui.redisMissing && !ui.pinRequired) {
        const { resp, data } = await postApi({
          action: 'resetProfile',
          profile: p,
          confirm: 'SIFIRLA',
        });
        if (!resp.ok || !data.ok) {
          showToast(data.message || 'Bulutta sıfırlama başarısız.', 'err');
          return;
        }
        updateClockFromServer(data.serverTime);
        state.meta[p] = validateMeta(p, data.meta);
      } else {
        const now = nowTs(state.meta[p].updatedAt);
        state.meta[p] = {
          ...state.meta[p],
          updatedAt: now,
          resetAt: now,
        };
      }

      state.words[p] = {};
      for (const [k, op] of Object.entries(state.pendingOps.words)) {
        if (op.profile === p) delete state.pendingOps.words[k];
      }
      delete state.pendingOps.meta[p];
      saveState();

      $('resetConfirmInput').value = '';
      closeModal('settingsModal');
      renderAll();
      showToast(`"${state.meta[p].name}" profili sıfırlandı.`);
    } catch {
      showToast('Sıfırlama sırasında hata oluştu.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------- Olay Dinleyicileri ----------

  function bindEvents() {
    // Tema
    $('themeToggleBtn').addEventListener('click', () => {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
      saveState();
    });

    // Modal açma/kapama
    $('syncPill').addEventListener('click', openSyncModal);
    $('settingsBtn').addEventListener('click', openSettingsModal);
    $('goalEditBtn').addEventListener('click', openSettingsModal);

    $('syncModalClose').addEventListener('click', () => closeModal('syncModal'));
    $('syncModalDoneBtn').addEventListener('click', () => closeModal('syncModal'));
    $('settingsModalClose').addEventListener('click', () => closeModal('settingsModal'));
    $('settingsCancelBtn').addEventListener('click', () => closeModal('settingsModal'));

    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeModal(bd.id);
      });
    });

    // Profil seçimi
    $('profileBar').addEventListener('click', (e) => {
      const card = e.target.closest('[data-profile]');
      if (!card) return;
      const p = card.dataset.profile;
      if (!PROFILES.includes(p) || p === state.activeProfile) return;
      state.activeProfile = p;
      ui.page = 1;
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      saveState();
      renderAll();
    });

    // Mod sekmeleri
    $('modeTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (!btn) return;
      ui.mode = btn.dataset.mode;
      ui.fcFlipped = false;
      renderAll();
    });

    // Arama
    const searchInput = $('searchInput');
    const searchClear = $('searchClearBtn');

    searchInput.addEventListener('input', () => {
      searchClear.classList.toggle('hidden', !searchInput.value);
      clearTimeout(ui.searchTimer);
      ui.searchTimer = setTimeout(() => {
        ui.search = searchInput.value;
        ui.page = 1;
        ui.fcIndex = 0;
        ui.fcFlipped = false;
        renderFilterChips();
        if (ui.mode === 'list') renderListView();
        else if (ui.mode === 'flashcards') renderFlashcardView();
      }, 120);
    });

    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      searchClear.classList.add('hidden');
      ui.search = '';
      ui.page = 1;
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderAll();
      searchInput.focus();
    });

    // Kategori & sıralama & rastgele
    $('categorySelect').addEventListener('change', (e) => {
      ui.category = e.target.value;
      ui.page = 1;
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderAll();
    });

    $('sortSelect').addEventListener('change', (e) => {
      ui.sort = e.target.value;
      ui.fcShuffled = false;
      ui.page = 1;
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderAll();
    });

    $('randomBtn').addEventListener('click', () => {
      const pool = getFilteredWords();
      if (!pool.length) {
        showToast('Bu filtrede kelime yok.', 'warn');
        return;
      }
      const picked = pool[Math.floor(Math.random() * pool.length)];
      ui.mode = 'flashcards';
      ui.fcFlipped = false;
      const idx = pool.findIndex((x) => x.id === picked.id);
      ui.fcIndex = idx >= 0 ? idx : 0;
      renderAll();
    });

    // Durum filtre chipleri
    $('filterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-status]');
      if (!chip) return;
      ui.status = chip.dataset.status;
      ui.page = 1;
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderAll();
    });

    // Liste olayları (durum, ses, filtre temizle)
    $('wordGrid').addEventListener('click', (e) => {
      if (e.target.closest('#clearFiltersBtn')) {
        ui.search = '';
        ui.category = 'all';
        ui.status = 'all';
        searchInput.value = '';
        searchClear.classList.add('hidden');
        $('categorySelect').value = 'all';
        ui.page = 1;
        renderAll();
        return;
      }
      const speakBtn = e.target.closest('[data-speak]');
      if (speakBtn) {
        speakWord(speakBtn.dataset.speak);
        return;
      }
      const statusBtn = e.target.closest('[data-set-status]');
      if (statusBtn) {
        setWordStatus(Number(statusBtn.dataset.id), statusBtn.dataset.setStatus);
      }
    });

    // Liste sayfalama
    $('pagination').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      ui.page = Number(btn.dataset.page);
      renderListView();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Flashcard olayları
    $('fcCard').addEventListener('click', (e) => {
      if (e.target.closest('[data-speak]')) {
        speakWord(e.target.closest('[data-speak]').dataset.speak);
        return;
      }
      ui.fcFlipped = !ui.fcFlipped;
      $('fcCard').classList.toggle('is-flipped', ui.fcFlipped);
    });

    $('fcShuffleBtn').addEventListener('click', () => {
      ui.fcShuffled = !ui.fcShuffled;
      if (ui.fcShuffled) {
        ui.fcOrder = shuffleArray(WORDS.map((w) => w.id));
      }
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderFlashcardView();
    });

    $('fcRestartBtn').addEventListener('click', () => {
      ui.fcIndex = 0;
      ui.fcFlipped = false;
      renderFlashcardView();
    });

    $('fcPrevBtn').addEventListener('click', () => {
      if (ui.fcIndex > 0) {
        ui.fcIndex--;
        ui.fcFlipped = false;
        renderFlashcardView();
      }
    });

    $('fcNextBtn').addEventListener('click', () => {
      if (ui.fcIndex < ui.cachedDeck.length - 1) {
        ui.fcIndex++;
        ui.fcFlipped = false;
        renderFlashcardView();
      }
    });

    const fcMark = (status) => {
      const w = ui.cachedDeck[ui.fcIndex];
      if (!w) return;
      setWordStatus(w.id, status, { autoAdvance: true });
    };

    $('fcMasteredBtn').addEventListener('click', () => fcMark('mastered'));
    $('fcReviewBtn').addEventListener('click', () => fcMark('review'));
    $('fcResetBtn').addEventListener('click', () => fcMark('new'));

    // Karşılaştırma olayları
    $('compareSummary').addEventListener('click', (e) => {
      const box = e.target.closest('[data-cfilter]');
      if (!box) return;
      ui.compareFilter = box.dataset.cfilter;
      ui.comparePage = 1;
      renderCompareView();
    });

    $('comparePagination').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cpage]');
      if (!btn || btn.disabled) return;
      ui.comparePage = Number(btn.dataset.cpage);
      renderCompareView();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Senkronizasyon modal butonları
    $('connectRoomBtn').addEventListener('click', async () => {
      const rawRoom = $('roomInput').value;
      const room = sanitizeRoom(rawRoom);
      if (!room) {
        showToast('Oda kodu en az 3 karakter olmalı (harf, rakam, - veya _).', 'warn');
        return;
      }
      state.room = room;
      state.pin = $('pinInput').value.trim();
      $('roomInput').value = room;
      ui.redisMissing = false;
      ui.pinRequired = false;
      saveState();

      // Paylaşım için URL'i güncelle
      const url = new URL(window.location.href);
      url.searchParams.set('room', room);
      window.history.replaceState({}, '', url.toString());

      const ok = await pullFromCloud({ silent: false });
      if (ok) showToast(`"${room}" odasına bağlanıldı.`);
    });

    $('copyRoomLinkBtn').addEventListener('click', async () => {
      const room = sanitizeRoom($('roomInput').value || state.room);
      if (!room) {
        showToast('Önce geçerli bir oda kodu gir.', 'warn');
        return;
      }
      const url = new URL(window.location.href);
      url.searchParams.set('room', room);
      try {
        await navigator.clipboard.writeText(url.toString());
        showToast('Oda bağlantısı kopyalandı! Diğer cihaza gönder.');
      } catch {
        prompt('Bu bağlantıyı kopyalayıp diğer cihaza gönder:', url.toString());
      }
    });

    $('forceSyncBtn').addEventListener('click', async () => {
      if (!state.room) {
        showToast('Önce bir oda kodu bağla.', 'warn');
        return;
      }
      const ok = await pullFromCloud({ silent: false });
      if (ok) showToast('Veriler güncellendi.');
    });

    $('pushLocalBtn').addEventListener('click', pushAllLocalToCloud);

    $('disconnectRoomBtn').addEventListener('click', () => {
      state.room = '';
      state.pin = '';
      state.pendingOps = { words: {}, meta: {} };
      ui.syncState = 'local';
      ui.redisMissing = false;
      ui.pinRequired = false;
      ui.syncMessage = '';
      saveState();

      const url = new URL(window.location.href);
      url.searchParams.delete('room');
      window.history.replaceState({}, '', url.toString());

      $('roomInput').value = '';
      $('pinInput').value = '';
      updateSyncPill();
      renderSyncNotice();
      showToast('Oda bağlantısı kesildi. Yerel modda çalışıyorsun.');
    });

    // Ayarlar modal butonları
    $('saveSettingsBtn').addEventListener('click', async () => {
      const updates = {
        shared: sanitizeName($('nameSharedInput').value, DEFAULT_NAMES.shared),
        p1: sanitizeName($('nameP1Input').value, DEFAULT_NAMES.p1),
        p2: sanitizeName($('nameP2Input').value, DEFAULT_NAMES.p2),
      };
      const newGoal = clampGoal($('dailyGoalInput').value);

      for (const p of PROFILES) {
        const cur = state.meta[p];
        const nextGoal = p === state.activeProfile ? newGoal : cur.dailyGoal;
        if (cur.name !== updates[p] || cur.dailyGoal !== nextGoal) {
          const updatedMeta = {
            ...cur,
            name: updates[p],
            dailyGoal: nextGoal,
            updatedAt: nowTs(cur.updatedAt),
          };
          state.meta[p] = updatedMeta;
          pushMetaOp(p, updatedMeta);
        }
      }

      saveState();
      renderAll();
      closeModal('settingsModal');
      showToast('Ayarlar kaydedildi.');
    });

    $('exportJsonBtn').addEventListener('click', exportJson);
    $('importJsonBtn').addEventListener('click', () => $('importFileInput').click());
    $('importFileInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) handleImportFile(file);
      e.target.value = '';
    });

    $('resetProfileBtn').addEventListener('click', resetActiveProfile);

    // Klavye kısayolları
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeModal('syncModal');
        closeModal('settingsModal');
        return;
      }

      if (document.querySelector('.modal-backdrop.is-open')) return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;

      if (ui.mode !== 'flashcards' || !ui.cachedDeck.length) return;

      if (e.code === 'Space' || e.key === 'Enter') {
        if (tag === 'button') return;
        e.preventDefault();
        ui.fcFlipped = !ui.fcFlipped;
        $('fcCard').classList.toggle('is-flipped', ui.fcFlipped);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (ui.fcIndex < ui.cachedDeck.length - 1) {
          ui.fcIndex++;
          ui.fcFlipped = false;
          renderFlashcardView();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (ui.fcIndex > 0) {
          ui.fcIndex--;
          ui.fcFlipped = false;
          renderFlashcardView();
        }
      } else if (e.key === '1') {
        e.preventDefault();
        fcMark('mastered');
      } else if (e.key === '2') {
        e.preventDefault();
        fcMark('review');
      } else if (e.key === '3') {
        e.preventDefault();
        fcMark('new');
      } else if (e.key === 's' || e.key === 'S') {
        const w = ui.cachedDeck[ui.fcIndex];
        if (w) speakWord(w.en);
      }
    });

    // Sekme geri gelince ve internet gelince eşitle
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.room && navigator.onLine) {
        pullFromCloud({ silent: true });
      }
    });

    window.addEventListener('online', () => {
      if (state.room) pullFromCloud({ silent: true });
      else updateSyncPill();
    });

    window.addEventListener('offline', () => {
      ui.syncState = 'offline';
      updateSyncPill();
    });
  }

  // ---------- Başlangıç ----------

  function init() {
    applyTheme(state.theme);

    // URL'de ?room=... varsa otomatik katıl
    const params = new URLSearchParams(window.location.search);
    const urlRoom = sanitizeRoom(params.get('room') || '');
    if (urlRoom && urlRoom !== state.room) {
      state.room = urlRoom;
      saveState();
      showToast(`"${urlRoom}" odası algılandı, bağlanılıyor…`);
    }

    bindEvents();
    renderAll();

    if (state.room) {
      pullFromCloud({ silent: true });
    }
    startPolling();
  }

  init();
})();
