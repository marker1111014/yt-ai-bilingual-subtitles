// ==UserScript==
// @name         YouTube AI 智慧雙語字幕 (斷句重組 / 獨立位置 / 單字偷看)
// @namespace    https://github.com/local/yt-smart-subtitles
// @version      1.3.0
// @description  解決 YouTube 字幕斷句破碎問題：先合併完整句子再 AI 翻譯；原文/譯文獨立拖曳定位；支援譯文預設模糊/隱藏、熱鍵偷看與單字即時語境查詢及生字匯出。支援 OpenAI / Groq / 本地 Ollama。
// @author       Antigravity
// @license      MIT
// @match        *://www.youtube.com/*
// @match        *://www.youtube-nocookie.com/embed/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      api.openai.com
// @connect      api.groq.com
// @connect      translate.googleapis.com
// @connect      translate.google.com
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==

(function () {
  'use strict';

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const STORAGE_KEY = 'yt_ai_smart_sub_config_v1';
  const DB_NAME = 'yt_ai_smart_sub_db_v2';
  const DB_STORE = 'subtitles';
  const VOCAB_STORE = 'vocab';

  // =========================================================================
  // 1. 預設設定與設定讀寫
  // =========================================================================
  const DEFAULT_CONFIG = {
    enabled: true,
    hideNative: true,
    autoTriggerCC: true,
    provider: 'openai', // 'openai' | 'groq' | 'ollama' | 'google' | 'custom'
    wordProvider: 'same', // 'same' | provider key (獨立設定單字翻譯引擎)
    providers: {
      openai: {
        label: 'OpenAI',
        endpoint: 'https://api.openai.com/v1/chat/completions',
        apiKey: '',
        model: 'gpt-4o-mini',
      },
      groq: {
        label: 'Groq',
        endpoint: 'https://api.groq.com/openai/v1/chat/completions',
        apiKey: '',
        model: 'llama-3.3-70b-versatile',
      },
      ollama: {
        label: '本地 Ollama',
        endpoint: 'http://localhost:11434/v1/chat/completions',
        apiKey: 'ollama',
        model: 'qwen2.5:14b',
      },
      google: {
        label: 'Google 翻譯（免費免金鑰）',
        endpoint: 'https://translate.googleapis.com/translate_a/single',
        apiKey: '',
        model: 'google-translate',
      },
      custom: {
        label: '自訂 OpenAI 相容介面',
        endpoint: '',
        apiKey: '',
        model: '',
      },
    },
    targetLang: '繁體中文',
    customPrompt: '',
    googleFallbackOnError: true,
    englishOnly: true,
    preferredSourceLangs: ['en', 'en-US', 'en-GB', 'ja', 'ko'],
    concurrency: 'auto', // 'auto' | '1' | '2' | '3'
    offsetMs: 0,         // 時間軸偏移 (ms)：正數延後字幕、負數提前字幕
    maxCacheEntries: 120,
    transMode: 'blur', // 'always' | 'blur' | 'hidden'
    blurAmount: 7,
    autoScaleFont: true,
    peekKey: 'z',       // 按住偷看清晰譯文
    cycleModeKey: 'x',  // 切換譯文模式 (blur / hidden / always)
    toggleKey: 'g',     // 開關 AI 字幕
    wordLookupOnClick: true,
    wordLookupOnHover: false,
    autoPauseOnLookup: true,
    srcStyle: {
      show: true,
      xPct: 50,
      yPct: 85,
      fontSize: 22,
      shortsFontSize: 16,
      color: '#ffffff',
      bgOpacity: 0.65,
      maxWidthPct: 82,
    },
    dstStyle: {
      show: true,
      xPct: 50,
      yPct: 74,
      fontSize: 19,
      shortsFontSize: 14,
      color: '#ffe58f',
      bgOpacity: 0.65,
      maxWidthPct: 82,
    },
  };

  function deepMerge(target, source) {
    const out = Array.isArray(target) ? [...target] : { ...target };
    if (!source || typeof source !== 'object') return out;
    for (const key of Object.keys(source)) {
      const sv = source[key];
      const tv = out[key];
      if (sv && typeof sv === 'object' && !Array.isArray(sv) && tv && typeof tv === 'object' && !Array.isArray(tv)) {
        out[key] = deepMerge(tv, sv);
      } else if (sv !== undefined) {
        out[key] = sv;
      }
    }
    return out;
  }

  function loadConfig() {
    try {
      const raw = GM_getValue(STORAGE_KEY, '');
      if (!raw) return deepMerge({}, DEFAULT_CONFIG);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const merged = deepMerge(DEFAULT_CONFIG, parsed);
      if (merged.providers && typeof merged.providers === 'object') {
        for (const [k, v] of Object.entries(merged.providers)) {
          if (!v || typeof v !== 'object') continue;
          if (k === 'custom' || /^custom_/.test(k)) {
            v.label = String(v.label || '自訂相容服務');
            v.endpoint = String(v.endpoint || '');
            v.apiKey = String(v.apiKey || '');
            v.model = String(v.model || '');
          }
        }
      }
      if (!merged.provider || !merged.providers?.[merged.provider]) {
        merged.provider = 'openai';
      }
      if (!merged.wordProvider || (merged.wordProvider !== 'same' && !merged.providers?.[merged.wordProvider])) {
        merged.wordProvider = 'same';
      }
      return merged;
    } catch {
      return deepMerge({}, DEFAULT_CONFIG);
    }
  }

  function saveConfig(cfg) {
    try {
      GM_setValue(STORAGE_KEY, JSON.stringify(cfg));
    } catch (e) {
      console.warn('[YT-AI-Sub] 儲存設定失敗:', e);
    }
  }

  let config = loadConfig();

  // =========================================================================
  // 2. Trusted-Types 安全 DOM 工具 (嚴禁 innerHTML / insertAdjacentHTML)
  // =========================================================================
  function el(tag, attrs = null, children = null) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined) continue;
        if (k === 'className') {
          node.className = v;
        } else if (k === 'style' && typeof v === 'object') {
          Object.assign(node.style, v);
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) {
            node.dataset[dk] = dv;
          }
        } else if (k in node && k !== 'list' && k !== 'type' && typeof v === 'boolean') {
          node[k] = v;
        } else {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children !== null && children !== undefined) {
      const list = Array.isArray(children) ? children : [children];
      for (const c of list) {
        if (c === null || c === undefined || c === false) continue;
        if (typeof c === 'string' || typeof c === 'number') {
          node.appendChild(document.createTextNode(String(c)));
        } else {
          node.appendChild(c);
        }
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  const NAMED_HTML_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
    ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  };

  function decodeHtmlEntities(str) {
    if (!str || !str.includes('&')) return str || '';
    const decodeOnce = (input) =>
      String(input).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, code) => {
        if (code[0] === '#') {
          const cp = code[1] === 'x' || code[1] === 'X'
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
          if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
            try { return String.fromCodePoint(cp); } catch {}
          }
          return full;
        }
        const named = NAMED_HTML_ENTITIES[code.toLowerCase()];
        return named !== undefined ? named : full;
      });
    let out = decodeOnce(str);
    if (/&(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);/i.test(out)) {
      out = decodeOnce(out);
    }
    return out;
  }

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  // =========================================================================
  // 3. IndexedDB 本地字幕與生字本快取 (含 LRU 自動淘汰)
  // =========================================================================
  let dbPromise = null;
  function getDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (db) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (!db) dbPromise = null;
        resolve(db || null);
      };
      try {
        const req = indexedDB.open(DB_NAME, 2);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains(DB_STORE)) {
            db.createObjectStore(DB_STORE, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(VOCAB_STORE)) {
            db.createObjectStore(VOCAB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => done(req.result);
        req.onerror = () => done(null);
        req.onblocked = () => done(null);
        if (!settled) {
          timer = setTimeout(() => done(null), 2000);
        }
      } catch {
        done(null);
      }
    });
    return dbPromise;
  }

  async function idbGetFrom(storeName, key) {
    const db = await getDb();
    if (!db) return null;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(val);
      };
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => done(req.result || null);
        req.onerror = () => done(null);
        tx.onabort = () => done(null);
        tx.onerror = () => done(null);
        if (!settled) {
          timer = setTimeout(() => done(null), 2000);
        }
      } catch {
        done(null);
      }
    });
  }

  async function idbGetAllFrom(storeName) {
    const db = await getDb();
    if (!db) return [];
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (val) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(val);
      };
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => done(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => done([]);
        tx.onabort = () => done([]);
        tx.onerror = () => done([]);
        if (!settled) {
          timer = setTimeout(() => done([]), 2000);
        }
      } catch {
        done([]);
      }
    });
  }

  async function idbPutTo(storeName, record) {
    const db = await getDb();
    if (!db) return;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(record);
        tx.oncomplete = done;
        tx.onerror = done;
        tx.onabort = done;
        if (!settled) {
          timer = setTimeout(done, 2000);
        }
      } catch {
        done();
      }
    });
  }

  async function idbDeleteFrom(storeName, key) {
    const db = await getDb();
    if (!db) return;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = done;
        tx.onerror = done;
        tx.onabort = done;
        if (!settled) {
          timer = setTimeout(done, 2000);
        }
      } catch {
        done();
      }
    });
  }

  async function idbClearStore(storeName) {
    const db = await getDb();
    if (!db) return;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = done;
        tx.onerror = done;
        tx.onabort = done;
        if (!settled) {
          timer = setTimeout(done, 2000);
        }
      } catch {
        done();
      }
    });
  }

  function idbGet(key) {
    return idbGetFrom(DB_STORE, key);
  }

  let lastPruneAt = 0;
  async function idbPut(record) {
    await idbPutTo(DB_STORE, record);
    const now = Date.now();
    if (now - lastPruneAt > 30000) {
      lastPruneAt = now;
      pruneSubtitleCache(config.maxCacheEntries || 120);
    }
  }

  function idbDelete(key) {
    return idbDeleteFrom(DB_STORE, key);
  }

  async function pruneSubtitleCache(maxEntries = 120) {
    try {
      const all = await idbGetAllFrom(DB_STORE);
      if (all.length <= maxEntries) return;
      all.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      const excess = all.length - maxEntries;
      for (let i = 0; i < excess; i++) {
        if (all[i]?.key) await idbDeleteFrom(DB_STORE, all[i].key);
      }
    } catch {}
  }

  // =========================================================================
  // 4. 狀態管理 & YouTube PO Token / Timedtext / Player 攔截器
  // =========================================================================
  const state = {
    videoId: '',
    poToken: '',
    captionTracks: [],
    activeTrackKey: '', // e.g. `${langCode}::${kind || 'manual'}`
    rawPayloadHash: '',
    mode: 'none',       // 'punctuated' | 'asr' | 'none'
    sentences: [],      // [{ id, startMs, endMs, src, dst, tokStart?, tokEnd? }]
    tokens: [],         // ASR 詞級時間戳 [{ text, norm, startMs, endMs }]
    asrCovered: [],     // boolean[]
    translating: false,
    translationQueueRunning: false,
    translateEpoch: 0,
    activeReqs: new Set(),
    translatingWindowMs: -1,
    statusText: '待命中',
    activeSentenceId: null,
    peeking: false,
    pausedByLookup: false,
    lookupCache: new Map(),
    interceptedUrls: new Map(), // `${vid}::${trackKey}` -> url
    playerResponses: new Map(), // vid -> playerResponse
    autoCCAttemptVid: '',
    autoCCAttemptCount: 0,
    initInFlightVid: '',
    autoCCCooldownUntil: 0,
    lastTranslationProgressAt: 0,
    userManualTrack: false,
    nonEnglishSkipped: false,
  };

  function isEnglishLangCode(langCode) {
    const lc = String(langCode || '').trim().toLowerCase().replace(/^a\./, '');
    return lc === 'en' || lc.startsWith('en-') || lc.startsWith('en_');
  }

  let activeTranslationRunId = 0;
  function abortActiveTranslation() {
    state.translateEpoch++;
    activeTranslationRunId++;
    state.translating = false;
    state.translatingWindowMs = -1;
    state.translationQueueRunning = false;
    state.lastTranslationProgressAt = 0;
    const reqs = Array.from(state.activeReqs);
    state.activeReqs.clear();
    for (const req of reqs) {
      try {
        req.abort();
      } catch {}
    }
  }

  function getVideoIdFromUrl() {
    try {
      const u = new URL(location.href);
      if (u.pathname.startsWith('/shorts/')) {
        return u.pathname.split('/')[2] || '';
      }
      if (u.pathname.startsWith('/embed/')) {
        const seg = u.pathname.split('/')[2] || '';
        if (seg && seg !== 'videoseries') return seg;
      }
      return u.searchParams.get('v') || '';
    } catch {
      return '';
    }
  }

  function extractPoTokenFromObject(obj, visited = new Set(), depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 6 || visited.has(obj)) return '';
    visited.add(obj);
    for (const k of Object.keys(obj)) {
      try {
        const val = obj[k];
        const lk = k.toLowerCase();
        if ((lk === 'potoken' || lk === 'po_token') && typeof val === 'string' && val.length > 15) {
          return val;
        }
        if (typeof val === 'string' && (val.startsWith('web.subs') || val.startsWith('web+'))) {
          return val;
        }
        if (val && typeof val === 'object') {
          const found = extractPoTokenFromObject(val, visited, depth + 1);
          if (found) return found;
        }
      } catch {
        // ignore getter errors
      }
    }
    return '';
  }

  function isShortsPage() {
    try {
      return location.pathname.startsWith('/shorts/');
    } catch {
      return false;
    }
  }

  function getPlayerElement() {
    if (isShortsPage()) {
      const activeReel = document.querySelector('ytd-reel-video-renderer[is-active]');
      if (activeReel) {
        const reelPlayer =
          activeReel.querySelector('#shorts-player') ||
          activeReel.querySelector('.html5-video-player');
        if (reelPlayer) return reelPlayer;
      }
      const allShortsPlayers = document.querySelectorAll('#shorts-player');
      for (const sp of allShortsPlayers) {
        try {
          const r = sp.getBoundingClientRect();
          if (r && r.width > 10 && r.height > 10) return sp;
        } catch {}
      }
      return document.getElementById('shorts-player');
    }
    const mp = document.getElementById('movie_player');
    if (mp) {
      try {
        const r = mp.getBoundingClientRect();
        if (!r || (r.width > 10 && r.height > 10)) return mp;
      } catch {
        return mp;
      }
    }
    const candidates = document.querySelectorAll('.html5-video-player');
    for (const cand of candidates) {
      try {
        const r = cand.getBoundingClientRect();
        if (r && r.width > 10 && r.height > 10) return cand;
      } catch {}
    }
    return mp;
  }

  function getVideoElement() {
    const player = getPlayerElement();
    if (player) {
      if (typeof player.querySelectorAll === 'function') {
        const vids = player.querySelectorAll('video');
        if (vids && vids.length > 0) {
          for (const v of vids) {
            if (v && (!v.paused || v.currentTime > 0 || v.readyState >= 2)) return v;
          }
          return vids[0];
        }
      }
      const v = typeof player.querySelector === 'function' ? player.querySelector('video') : null;
      if (v) return v;
    }
    if (isShortsPage()) {
      return document.querySelector('ytd-reel-video-renderer[is-active] video');
    }
    return document.querySelector('video.html5-main-video');
  }

  function getPlayerResponse(targetVid = '') {
    const vid = targetVid || getVideoIdFromUrl();
    if (vid && state.playerResponses.has(vid)) {
      return state.playerResponses.get(vid);
    }
    try {
      const player = getPlayerElement();
      if (player && typeof player.getPlayerResponse === 'function') {
        const pr = player.getPlayerResponse();
        if (pr && pr.videoDetails && (!vid || pr.videoDetails.videoId === vid)) return pr;
      }
    } catch {}
    if (isShortsPage()) {
      try {
        const activeReel = document.querySelector('ytd-reel-video-renderer[is-active]');
        const candidates = [
          activeReel?.data?.playerResponse,
          activeReel?.__data?.data?.playerResponse,
          activeReel?.__data?.playerResponse,
        ];
        for (const pr of candidates) {
          if (pr && pr.videoDetails && (!vid || pr.videoDetails.videoId === vid)) {
            state.playerResponses.set(pr.videoDetails.videoId, pr);
            return pr;
          }
        }
      } catch {}
    }
    if (
      pageWin.ytInitialPlayerResponse &&
      pageWin.ytInitialPlayerResponse.videoDetails &&
      (!vid || pageWin.ytInitialPlayerResponse.videoDetails.videoId === vid)
    ) {
      return pageWin.ytInitialPlayerResponse;
    }
    try {
      const rawEmbedded =
        (typeof pageWin.ytcfg?.get === 'function' && pageWin.ytcfg.get('PLAYER_VARS')?.embedded_player_response) ||
        pageWin.ytcfg?.data_?.PLAYER_VARS?.embedded_player_response;
      if (rawEmbedded) {
        const parsed = typeof rawEmbedded === 'string' ? JSON.parse(rawEmbedded) : rawEmbedded;
        const embedPr = parsed?.embedPreview?.thumbnailPreviewRenderer ? parsed : parsed;
        if (embedPr && embedPr.videoDetails && (!vid || embedPr.videoDetails.videoId === vid)) {
          state.playerResponses.set(embedPr.videoDetails.videoId, embedPr);
          return embedPr;
        }
      }
    } catch {}
    return null;
  }

  function scanForPoToken(playerResponse) {
    if (state.poToken) return state.poToken;
    try {
      const sid = playerResponse?.serviceIntegrityDimensions?.poToken;
      if (sid && typeof sid === 'string') {
        state.poToken = sid;
        return sid;
      }
      const stp = playerResponse?.serviceTrackingParams;
      if (Array.isArray(stp)) {
        for (const item of stp) {
          const found = item?.params?.find((p) => p.key === 'pot');
          if (found?.value) {
            state.poToken = found.value;
            return found.value;
          }
        }
      }
      for (const target of [playerResponse, pageWin.ytcfg, pageWin.ytplayer]) {
        const tok = extractPoTokenFromObject(target);
        if (tok) {
          state.poToken = tok;
          return tok;
        }
      }
    } catch {}
    return '';
  }

  function extractAllPlayerResponses(obj, out = new Map(), visited = new Set(), depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 8 || visited.has(obj)) return out;
    visited.add(obj);
    try {
      if (obj.videoDetails && typeof obj.videoDetails.videoId === 'string') {
        const vid = obj.videoDetails.videoId;
        if (vid && (!out.has(vid) || obj.captions)) {
          out.set(vid, obj);
        }
      }
      if (Array.isArray(obj)) {
        for (const item of obj) {
          if (item && typeof item === 'object') {
            extractAllPlayerResponses(item, out, visited, depth + 1);
          }
        }
      } else {
        for (const k of Object.keys(obj)) {
          const v = obj[k];
          if (v && typeof v === 'object') {
            extractAllPlayerResponses(v, out, visited, depth + 1);
          }
        }
      }
    } catch {}
    return out;
  }

  function handlePlayerResponseIntercepted(bodyText) {
    if (!bodyText || bodyText[0] !== '{') return;
    try {
      const data = JSON.parse(bodyText);
      const foundMap = extractAllPlayerResponses(data);
      if (foundMap.size === 0) return;

      const currentVid = getVideoIdFromUrl();
      let matchedCurrent = false;
      for (const [vid, pr] of foundMap.entries()) {
        const existing = state.playerResponses.get(vid);
        if (!existing || pr.captions || !existing.captions) {
          state.playerResponses.set(vid, pr);
        }
        if (state.playerResponses.size > 20) {
          const firstKey = state.playerResponses.keys().next().value;
          if (firstKey !== currentVid) {
            state.playerResponses.delete(firstKey);
          }
        }
        if (vid === currentVid) {
          scanForPoToken(pr);
          matchedCurrent = true;
        }
      }
      if (matchedCurrent) {
        setTimeout(() => tryInitVideoCaptions(0), 60);
      }
    } catch {}
  }

  function handleTimedtextIntercepted(urlStr, bodyText) {
    try {
      const fullUrl = new URL(urlStr, location.origin);
      const vid = fullUrl.searchParams.get('v') || state.videoId || getVideoIdFromUrl();
      const currentVid = getVideoIdFromUrl();
      if (currentVid && vid && vid !== currentVid) return;

      const pot = fullUrl.searchParams.get('pot');
      if (pot) state.poToken = pot;

      if (!bodyText || !bodyText.trim()) return;

      const tlang = fullUrl.searchParams.get('tlang');
      const lang = fullUrl.searchParams.get('lang') || 'unknown';
      const kind = fullUrl.searchParams.get('kind') || '';
      const trackKey = `${lang}::${kind || 'manual'}${tlang ? '::t_' + tlang : ''}`;
      const effectiveVid = vid || currentVid;
      if (effectiveVid) {
        state.interceptedUrls.set(`${effectiveVid}::${trackKey}`, fullUrl.toString());
      }

      // 若為 YouTube 自動翻譯軌 (tlang) 且我們已有原始軌，不自動覆蓋
      if (tlang && state.activeTrackKey && !state.activeTrackKey.includes('::t_')) {
        return;
      }

      const englishOnly = config.englishOnly !== false;
      const pr = effectiveVid ? getPlayerResponse(effectiveVid) : null;
      const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || state.captionTracks;
      const best = tracks && tracks.length > 0 ? pickBestTrack(tracks) : null;

      if (englishOnly && !state.userManualTrack) {
        if (!isEnglishLangCode(lang) || tlang) {
          const fallbackTarget = best || (isEnglishLangCode(lang) ? { languageCode: lang, kind: kind === 'asr' ? 'asr' : '' } : null);
          if (fallbackTarget && !state.activeTrackKey) {
            fetchTrackWithFallback(effectiveVid, fallbackTarget);
          } else if (tracks && tracks.length > 0 && !best) {
            state.nonEnglishSkipped = true;
            state.statusText = '此影片沒有英文字幕，已自動休眠不顯示';
            updateNativeCaptionHiding();
            updateUiMeta();
          }
          return;
        }
      } else if (effectiveVid && !state.userManualTrack && !state.activeTrackKey) {
        // 未限制僅英文時，仍優先抓取偏好原文字幕取代機器翻譯軌或非首選軌
        if (best && (tlang || (pot && best.languageCode !== lang))) {
          fetchTrackWithFallback(effectiveVid, best).then((ok) => {
            if (!ok && getVideoIdFromUrl() === effectiveVid && state.sentences.length === 0) {
              processRawSubtitlePayload(effectiveVid, trackKey, bodyText);
            }
          });
          return;
        }
      }

      processRawSubtitlePayload(effectiveVid, trackKey, bodyText);
    } catch (e) {
      console.warn('[YT-AI-Sub] 解析攔截字幕出錯:', e);
    }
  }

  // 在 document-start 安裝網路攔截器 (保留原生原型鏈與行為)
  (function installNetworkHooks() {
    try {
      const XHRProto = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype;
      if (XHRProto && !XHRProto.__ytAiSubHooked) {
        XHRProto.__ytAiSubHooked = true;
        const origOpen = XHRProto.open;
        const origSend = XHRProto.send;
        XHRProto.open = function (method, url) {
          try {
            this.__ytAiSubUrl = typeof url === 'string' ? url : url ? String(url) : '';
          } catch {}
          return origOpen.apply(this, arguments);
        };
        XHRProto.send = function () {
          try {
            const url = this.__ytAiSubUrl || '';
            if (url.includes('/api/timedtext') || url.includes('/youtubei/v1/player') || url.includes('/youtubei/v1/reel/')) {
              this.addEventListener('load', () => {
                try {
                  if (this.status === 200) {
                    const finalUrl = this.responseURL || url;
                    const dispatchText = (txt) => {
                      if (url.includes('/api/timedtext')) {
                        handleTimedtextIntercepted(finalUrl, txt);
                      } else if (txt) {
                        handlePlayerResponseIntercepted(txt);
                      }
                    };
                    if (!this.responseType || this.responseType === 'text') {
                      dispatchText(this.responseText);
                    } else if (this.responseType === 'json' && this.response) {
                      dispatchText(JSON.stringify(this.response));
                    } else if (this.responseType === 'arraybuffer' && this.response) {
                      dispatchText(new TextDecoder().decode(this.response));
                    } else if (this.responseType === 'document' && this.response && typeof XMLSerializer !== 'undefined') {
                      dispatchText(new XMLSerializer().serializeToString(this.response));
                    } else if (this.responseType === 'blob' && this.response && typeof this.response.text === 'function') {
                      this.response.text().then(dispatchText).catch(() => {});
                    }
                  }
                } catch {}
              });
            }
          } catch {}
          return origSend.apply(this, arguments);
        };
      }

      if (typeof pageWin.fetch === 'function' && !pageWin.fetch.__ytAiSubHooked) {
        const origFetch = pageWin.fetch;
        const wrappedFetch = function (input) {
          let url = '';
          try {
            url =
              typeof input === 'string'
                ? input
                : input && typeof input.url === 'string'
                  ? input.url
                  : input instanceof URL || (input && typeof input.href === 'string')
                    ? input.href
                    : '';
          } catch {}
          const p = origFetch.apply(this, arguments);
          p.then((res) => {
            const effUrl = (res && res.url) || url;
            if (!effUrl || !(effUrl.includes('/api/timedtext') || effUrl.includes('/youtubei/v1/player') || effUrl.includes('/youtubei/v1/reel/'))) {
              return;
            }
            if (res && res.ok) {
              res
                .clone()
                .text()
                .then((txt) => {
                  if (!txt) return;
                  if (effUrl.includes('/api/timedtext')) {
                    handleTimedtextIntercepted(effUrl, txt);
                  } else {
                    handlePlayerResponseIntercepted(txt);
                  }
                })
                .catch(() => {});
            }
          }).catch(() => {});
          return p;
        };
        wrappedFetch.__ytAiSubHooked = true;
        pageWin.fetch = wrappedFetch;
      }
    } catch (e) {
      console.warn('[YT-AI-Sub] 安裝網路攔截失敗:', e);
    }
  })();

  // =========================================================================
  // 5. 字幕解析 (JSON3 / XML) + 語意斷句重組核心
  // =========================================================================
  // 通用清除：YouTube 字幕中所有方括號擬聲詞/音效標記（如 [music]、[snorts]、[clears throat]、[音樂]）、換人符號 >>、音符 ♪ 及常見圓括號音效
  const INLINE_SOUND_ANNOTATION_RE =
    /\[\s*(?=[^\[\]\r\n]*[A-Za-z\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])[^\[\]\r\n]{1,40}\s*\]|\(\s*(?:music|bgm|snorts?|sighs?|laughs?|laughter|chuckles?|giggles?|applause|cheering|cough(?:s|ing)?|groans?|gasps?|screams?|screaming|sobs?|crying|sniffs?|yawns?|clears throat|inhales?|exhales?|inaudible|silence|footsteps|doorbell|bell|beeps?|static|buzzing|音樂|音乐|音楽|笑聲|笑声|拍手|掌聲|掌声|嘆氣|叹气|咳嗽|鼻音|歡呼|欢呼)\s*\)|>{2,}|＞{2,}|»+|♪+/gi;

  function isSoundAnnotation(text) {
    return /^(\[[^\]]+\]|\([^)]+\)|♪.*)$/.test(text.trim());
  }

  function stripInlineSoundAnnotations(text) {
    return String(text || '')
      .replace(INLINE_SOUND_ANNOTATION_RE, ' ')
      .replace(/\s+([,.;:!?，。！？；：])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function parseJson3Raw(data) {
    if (!data || !Array.isArray(data.events)) return null;
    const rawEvents = [];
    for (const ev of data.events) {
      if (!Array.isArray(ev.segs) || ev.segs.length === 0) continue;
      if (ev.tStartMs === undefined || !Number.isFinite(Number(ev.tStartMs))) continue;
      const joined = ev.segs.map((s) => s.utf8 || '').join('');
      const clean = joined.replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      if (ev.aAppend === 1 && !clean) continue;
      const startMs = Math.max(0, Number(ev.tStartMs) || 0);
      const durMs = Math.max(200, Number(ev.dDurationMs) || 2500);
      rawEvents.push({
        startMs,
        endMs: startMs + durMs,
        segs: ev.segs,
        text: clean,
      });
    }
    rawEvents.sort((a, b) => a.startMs - b.startMs);
    return rawEvents;
  }

  function getXmlAttr(attrStr, attrName) {
    const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    const m = re.exec(attrStr || '');
    return m ? decodeHtmlEntities(m[1] !== undefined ? m[1] : m[2]) : '';
  }

  function parseXmlRaw(xmlText) {
    // 使用純 JS 解析 XML，避免 Chrome Trusted Types 阻擋 DOMParser.parseFromString 導致解析靜默失敗
    const out = [];
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = textRe.exec(xmlText)) !== null) {
      const attrs = m[1];
      const inner = m[2].replace(/<[^>]+>/g, '');
      const startMs = Math.max(0, Math.round((parseFloat(getXmlAttr(attrs, 'start')) || 0) * 1000));
      const durMs = Math.max(200, Math.round((parseFloat(getXmlAttr(attrs, 'dur')) || 2.5) * 1000));
      const clean = decodeHtmlEntities(inner).replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      out.push({ startMs, endMs: startMs + durMs, segs: null, text: clean });
    }
    if (out.length > 0) {
      out.sort((a, b) => a.startMs - b.startMs);
      return out;
    }

    // SRV3 <p t="..." d="...">...<s t="...">word</s>...</p>
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    while ((m = pRe.exec(xmlText)) !== null) {
      const attrs = m[1];
      const body = m[2];
      const startMs = Math.max(0, parseInt(getXmlAttr(attrs, 't') || '0', 10) || 0);
      const durMs = Math.max(200, parseInt(getXmlAttr(attrs, 'd') || '2500', 10) || 2500);

      const segs = [];
      const sRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/gi;
      let sm;
      while ((sm = sRe.exec(body)) !== null) {
        const tOff = parseInt(getXmlAttr(sm[1], 't') || '0', 10);
        const wordText = decodeHtmlEntities(sm[2].replace(/<[^>]+>/g, ''));
        if (wordText) {
          segs.push({
            utf8: wordText,
            tOffsetMs: Number.isFinite(tOff) && tOff >= 0 ? tOff : 0,
          });
        }
      }

      const clean = (
        segs.length > 0
          ? segs.map((s) => s.utf8).join('')
          : decodeHtmlEntities(body.replace(/<[^>]+>/g, ''))
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) continue;
      out.push({
        startMs,
        endMs: startMs + durMs,
        segs: segs.length > 0 ? segs : null,
        text: clean,
      });
    }
    out.sort((a, b) => a.startMs - b.startMs);
    return out;
  }

  function parseVttTimestampMs(ts) {
    const parts = String(ts || '').trim().replace(',', '.').split(':');
    if (parts.length < 2 || parts.length > 3) return NaN;
    const sec = parseFloat(parts[parts.length - 1]);
    const min = parseInt(parts[parts.length - 2], 10);
    const hr = parts.length === 3 ? parseInt(parts[0], 10) : 0;
    if (!Number.isFinite(sec) || !Number.isFinite(min) || !Number.isFinite(hr)) return NaN;
    return Math.max(0, Math.round((hr * 3600 + min * 60 + sec) * 1000));
  }

  function parseVttRaw(vttText) {
    const out = [];
    const blocks = String(vttText || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const m = lines[timeIdx].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!m) continue;
      const startMs = parseVttTimestampMs(m[1]);
      const endMs = parseVttTimestampMs(m[2]);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
      const rawText = lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '');
      const clean = decodeHtmlEntities(rawText).replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      const safeEnd = Math.max(startMs + 200, endMs);
      if (out.length > 0 && out[out.length - 1].text === clean && startMs <= out[out.length - 1].endMs + 200) {
        out[out.length - 1].endMs = Math.max(out[out.length - 1].endMs, safeEnd);
        continue;
      }
      out.push({ startMs, endMs: safeEnd, segs: null, text: clean });
    }
    out.sort((a, b) => a.startMs - b.startMs);
    return out;
  }

  function hasTerminalPunctuation(text, nextText = '') {
    const t = text.trim();
    if (!/([.!?。！？…]|[.!?]["'”’\)\]])$/.test(t)) return false;
    if (/[!?。！？…]["'”’\)\]]?$/.test(t)) return true;

    // 句尾為英文句點 '.' 時，排除常見稱謂/縮寫與句中縮寫詞 (如 Dr. / U.S. + 小寫續接)
    const cleanTail = t.replace(/["'”’\)\]]+$/, '');
    const titleAbbr = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|e\.g|i\.e|No|Fig|Vol|Jan|Feb|Mar|Apr|Aug|Sept|Oct|Nov|Dec)\.$/i;
    if (titleAbbr.test(cleanTail)) return false;

    const acronymOrEtc = /(?:(?:\b[A-Za-z]\.){2,}|\b(?:etc|Inc|Ltd|Co|Corp|U\.S|U\.K|Ph\.D)\.)\.?$/i;
    if (acronymOrEtc.test(cleanTail) && /^[a-z]/.test((nextText || '').trim())) {
      return false;
    }
    return true;
  }

  function detectPunctuatedTrack(rawEvents) {
    if (!rawEvents || rawEvents.length === 0) return false;
    let punctCount = 0;
    const sampleSize = Math.min(rawEvents.length, 40);
    for (let i = 0; i < sampleSize; i++) {
      if (/[.!?。！？]/.test(rawEvents[i].text)) punctCount++;
    }
    return punctCount / sampleSize >= 0.15;
  }

  // 將單一 cue 內部若包含多個完整句子時先拆開（保護縮寫如 Dr., Mr., U.S., 3.14 等）
  function splitCueAtSentenceEnds(cue) {
    const text = cue.text;
    if (text.length < 10) return [cue];

    const splitIndices = [];
    const abbrRegex = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|Vol|Jan|Feb|Mar|Apr|Aug|Sept|Oct|Nov|Dec)$/i;

    for (let i = 0; i < text.length - 1; i++) {
      const ch = text[i];
      if (ch === '。' || ch === '！' || ch === '？') {
        splitIndices.push(i + 1);
      } else if (ch === '.' || ch === '!' || ch === '?') {
        const next = text[i + 1];
        if (next !== ' ' && next !== '"' && next !== "'" && next !== '”' && next !== '’') continue;
        if (ch === '.') {
          // 忽略小數點、省略號、縮寫、單字母縮寫 (如 U.S.)
          if (i > 0 && /\d/.test(text[i - 1]) && i + 1 < text.length && /\d/.test(text[i + 1])) continue;
          if (text[i + 1] === '.' || (i > 0 && text[i - 1] === '.')) continue;
          const prefix = text.slice(Math.max(0, i - 12), i);
          if (abbrRegex.test(prefix)) continue;
          if (/\b[A-Z]$/.test(prefix)) continue;
        }
        let endPos = i + 1;
        while (endPos < text.length && /["'”’\)\]]/.test(text[endPos])) endPos++;
        if (endPos < text.length && text[endPos] === ' ') {
          splitIndices.push(endPos);
        }
      }
    }

    if (splitIndices.length === 0) return [cue];

    const parts = [];
    let lastIdx = 0;
    const totalLen = Math.max(1, text.length);
    const dur = Math.max(300, cue.endMs - cue.startMs);

    for (const idx of splitIndices) {
      const sub = text.slice(lastIdx, idx).trim();
      if (sub) {
        const sMs = Math.round(cue.startMs + (dur * lastIdx) / totalLen);
        const eMs = Math.round(cue.startMs + (dur * idx) / totalLen);
        parts.push({ startMs: sMs, endMs: Math.max(sMs + 250, eMs), text: sub });
      }
      lastIdx = idx;
    }
    const tail = text.slice(lastIdx).trim();
    if (tail) {
      const sMs = Math.round(cue.startMs + (dur * lastIdx) / totalLen);
      parts.push({ startMs: sMs, endMs: Math.max(sMs + 250, cue.endMs), text: tail });
    }
    return parts.length > 0 ? parts : [cue];
  }

  function isCjkDominant(str) {
    const nonWs = (str || '').replace(/\s+/g, '');
    if (!nonWs) return false;
    const cjkMatches = nonWs.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
    return (cjkMatches ? cjkMatches.length : 0) / nonWs.length >= 0.3;
  }

  // 針對有標點字幕：跨 cue 合併不完整句子
  function buildPunctuatedSentences(rawEvents) {
    // 1. 修正相鄰重疊時間並切分多句 cue
    const subCues = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      let endMs = ev.endMs;
      if (i + 1 < rawEvents.length && endMs > rawEvents[i + 1].startMs + 200) {
        endMs = Math.max(ev.startMs + 300, rawEvents[i + 1].startMs);
      }
      const parts = splitCueAtSentenceEnds({ startMs: ev.startMs, endMs, text: ev.text });
      for (const p of parts) subCues.push(p);
    }

    // 2. 跨 cue 合併直到句末標點、大停頓或 CJK/英文長度上限
    const merged = [];
    let cur = null;
    for (const sc of subCues) {
      const cleanedText = stripInlineSoundAnnotations(sc.text);
      if (!cleanedText) {
        continue;
      }
      if (isSoundAnnotation(cleanedText)) {
        if (cur) {
          merged.push(cur);
          cur = null;
        }
        merged.push({ startMs: sc.startMs, endMs: sc.endMs, src: cleanedText, dst: '', skipTranslate: true });
        continue;
      }

      if (!cur) {
        cur = { startMs: sc.startMs, endMs: sc.endMs, src: cleanedText, dst: '' };
      } else {
        const gap = sc.startMs - cur.endMs;
        const cjk = isCjkDominant(cur.src + cleanedText);
        const maxLen = cjk ? 75 : 190;
        const clauseThreshold = cjk ? 42 : 110;
        const trimmedCur = cur.src.trim();
        const trimmedNext = cleanedText.trim();
        const combinedLen = cur.src.length + (cjk ? 0 : 1) + cleanedText.length;
        const combinedDur = sc.endMs - cur.startMs;

        const isClauseBreak =
          cur.src.length > clauseThreshold &&
          (/[;；：—–]$/.test(trimmedCur) ||
            (cjk && /[,，、]$/.test(trimmedCur)) ||
            (!cjk &&
              /,$/.test(trimmedCur) &&
              /^(and|but|so|because|however|which|although|though|while|whereas|since|yet|or)\b/i.test(trimmedNext)));

        const shouldFlush =
          hasTerminalPunctuation(cur.src, cleanedText) ||
          isClauseBreak ||
          gap > 1500 ||
          combinedLen > maxLen ||
          combinedDur > 14000;

        if (shouldFlush) {
          merged.push(cur);
          cur = { startMs: sc.startMs, endMs: sc.endMs, src: cleanedText, dst: '' };
        } else {
          const needsSpace =
            !/[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef]$/.test(cur.src) &&
            !/^[\u4e00-\u9fff\u3040-\u30ff\u3000-\u303f\uff00-\uffef]/.test(cleanedText);
          cur.src = cur.src + (needsSpace ? ' ' : '') + cleanedText;
          cur.endMs = Math.max(cur.endMs, sc.endMs);
        }
      }
    }
    if (cur) merged.push(cur);

    return merged.map((item, idx) => ({
      id: idx,
      startMs: item.startMs,
      endMs: item.endMs,
      src: item.src,
      dst: item.skipTranslate ? item.src : item.dst,
      skipTranslate: !!item.skipTranslate,
    }));
  }

  function normalizeText(str) {
    return (str || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, '');
  }

  // 針對無標點 ASR（同時相容逐詞 tOffsetMs 與 2026 分塊 chunk）：拆出精細詞級時間戳
  function buildAsrTokens(rawEvents) {
    const tokens = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      const nextEvStart = i + 1 < rawEvents.length ? rawEvents[i + 1].startMs : ev.endMs;
      const evEnd = Math.max(ev.startMs + 250, Math.min(ev.endMs, nextEvStart > ev.startMs ? nextEvStart : ev.endMs));

      if (Array.isArray(ev.segs) && ev.segs.length > 0) {
        for (let j = 0; j < ev.segs.length; j++) {
          const seg = ev.segs[j];
          const segStr = stripInlineSoundAnnotations((seg.utf8 || '').replace(/\s+/g, ' ').trim());
          if (!segStr || isSoundAnnotation(segStr)) continue;

          const segOffset = Number(seg.tOffsetMs) || 0;
          const segStart = ev.startMs + segOffset;
          let segEnd = evEnd;
          for (let k = j + 1; k < ev.segs.length; k++) {
            if (typeof ev.segs[k].tOffsetMs === 'number') {
              segEnd = Math.max(segStart + 120, ev.startMs + ev.segs[k].tOffsetMs);
              break;
            }
          }

          // 若 seg 包含多個單字 (如新版分塊 A/B 測試)，按字元長度比例內插每個單字時間戳
          const words = segStr.split(/\s+/).filter(Boolean);
          if (words.length <= 1) {
            tokens.push({
              text: segStr,
              norm: normalizeText(segStr),
              startMs: segStart,
              endMs: Math.max(segStart + 100, segEnd),
            });
          } else {
            const totalChars = Math.max(1, words.reduce((a, w) => a + w.length, 0));
            const segDur = Math.max(words.length * 100, segEnd - segStart);
            let acc = 0;
            for (const w of words) {
              const ws = Math.round(segStart + (segDur * acc) / totalChars);
              acc += w.length;
              const we = Math.round(segStart + (segDur * acc) / totalChars);
              tokens.push({
                text: w,
                norm: normalizeText(w),
                startMs: ws,
                endMs: Math.max(ws + 80, we),
              });
            }
          }
        }
      } else {
        const cleanEvText = stripInlineSoundAnnotations(ev.text);
        if (!cleanEvText) continue;
        const words = cleanEvText.split(/\s+/).filter((w) => w && !isSoundAnnotation(w));
        if (words.length === 0) continue;
        const totalChars = Math.max(1, words.reduce((a, w) => a + w.length, 0));
        const dur = Math.max(words.length * 100, evEnd - ev.startMs);
        let acc = 0;
        for (const w of words) {
          const ws = Math.round(ev.startMs + (dur * acc) / totalChars);
          acc += w.length;
          const we = Math.round(ev.startMs + (dur * acc) / totalChars);
          tokens.push({
            text: w,
            norm: normalizeText(w),
            startMs: ws,
            endMs: Math.max(ws + 80, we),
          });
        }
      }
    }

    // 確保單調遞增且不互相穿插
    for (let i = 0; i < tokens.length; i++) {
      if (i > 0 && tokens[i].startMs < tokens[i - 1].startMs) {
        tokens[i].startMs = tokens[i - 1].endMs;
      }
      if (tokens[i].endMs <= tokens[i].startMs) {
        tokens[i].endMs = tokens[i].startMs + 120;
      }
    }
    return tokens;
  }

  function stripEchoedPrevSentence(aiItems, prevSentence, prevDst = '') {
    if (!prevSentence || !aiItems || aiItems.length === 0) return aiItems;
    const prevNorm = normalizeText(prevSentence);
    if (prevNorm.length < 10) return aiItems;

    const firstSrc = String(aiItems[0].src || '').trim();
    const firstNorm = normalizeText(firstSrc);
    if (!firstNorm) return aiItems;

    // 情境 A：LLM 把整句前文重複輸出一遍
    if (firstNorm === prevNorm || (firstNorm.length <= prevNorm.length + 6 && prevNorm.includes(firstNorm) && firstNorm.length >= prevNorm.length * 0.75)) {
      return aiItems.slice(1);
    }

    // 情境 B：LLM 把前文接在第一句開頭（同時修剪譯文裡重複的前文譯句）
    const tailProbe = prevNorm.slice(-Math.min(18, prevNorm.length));
    if (firstNorm.startsWith(prevNorm.slice(0, Math.min(16, prevNorm.length))) && firstNorm.includes(tailProbe)) {
      const words = firstSrc.split(/\s+/);
      let accNorm = '';
      let cutWordIdx = -1;
      for (let i = 0; i < words.length; i++) {
        accNorm += normalizeText(words[i]);
        if (accNorm.length >= prevNorm.length - 3 && accNorm.endsWith(tailProbe.slice(-6))) {
          cutWordIdx = i + 1;
          break;
        }
      }
      if (cutWordIdx > 0 && cutWordIdx < words.length) {
        let nextDst = String(aiItems[0].dst || '').trim();
        const prevDstNorm = normalizeText(prevDst);
        const dstNorm = normalizeText(nextDst);
        if (prevDstNorm.length >= 4 && dstNorm.startsWith(prevDstNorm.slice(0, Math.min(6, prevDstNorm.length)))) {
          let accDst = '';
          let cutPos = -1;
          for (let c = 0; c < nextDst.length; c++) {
            accDst += normalizeText(nextDst[c]);
            if (accDst.length >= prevDstNorm.length) {
              cutPos = c + 1;
              while (cutPos < nextDst.length && /[。！？!?，,、；;：:\s"'”’」』\)\]]/.test(nextDst[cutPos])) {
                cutPos++;
              }
              break;
            }
          }
          if (cutPos > 0 && cutPos < nextDst.length && nextDst.slice(cutPos).trim().length >= 2) {
            nextDst = nextDst.slice(cutPos).trim();
          }
        } else if (words.length > 0 && cutWordIdx / words.length >= 0.35) {
          const splitMatch = nextDst.match(/^.+?[。！？!?]+(?:\s*)/);
          if (splitMatch && nextDst.slice(splitMatch[0].length).trim().length >= 3) {
            nextDst = nextDst.slice(splitMatch[0].length).trim();
          }
        }
        const cloned = aiItems.slice();
        cloned[0] = { ...cloned[0], src: words.slice(cutWordIdx).join(' ').trim(), dst: nextDst };
        return cloned;
      }
    }
    return aiItems;
  }

  // 將 AI 補全標點與斷句後的句子陣列，精準對齊回 tokens[startTokIdx .. endTokIdx]
  function alignAiSentencesToTokens(aiItems, tokens, startTokIdx, endTokIdx, prevSentence = '', prevDst = '') {
    const cleanedItems = stripEchoedPrevSentence(aiItems, prevSentence, prevDst);
    const slice = tokens.slice(startTokIdx, endTokIdx + 1);
    if (slice.length === 0 || cleanedItems.length === 0) return { aligned: [], nextTokIdx: endTokIdx + 1 };

    let rawNorm = '';
    const charToLocalTok = [];
    for (let i = 0; i < slice.length; i++) {
      const n = slice[i].norm;
      for (let c = 0; c < n.length; c++) {
        rawNorm += n[c];
        charToLocalTok.push(i);
      }
    }
    if (!rawNorm) return { aligned: [], nextTokIdx: endTokIdx + 1 };

    const totalRawLen = rawNorm.length;
    const totalAiNormLen = cleanedItems.reduce((acc, it) => acc + normalizeText(it.src || '').length, 0);
    // 僅做微幅比例校准，避免 AI 遺漏片段時等比例拉伸所有後續句子時間軸
    const rawScale = totalAiNormLen > 20 ? Math.max(0.92, Math.min(1.08, totalRawLen / totalAiNormLen)) : 1;

    const aligned = [];
    let cursor = 0;
    let lastStartChar = -1;

    for (let sIdx = 0; sIdx < cleanedItems.length; sIdx++) {
      const item = cleanedItems[sIdx];
      const src = String(item.src || '').trim();
      const dst = String(item.dst || '').trim();
      if (!src) continue;

      const normSrc = normalizeText(src);
      const nextNormSrc = sIdx + 1 < cleanedItems.length ? normalizeText(cleanedItems[sIdx + 1].src || '') : '';

      // 雙向視窗鎖定本句真實起點，修正前句略微過衝或口語贅詞造成的累積偏移
      let startChar = Math.min(cursor, totalRawLen - 1);
      if (normSrc.length >= 6) {
        const startProbe = normSrc.slice(0, Math.min(10, normSrc.length));
        const winStart = Math.max(lastStartChar + 1, cursor - 18);
        const winEnd = Math.min(totalRawLen, cursor + 36);
        if (winEnd > winStart + startProbe.length) {
          const region = rawNorm.slice(winStart, winEnd);
          let pos = 0;
          let bestDist = Infinity;
          let bestSnap = -1;
          while (pos < region.length) {
            const found = region.indexOf(startProbe, pos);
            if (found === -1) break;
            const cand = winStart + found;
            const dist = Math.abs(cand - cursor);
            if (dist < bestDist) {
              bestDist = dist;
              bestSnap = cand;
            }
            pos = found + 1;
          }
          if (bestSnap !== -1) {
            startChar = bestSnap;
          }
        }
      }
      lastStartChar = startChar;

      const scaledLen = Math.max(1, Math.round(normSrc.length * rawScale));
      let endChar = Math.min(totalRawLen, startChar + scaledLen);
      if (normSrc.length > 0 && startChar < totalRawLen) {
        const estEnd = Math.min(totalRawLen, startChar + scaledLen);
        const searchMin = Math.max(startChar + 1, estEnd - 45);
        const searchMax = Math.min(totalRawLen, estEnd + 55);

        let bestEnd = -1;
        const headAnchor = nextNormSrc.length >= 4 ? nextNormSrc.slice(0, Math.min(10, nextNormSrc.length)) : '';

        // 依序嘗試 12、8、6 字元尾錨點 (結合下句開頭錨點優先)
        for (const tLen of [12, 8, 6]) {
          if (normSrc.length < Math.min(4, tLen)) continue;
          const tailAnchor = normSrc.slice(-Math.min(tLen, normSrc.length));
          if (tailAnchor.length < 3) continue;
          const regStart = Math.max(startChar, searchMin - tailAnchor.length);
          const region = rawNorm.slice(regStart, searchMax);

          let idxInRegion = -1;
          if (headAnchor) {
            const cPos = region.indexOf(tailAnchor + headAnchor);
            if (cPos !== -1) idxInRegion = cPos + tailAnchor.length;
          }
          if (idxInRegion === -1) {
            let pos = 0;
            let minDist = Infinity;
            while (pos < region.length) {
              const found = region.indexOf(tailAnchor, pos);
              if (found === -1) break;
              const cand = regStart + found + tailAnchor.length;
              const dist = Math.abs(cand - estEnd);
              if (dist < minDist) {
                minDist = dist;
                idxInRegion = found + tailAnchor.length;
              }
              pos = found + 1;
            }
          }
          if (idxInRegion !== -1) {
            bestEnd = Math.max(startChar + 1, Math.min(totalRawLen, regStart + idxInRegion));
            break;
          }
        }

        if (bestEnd === -1 && headAnchor) {
          const region = rawNorm.slice(searchMin, searchMax);
          const hPos = region.indexOf(headAnchor);
          if (hPos !== -1) {
            bestEnd = Math.max(startChar + 1, searchMin + hPos);
          }
        }

        if (bestEnd !== -1) endChar = bestEnd;
      }

      const localTokStart = charToLocalTok[startChar] ?? 0;
      const endCharClamped = Math.max(startChar, Math.min(totalRawLen - 1, endChar - 1));
      const localTokEnd = Math.max(localTokStart, charToLocalTok[endCharClamped] ?? slice.length - 1);

      const globalTokStart = startTokIdx + localTokStart;
      const globalTokEnd = startTokIdx + localTokEnd;

      aligned.push({
        src,
        dst,
        startMs: tokens[globalTokStart].startMs,
        endMs: tokens[globalTokEnd].endMs,
        tokStart: globalTokStart,
        tokEnd: globalTokEnd,
      });

      cursor = Math.max(startChar + 1, endChar);
      if (cursor >= totalRawLen) break;
    }

    // 修正因單一 token 被跨句切分造成的起訖時間微幅重疊
    for (let i = 1; i < aligned.length; i++) {
      if (aligned[i].startMs <= aligned[i - 1].startMs) {
        aligned[i].startMs = aligned[i - 1].startMs + 150;
      }
      if (aligned[i - 1].endMs > aligned[i].startMs) {
        aligned[i - 1].endMs = Math.max(aligned[i - 1].startMs + 150, aligned[i].startMs);
      }
      if (aligned[i].endMs <= aligned[i].startMs) {
        aligned[i].endMs = aligned[i].startMs + 250;
      }
    }

    // 若本批非影片結尾且有超過 1 句，最後一句若沒有句末標點，退回給下一批接續翻譯，確保跨批不斷句！
    const atVideoEnd = endTokIdx >= tokens.length - 1;
    if (!atVideoEnd && aligned.length > 1) {
      const last = aligned[aligned.length - 1];
      if (!hasTerminalPunctuation(last.src)) {
        aligned.pop();
      }
    }

    const lastCommitted = aligned[aligned.length - 1];
    const nextTokIdx = lastCommitted ? lastCommitted.tokEnd + 1 : endTokIdx + 1;
    return { aligned, nextTokIdx };
  }

  // =========================================================================
  // 6. AI API 呼叫 (OpenAI / Groq / 本地 Ollama 相容)
  // =========================================================================
  const BUILTIN_PROVIDER_ORDER = ['google', 'openai', 'groq', 'ollama', 'custom'];

  function isCustomProviderKey(key) {
    const k = String(key || '');
    return k === 'custom' || /^custom_/.test(k);
  }

  function getProviderEntries(providersObj = config.providers) {
    const map = providersObj && typeof providersObj === 'object' ? providersObj : {};
    const entries = [];
    for (const k of BUILTIN_PROVIDER_ORDER) {
      if (map[k]) entries.push([k, map[k]]);
    }
    for (const k of Object.keys(map)) {
      if (!BUILTIN_PROVIDER_ORDER.includes(k) && map[k] && typeof map[k] === 'object') {
        entries.push([k, map[k]]);
      }
    }
    return entries;
  }

  function createCustomProfileKey(providersObj = config.providers) {
    const map = providersObj && typeof providersObj === 'object' ? providersObj : {};
    let idx = 2;
    while (map[`custom_${idx}`]) idx++;
    return `custom_${idx}`;
  }

  function getActiveProviderConfig() {
    const key = config.provider || 'openai';
    return config.providers[key] || config.providers.openai;
  }

  function getWordProviderKey() {
    const wp = config.wordProvider;
    if (!wp || wp === 'same' || !config.providers?.[wp]) {
      return config.provider || 'openai';
    }
    return wp;
  }

  function getWordProviderConfig() {
    const key = getWordProviderKey();
    return config.providers[key] || config.providers.openai;
  }

  function normalizeChatEndpoint(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return '';
    try {
      const hasScheme = /^https?:\/\//i.test(trimmed);
      const u = new URL(hasScheme ? trimmed : `https://${trimmed}`);
      let path = u.pathname.replace(/\/+$/, '');
      if (/\/chat\/completions$/i.test(path)) {
        // Already complete
      } else if (/\/v\d+(?:beta\d*)?\/openai$/i.test(path)) {
        path = `${path}/chat/completions`;
      } else if (/\/v\d+(?:beta\d*)?$/i.test(path)) {
        path = `${path}/chat/completions`;
      } else if (/\/openai$/i.test(path)) {
        path = `${path}/v1/chat/completions`;
      } else if (/\/chat$/i.test(path)) {
        path = `${path}/completions`;
      } else {
        path = `${path}/v1/chat/completions`;
      }
      u.pathname = path;
      return u.toString();
    } catch {
      const clean = trimmed.replace(/\/+$/, '');
      if (/\/chat\/completions$/i.test(clean)) return clean;
      if (/\/v\d+(?:beta\d*)?\/openai$/i.test(clean)) return `${clean}/chat/completions`;
      if (/\/v\d+(?:beta\d*)?$/i.test(clean)) return `${clean}/chat/completions`;
      if (/\/openai$/i.test(clean)) return `${clean}/v1/chat/completions`;
      if (/\/chat$/i.test(clean)) return `${clean}/completions`;
      return `${clean}/v1/chat/completions`;
    }
  }

  function deriveModelsEndpoint(rawUrl) {
    const normalized = normalizeChatEndpoint(rawUrl);
    if (!normalized) return '';
    try {
      const u = new URL(normalized);
      let path = u.pathname.replace(/\/+$/, '');
      if (/\/chat\/completions$/i.test(path)) {
        path = path.replace(/\/chat\/completions$/i, '/models');
      } else if (/\/models$/i.test(path)) {
        // Already models endpoint
      } else {
        path = `${path}/models`;
      }
      u.pathname = path;
      u.search = '';
      u.hash = '';
      return u.toString();
    } catch {
      return normalized.replace(/\/chat\/completions$/i, '/models');
    }
  }

  function extractJsonFromLlm(rawText) {
    if (!rawText) throw new Error('模型回傳空白內容');
    // 清除推理模型 (DeepSeek R1 / Qwen3) 的 <think> 標籤
    let cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    // 清除 Markdown code fence
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    try {
      return JSON.parse(cleaned);
    } catch {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      }
      const firstBracket = cleaned.indexOf('[');
      const lastBracket = cleaned.lastIndexOf(']');
      if (firstBracket !== -1 && lastBracket > firstBracket) {
        return JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
      }
      throw new Error('無法從 AI 回應解析 JSON');
    }
  }

  function formatFriendlyApiError(status, responseText) {
    const raw = String(responseText || '');
    if (status === 401 || status === 403) {
      return `API 金鑰無效或沒有權限 (HTTP ${status})，請點右上設定檢查金鑰`;
    }
    if (status === 402 || /insufficient_quota|exceeded.*quota|billing/i.test(raw)) {
      return 'API 額度已用盡或需要儲值，請檢查服務帳戶餘額';
    }
    if (status === 404) {
      return '找不到模型或連線網址 (HTTP 404)，請檢查模型名稱';
    }
    if (status === 429) {
      return '請求太頻繁 (HTTP 429)，可將設定的「翻譯速度」調慢後重試';
    }
    return `AI 服務回應錯誤 (HTTP ${status})：${raw.slice(0, 140)}`;
  }

  function gmFetchJson(url, headers, bodyObj, { trackAbort = false, timeoutMs = 18000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let watchdog = null;
      let req = null;
      const effectiveTimeout = Math.max(50, Number(timeoutMs) || 18000);
      const watchdogGrace = Math.min(1500, Math.max(40, Math.round(effectiveTimeout * 0.25)));

      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (watchdog) {
          clearTimeout(watchdog);
          watchdog = null;
        }
        if (trackAbort && req) state.activeReqs.delete(req);
        fn(arg);
      };

      req = GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers,
        data: JSON.stringify(bodyObj),
        timeout: effectiveTimeout,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            try {
              finish(resolve, JSON.parse(res.responseText));
            } catch (e) {
              finish(reject, new Error(`AI 回應格式異常，無法解析：${e.message}`));
            }
          } else {
            const err = new Error(formatFriendlyApiError(res.status, res.responseText));
            err.status = res.status;
            finish(reject, err);
          }
        },
        onerror: () => {
          finish(reject, new Error('連不到 AI 服務（若用本地 Ollama，請確認程式已啟動）'));
        },
        ontimeout: () => {
          const err = new Error(`AI 回應逾時 (${Math.round(effectiveTimeout / 1000)} 秒)，請稍後再試或更換較快模型`);
          err.isTimeout = true;
          finish(reject, err);
        },
        onabort: () => {
          const err = new Error('已切換進度，取消舊翻譯');
          err.isAborted = true;
          finish(reject, err);
        },
      });

      if (!settled) {
        if (trackAbort && req) state.activeReqs.add(req);
        watchdog = setTimeout(() => {
          const err = new Error('AI 連線無回應逾時，已自動中斷卡住的請求');
          err.isTimeout = true;
          finish(reject, err);
          try {
            if (req && typeof req.abort === 'function') req.abort();
          } catch {}
        }, effectiveTimeout + watchdogGrace);
      }
    });
  }

  function gmFetchGetJson(url, { trackAbort = false, timeoutMs = 15000, headers = null, serviceName = 'Google 翻譯' } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let watchdog = null;
      let req = null;
      const effectiveTimeout = Math.max(50, Number(timeoutMs) || 15000);
      const watchdogGrace = Math.min(1500, Math.max(40, Math.round(effectiveTimeout * 0.25)));

      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        if (watchdog) {
          clearTimeout(watchdog);
          watchdog = null;
        }
        if (trackAbort && req) state.activeReqs.delete(req);
        fn(arg);
      };

      const reqOpts = {
        method: 'GET',
        url,
        timeout: effectiveTimeout,
        onload: (res) => {
          if (res.status >= 200 && res.status < 300) {
            try {
              finish(resolve, JSON.parse(res.responseText));
            } catch (e) {
              finish(reject, new Error(`${serviceName}回應無法解析：${e.message}`));
            }
          } else {
            const err = new Error(
              serviceName === 'Google 翻譯'
                ? `Google 翻譯請求失敗 (HTTP ${res.status})`
                : formatFriendlyApiError(res.status, res.responseText)
            );
            err.status = res.status;
            finish(reject, err);
          }
        },
        onerror: () => {
          finish(reject, new Error(`無法連線至${serviceName}服務`));
        },
        ontimeout: () => {
          const err = new Error(`${serviceName}連線逾時 (${Math.round(effectiveTimeout / 1000)} 秒)`);
          err.isTimeout = true;
          finish(reject, err);
        },
        onabort: () => {
          const err = new Error('已切換進度，取消舊翻譯');
          err.isAborted = true;
          finish(reject, err);
        },
      };
      if (headers && typeof headers === 'object' && Object.keys(headers).length > 0) {
        reqOpts.headers = headers;
      }
      req = GM_xmlhttpRequest(reqOpts);

      if (!settled) {
        if (trackAbort && req) state.activeReqs.add(req);
        watchdog = setTimeout(() => {
          const err = new Error(`${serviceName}連線無回應逾時`);
          err.isTimeout = true;
          finish(reject, err);
          try {
            if (req && typeof req.abort === 'function') req.abort();
          } catch {}
        }, effectiveTimeout + watchdogGrace);
      }
    });
  }

  async function fetchProviderModels(rawEndpoint, apiKey = '') {
    const modelsUrl = deriveModelsEndpoint(rawEndpoint);
    if (!modelsUrl) throw new Error('請先填寫 API 連線網址');

    const headers = {};
    const key = String(apiKey || '').trim();
    if (key) {
      headers.Authorization = `Bearer ${key}`;
    }

    const data = await gmFetchGetJson(modelsUrl, {
      timeoutMs: 12000,
      headers: Object.keys(headers).length ? headers : undefined,
      serviceName: '模型清單',
    });

    const list = Array.isArray(data)
      ? data
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];

    const ids = [];
    const seen = new Set();
    for (const item of list) {
      const id = typeof item === 'string'
        ? item.trim()
        : String(item?.id || item?.name || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    ids.sort((a, b) => a.localeCompare(b));
    return { modelsUrl, models: ids };
  }

  function mapTargetLangToGoogleCode(targetLang) {
    const raw = String(targetLang || '').trim();
    if (!raw) return 'zh-TW';
    if (/hong\s*kong|香港|zh[-_]?hk/i.test(raw)) return 'zh-HK';
    if (/繁|正體|traditional|zh[-_]?(tw|hant)/i.test(raw)) return 'zh-TW';
    if (/簡|简体|simplified|zh[-_]?(cn|hans|sg)/i.test(raw)) return 'zh-CN';
    if (/中文|chinese|^zh$/i.test(raw)) return 'zh-TW';
    if (/日|japanese|^ja$/i.test(raw)) return 'ja';
    if (/韓|韩|korean|^ko$/i.test(raw)) return 'ko';
    if (/英|english|^en(?:[-_][a-z]{2})?$/i.test(raw)) return 'en';
    if (/法|french|^fr$/i.test(raw)) return 'fr';
    if (/德|german|^de$/i.test(raw)) return 'de';
    if (/西班|spanish|^es$/i.test(raw)) return 'es';
    if (/葡|portuguese|^pt(?:[-_][a-z]{2})?$/i.test(raw)) return 'pt';
    if (/俄|russian|^ru$/i.test(raw)) return 'ru';
    if (/越|vietnamese|^vi$/i.test(raw)) return 'vi';
    if (/泰|thai|^th$/i.test(raw)) return 'th';
    if (/印|indonesian|^id$/i.test(raw)) return 'id';
    if (/阿拉伯|arabic|^ar$/i.test(raw)) return 'ar';
    if (/義大|意大|italian|^it$/i.test(raw)) return 'it';
    if (/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(raw)) return raw;
    return 'zh-TW';
  }

  function mapTrackLangToGoogleSource(trackLang) {
    const base = String(trackLang || '')
      .split('::')[0]
      .trim()
      .replace(/^a\./i, '');
    if (!base || base.toLowerCase() === 'auto') return 'auto';
    if (/^en([-_]|$)/i.test(base)) return 'en';
    if (/^zh[-_]?(tw|hant)/i.test(base)) return 'zh-TW';
    if (/^zh[-_]?(cn|hans|sg)/i.test(base)) return 'zh-CN';
    if (/^zh[-_]?hk/i.test(base)) return 'zh-HK';
    return base.split(/[-_]/)[0].toLowerCase() || 'auto';
  }

  function parseGoogleTranslateSegments(data) {
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('Google 翻譯回傳格式異常');
    }
    const text = data[0]
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')
      .trim();
    if (!text) {
      throw new Error('Google 翻譯未回傳有效內容');
    }
    return text;
  }

  async function requestGoogleTranslateRaw(queryParams, { trackAbort = true, timeoutMs = 15000, epoch } = {}) {
    if (epoch !== undefined && state.translateEpoch !== epoch) {
      const err = new Error('已取消舊段落翻譯');
      err.isAborted = true;
      throw err;
    }
    const hosts = ['https://translate.googleapis.com/translate_a/single', 'https://translate.google.com/translate_a/single'];
    let lastErr = null;
    for (const host of hosts) {
      if (epoch !== undefined && state.translateEpoch !== epoch) {
        const err = new Error('已取消舊段落翻譯');
        err.isAborted = true;
        throw err;
      }
      const url = `${host}?${queryParams}`;
      try {
        return await gmFetchGetJson(url, { trackAbort, timeoutMs });
      } catch (err) {
        if (err && err.isAborted) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('Google 翻譯請求失敗');
  }

  async function googleTranslateSingle(text, tl, sl = 'auto', { trackAbort = true, timeoutMs = 15000, epoch } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return '';
    const params = `client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(clean)}`;
    const data = await requestGoogleTranslateRaw(params, { trackAbort, timeoutMs, epoch });
    return parseGoogleTranslateSegments(data);
  }

  async function googleTranslateBatchTexts(texts, targetLang, { sourceLang = 'auto', trackAbort = true, epoch } = {}) {
    const list = Array.isArray(texts) ? texts : [];
    if (list.length === 0) return [];
    const tl = mapTargetLangToGoogleCode(targetLang || config.targetLang);
    const sl = mapTrackLangToGoogleSource(sourceLang || (state.activeTrackKey || '').split('::')[0] || 'auto');

    const cleaned = list.map((t) => String(t || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim());
    const results = new Array(cleaned.length).fill('');

    // 依 URI 長度與句數分塊，避免 GET URL 過長並確保換行拆分 100% 對齊
    const chunks = [];
    let curIndices = [];
    let curTexts = [];
    let curEncodedLen = 0;

    for (let i = 0; i < cleaned.length; i++) {
      const t = cleaned[i];
      if (!t) continue;
      const encLen = encodeURIComponent(t).length + 3;
      if (curIndices.length > 0 && (curIndices.length >= 15 || curEncodedLen + encLen > 1400)) {
        chunks.push({ indices: curIndices, items: curTexts });
        curIndices = [];
        curTexts = [];
        curEncodedLen = 0;
      }
      curIndices.push(i);
      curTexts.push(t);
      curEncodedLen += encLen;
    }
    if (curIndices.length > 0) {
      chunks.push({ indices: curIndices, items: curTexts });
    }

    for (const chunk of chunks) {
      if (epoch !== undefined && state.translateEpoch !== epoch) {
        const err = new Error('已取消舊段落翻譯');
        err.isAborted = true;
        throw err;
      }
      if (chunk.items.length === 1) {
        results[chunk.indices[0]] = await googleTranslateSingle(chunk.items[0], tl, sl, { trackAbort, epoch });
        continue;
      }

      const joined = chunk.items.join('\n');
      const translatedBlock = await googleTranslateSingle(joined, tl, sl, { trackAbort, epoch });
      const lines = translatedBlock.split(/\r?\n/).map((l) => l.trim());
      if (lines.length === chunk.items.length && lines.every((l) => l.length > 0)) {
        for (let k = 0; k < chunk.indices.length; k++) {
          results[chunk.indices[k]] = lines[k];
        }
      } else {
        // 若行數不完全一致，立刻退回逐句翻譯，避免上下句錯位
        for (let k = 0; k < chunk.indices.length; k++) {
          results[chunk.indices[k]] = await googleTranslateSingle(chunk.items[k], tl, sl, { trackAbort, epoch });
        }
      }
    }

    return results;
  }

  async function translatePunctuatedWithGoogle(items, { epoch, onPartial = null } = {}) {
    if (!items || items.length === 0) return new Map();
    const texts = items.map((it) => it.src || '');
    const translated = await googleTranslateBatchTexts(texts, config.targetLang, {
      sourceLang: state.activeTrackKey || 'auto',
      trackAbort: true,
      epoch,
    });
    if (epoch !== undefined && state.translateEpoch !== epoch) {
      const err = new Error('已取消舊段落翻譯');
      err.isAborted = true;
      throw err;
    }
    const map = new Map();
    for (let i = 0; i < items.length; i++) {
      const dst = String(translated[i] || '').trim();
      if (dst) map.set(items[i].id, dst);
    }
    state.lastTranslationProgressAt = Date.now();
    if (map.size > 0 && typeof onPartial === 'function') {
      onPartial(map);
    }
    return map;
  }

  async function lookupWordWithGoogle(word, sentenceSrc, sentenceDst) {
    const cleanWord = String(word || '').trim();
    const tl = mapTargetLangToGoogleCode(config.targetLang);
    const sl = mapTrackLangToGoogleSource(state.activeTrackKey || 'auto');
    const params = `client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&dt=bd&dt=rm&q=${encodeURIComponent(cleanWord)}`;
    const data = await requestGoogleTranslateRaw(params, { trackAbort: false, timeoutMs: 12000 });
    const primaryMeaning = parseGoogleTranslateSegments(data);

    let phonetic = '';
    if (Array.isArray(data?.[0])) {
      for (const seg of data[0]) {
        if (Array.isArray(seg) && typeof seg[3] === 'string' && seg[3].trim()) {
          phonetic = seg[3].trim();
          break;
        }
      }
    }

    let pos = 'Google翻譯';
    const altTerms = [];
    if (Array.isArray(data?.[1])) {
      const firstEntry = data[1][0];
      if (Array.isArray(firstEntry)) {
        if (typeof firstEntry[0] === 'string' && firstEntry[0].trim()) {
          pos = firstEntry[0].trim();
        }
        if (Array.isArray(firstEntry[1])) {
          for (const term of firstEntry[1]) {
            if (typeof term === 'string' && term.trim() && term.trim() !== primaryMeaning) {
              altTerms.push(term.trim());
            }
          }
        }
      }
    }

    let note = '';
    if (altTerms.length > 0) {
      note = `其他常見義：${altTerms.slice(0, 3).join('、')}`;
    } else if (sentenceDst) {
      note = `參考譯句：${String(sentenceDst).slice(0, 22)}`;
    }

    return {
      word: cleanWord,
      phonetic,
      pos,
      meaning: primaryMeaning,
      note,
    };
  }

  async function callChatCompletion(
    messages,
    { preferJson = true, temperature = 0.2, trackAbort = false, providerOverride = null, providerNameOverride = null } = {}
  ) {
    const providerName = providerNameOverride || config.provider || 'openai';
    const p = providerOverride || getActiveProviderConfig();
    const endpoint = normalizeChatEndpoint(p.endpoint);
    if (!endpoint) throw new Error('請先填寫 AI 連線網址');
    if (!p.model) throw new Error('請先填寫要使用的模型名稱');
    if (providerName !== 'ollama' && !p.apiKey) {
      throw new Error(`還沒設定 ${p.label || providerName} 金鑰（點此設定後就能開始翻譯）`);
    }

    const headers = {
      'Content-Type': 'application/json',
    };
    if (p.apiKey) {
      headers.Authorization = `Bearer ${p.apiKey}`;
    }

    const payload = {
      model: p.model,
      messages,
      temperature,
    };
    if (preferJson) {
      payload.response_format = { type: 'json_object' };
    }

    let data;
    try {
      data = await gmFetchJson(endpoint, headers, payload, { trackAbort });
    } catch (err) {
      if (err.isAborted) throw err;
      // 部分本地 Ollama 模型不支援 response_format: json_object，自動降級重試
      if (preferJson && /400|response_format|unsupported/i.test(err.message)) {
        delete payload.response_format;
        data = await gmFetchJson(endpoint, headers, payload, { trackAbort });
      } else {
        throw err;
      }
    }

    const content = data?.choices?.[0]?.message?.content ?? data?.message?.content;
    if (!content) throw new Error('AI 未回傳有效訊息內容');
    return content;
  }

  function sleepWithEpoch(ms, expectedEpoch) {
    return new Promise((resolve, reject) => {
      if (expectedEpoch !== undefined && state.translateEpoch !== expectedEpoch) {
        const err = new Error('已取消舊段落翻譯');
        err.isAborted = true;
        reject(err);
        return;
      }
      const deadline = Date.now() + ms;
      const timer = setInterval(() => {
        if (expectedEpoch !== undefined && state.translateEpoch !== expectedEpoch) {
          clearInterval(timer);
          const err = new Error('已取消舊段落翻譯');
          err.isAborted = true;
          reject(err);
          return;
        }
        if (Date.now() >= deadline) {
          clearInterval(timer);
          resolve();
        }
      }, 120);
    });
  }

  function isRetryableLlmError(err) {
    if (!err || err.isAborted) return false;
    const st = Number(err.status || 0);
    if (st === 429 || st === 502 || st === 503 || st === 504) return true;
    if (err.isTimeout) return true;
    const msg = String(err.message || '');
    return /\b(429|502|503|504)\b|rate[\s_-]*limit|too many requests|overloaded|逾時/i.test(msg);
  }

  async function callChatCompletionWithRetry(messages, opts = {}) {
    const delays = [1800, 3800];
    const expectedEpoch = opts.epoch;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        return await callChatCompletion(messages, opts);
      } catch (err) {
        if (err && err.isAborted) throw err;
        if (err && err.isTimeout) {
          if (config.googleFallbackOnError !== false || attempt >= 1) {
            throw err;
          }
        }
        if (attempt < delays.length && isRetryableLlmError(err)) {
          const waitMs = delays[attempt];
          state.statusText = `AI 忙碌中，${(waitMs / 1000).toFixed(1)} 秒後自動重試 (${attempt + 1}/${delays.length})...`;
          if (typeof updateUiMeta === 'function') updateUiMeta();
          await sleepWithEpoch(waitMs, expectedEpoch);
          continue;
        }
        throw err;
      }
    }
  }

  function calcSrcMatchScore(a, b) {
    const na = normalizeText(a);
    const nb = normalizeText(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const minLen = Math.min(na.length, nb.length);
    const maxLen = Math.max(na.length, nb.length);
    if (minLen >= 6 && (na.includes(nb) || nb.includes(na))) {
      return minLen / maxLen;
    }
    if (minLen < 2) return 0;
    const bigramsA = new Map();
    for (let i = 0; i < na.length - 1; i++) {
      const g = na.slice(i, i + 2);
      bigramsA.set(g, (bigramsA.get(g) || 0) + 1);
    }
    let overlap = 0;
    for (let i = 0; i < nb.length - 1; i++) {
      const g = nb.slice(i, i + 2);
      const cnt = bigramsA.get(g) || 0;
      if (cnt > 0) {
        overlap++;
        bigramsA.set(g, cnt - 1);
      }
    }
    return (2 * overlap) / (na.length - 1 + (nb.length - 1));
  }

  function calcAnchorMatchScore(anchor, targetSrc) {
    const na = normalizeText(anchor);
    const nb = normalizeText(targetSrc);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.length >= 6 && nb.startsWith(na)) {
      return Math.max(0.88, na.length / nb.length);
    }
    const prefixEnd = Math.min(nb.length, Math.max(na.length + 4, Math.round(na.length * 1.25)));
    const headSlice = nb.slice(0, prefixEnd);
    return Math.max(calcSrcMatchScore(anchor, targetSrc), calcSrcMatchScore(na, headSlice));
  }

  function extractBatchRows(parsed, items) {
    if (Array.isArray(parsed)) return parsed;
    if (!parsed || typeof parsed !== 'object') return [];
    const candidateArr =
      parsed.items ||
      parsed.translations ||
      parsed.subtitles ||
      parsed.sentences ||
      parsed.results ||
      parsed.data ||
      parsed.output;
    if (Array.isArray(candidateArr)) return candidateArr;
    if (
      items &&
      items.length === 1 &&
      (parsed.dst !== undefined || parsed.translation !== undefined || parsed.translated !== undefined || parsed.text !== undefined)
    ) {
      return [parsed];
    }
    const mapped = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (/^\d+$/.test(k) && typeof v === 'string' && v.trim()) {
        mapped.push({ id: Number(k), dst: v.trim() });
      }
    }
    return mapped;
  }

  function getRowDstText(row) {
    if (!row || typeof row !== 'object') return '';
    const candidate =
      row.dst ??
      row.translation ??
      row.translated ??
      row.zh ??
      row.target ??
      (typeof row.text === 'string' && row.text !== row.src ? row.text : '');
    return typeof candidate === 'string' ? candidate.trim() : candidate ? String(candidate).trim() : '';
  }

  function getRowAnchorText(row) {
    if (!row || typeof row !== 'object') return '';
    const candidate = row.head ?? row.src ?? row.source ?? row.orig ?? '';
    return typeof candidate === 'string' ? candidate.trim() : '';
  }

  function validateAndMapBatchResponse(arr, items, prevContextSentences) {
    const map = new Map();
    if (!Array.isArray(arr) || arr.length === 0 || !Array.isArray(items) || items.length === 0) {
      return map;
    }

    const ctxList = Array.isArray(prevContextSentences) ? prevContextSentences : [];
    const hasAnyAnchor = arr.some((r) => getRowAnchorText(r).length > 0);
    if (!hasAnyAnchor) {
      const temp = new Map();
      const seen = new Set();
      for (const row of arr) {
        const dst = getRowDstText(row);
        if (!row || row.id === undefined || row.id === null || !dst) {
          if (items.length === 1 && arr.length === 1 && dst) {
            temp.set(items[0].id, dst);
            return temp;
          }
          return new Map();
        }
        const localIdx = Number(row.id);
        if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= items.length || seen.has(localIdx)) {
          return new Map();
        }
        seen.add(localIdx);
        temp.set(items[localIdx].id, dst);
      }
      if (seen.size !== items.length) return new Map();
      return temp;
    }

    // 單句模式特判：只要非前文複述且只對應單一有效譯文，就直接採信，避免措辭微調誤殺
    if (items.length === 1) {
      const validNonCtx = [];
      for (const row of arr) {
        const dst = getRowDstText(row);
        if (!dst) continue;
        const anchor = getRowAnchorText(row);
        if (anchor) {
          const itemScore = calcAnchorMatchScore(anchor, items[0].src);
          let ctxMax = 0;
          for (const cs of ctxList) ctxMax = Math.max(ctxMax, calcAnchorMatchScore(anchor, cs));
          if (ctxMax >= 0.72 && ctxMax > itemScore + 0.15) continue;
        }
        validNonCtx.push(dst);
      }
      if (validNonCtx.length === 1) {
        map.set(items[0].id, validNonCtx[0]);
        return map;
      }
    }

    const usedLocalIndices = new Set();

    for (const row of arr) {
      const dst = getRowDstText(row);
      if (!dst) continue;
      const rowAnchor = getRowAnchorText(row);

      if (!rowAnchor) {
        const localIdx = Number(row.id);
        if (
          arr.length === items.length &&
          Number.isInteger(localIdx) &&
          localIdx >= 0 &&
          localIdx < items.length &&
          !usedLocalIndices.has(localIdx)
        ) {
          usedLocalIndices.add(localIdx);
          map.set(items[localIdx].id, dst);
        }
        continue;
      }

      const scores = items.map((it) => calcAnchorMatchScore(rowAnchor, it.src));
      const maxItemScore = scores.length > 0 ? Math.max(...scores) : 0;

      // 1. 排除模型誤把 context_before 前文翻進輸出項目
      let ctxMax = 0;
      for (const cs of ctxList) {
        ctxMax = Math.max(ctxMax, calcAnchorMatchScore(rowAnchor, cs));
      }
      if (ctxMax >= 0.72 && ctxMax > maxItemScore + 0.12) {
        continue;
      }

      // 2. 若模型帶出的完整錨點長度超過單句且高度吻合「相鄰兩句合併」，拒絕誤寫入單句
      const rowNormLen = normalizeText(rowAnchor).length;
      let isMergedPair = false;
      for (let k = 0; k < items.length - 1; k++) {
        const singleNormLen = normalizeText(items[k].src).length;
        if (rowNormLen > singleNormLen * 1.15) {
          const comboScore = calcSrcMatchScore(rowAnchor, `${items[k].src} ${items[k + 1].src}`);
          const maxSingle = Math.max(scores[k], scores[k + 1]);
          if (comboScore >= 0.72 && comboScore > maxSingle + 0.14) {
            isMergedPair = true;
            break;
          }
        }
      }
      if (isMergedPair) {
        continue;
      }

      // 3. 驗證宣稱的 id 與對應開頭/原文；若編號位移，以高信心文字匹配自動重新對回正確句子
      const claimedIdx = row.id !== undefined && row.id !== null ? Number(row.id) : -1;
      if (Number.isInteger(claimedIdx) && claimedIdx >= 0 && claimedIdx < items.length && !usedLocalIndices.has(claimedIdx)) {
        const claimedScore = scores[claimedIdx];
        const minAccept = rowNormLen <= 8 ? 0.50 : 0.55;
        let betterUnused = 0;
        for (let j = 0; j < items.length; j++) {
          if (j !== claimedIdx && !usedLocalIndices.has(j)) {
            betterUnused = Math.max(betterUnused, scores[j]);
          }
        }
        if (claimedScore >= minAccept && betterUnused < claimedScore + 0.25) {
          usedLocalIndices.add(claimedIdx);
          map.set(items[claimedIdx].id, dst);
          continue;
        }
      }

      let bestJ = -1;
      let bestScore = 0;
      let secondBest = 0;
      for (let j = 0; j < items.length; j++) {
        if (usedLocalIndices.has(j)) continue;
        const sc = scores[j];
        if (sc > bestScore) {
          secondBest = bestScore;
          bestScore = sc;
          bestJ = j;
        } else if (sc > secondBest) {
          secondBest = sc;
        }
      }
      if (bestJ !== -1 && bestScore >= 0.72 && bestScore - secondBest >= 0.12) {
        usedLocalIndices.add(bestJ);
        map.set(items[bestJ].id, dst);
      }
    }

    return map;
  }

  async function requestPunctuatedBatchOnce(items, prevContextSentences, { epoch } = {}) {
    const extraRule = config.customPrompt ? `\n補充要求：${config.customPrompt}` : '';
    const sysPrompt =
      `你是一位專業的影片字幕翻譯專家。請將 subtitles 中的字幕逐條翻譯成「${config.targetLang}」。\n` +
      `要求：\n` +
      `1. 翻譯須自然、口語化且忠於前後文語意。\n` +
      `2. context_before 僅供前文理解，絕對不要放進輸出的 items。\n` +
      `3. 嚴格保持每筆 id（0 到 ${items.length - 1}）與對應原文一對一對應，不要合併相鄰短句，也不要遺漏任何 id；輸出的 items 長度必須等於 ${items.length}。\n` +
      `4. 每筆帶出原文開頭 2~3 個字 (head) 作為輕量核對錨點即可，只輸出純 JSON 物件：\n` +
      `{"items":[{"id":0,"head":"原文開頭字詞","dst":"譯文"}]}` +
      extraRule;

    // 提示詞統一使用 0..N-1 區域索引與短前綴錨點，兼顧極低延遲與防錯位
    const userPayload = {
      subtitles: items.map((x, localIdx) => ({ id: localIdx, src: x.src })),
    };
    if (Array.isArray(prevContextSentences) && prevContextSentences.length > 0) {
      userPayload.context_before = prevContextSentences;
    }

    const raw = await callChatCompletionWithRetry(
      [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
      { trackAbort: true, epoch }
    );

    const parsed = extractJsonFromLlm(raw);
    const arr = extractBatchRows(parsed, items);
    return validateAndMapBatchResponse(arr, items, prevContextSentences);
  }

  async function translatePunctuatedBatch(items, prevContextSentences, { epoch, _depth = 0, onPartial = null } = {}) {
    if (!items || items.length === 0) return new Map();
    if ((config.provider || 'openai') === 'google') {
      return await translatePunctuatedWithGoogle(items, { epoch, onPartial });
    }

    let map = new Map();
    let aiError = null;
    try {
      map = await requestPunctuatedBatchOnce(items, prevContextSentences, { epoch });
      if (map.size > 0 && typeof onPartial === 'function') {
        onPartial(map);
      }
      if (map.size === items.length) return map;

      // 若部分句子因合併、跳號或前文污染未通過驗證，改以連續二分拆小批次補譯並即時寫出已譯句子
      let i = 0;
      while (i < items.length) {
        if (map.has(items[i].id)) {
          i++;
          continue;
        }
        let j = i;
        while (j < items.length && !map.has(items[j].id)) j++;
        const sub = items.slice(i, j);
        const subCtx = i === 0 ? prevContextSentences : items.slice(Math.max(0, i - 2), i).map((x) => x.src);

        if (sub.length > 1 && _depth < 3) {
          const mid = Math.ceil(sub.length / 2);
          const leftMap = await translatePunctuatedBatch(sub.slice(0, mid), subCtx, {
            epoch,
            _depth: _depth + 1,
            onPartial,
          });
          for (const [k, v] of leftMap.entries()) map.set(k, v);
          const rightCtx = sub.slice(Math.max(0, mid - 2), mid).map((x) => x.src);
          const rightMap = await translatePunctuatedBatch(sub.slice(mid), rightCtx, {
            epoch,
            _depth: _depth + 1,
            onPartial,
          });
          for (const [k, v] of rightMap.entries()) map.set(k, v);
        } else if (_depth < 4) {
          const retryCtx = subCtx && subCtx.length > 0 ? [] : subCtx;
          const singleMap = await requestPunctuatedBatchOnce(sub, retryCtx, { epoch });
          if (singleMap.size > 0 && typeof onPartial === 'function') {
            onPartial(singleMap);
          }
          for (const [k, v] of singleMap.entries()) map.set(k, v);
        }
        i = j;
      }
    } catch (err) {
      if (err && err.isAborted) throw err;
      aiError = err;
    }

    if (_depth > 0 && aiError) throw aiError;

    let fallbackFilled = false;
    if ((aiError || map.size < items.length) && _depth === 0 && config.googleFallbackOnError !== false) {
      const missingItems = items.filter((it) => !map.has(it.id));
      if (missingItems.length > 0) {
        if (aiError) {
          console.warn('[SmartSub] AI 翻譯失敗或卡住，自動切換 Google 翻譯接手:', aiError.message);
        } else {
          console.warn('[SmartSub] AI 翻譯遺漏部分句子，改由 Google 翻譯補齊:', missingItems.length);
        }
        state.statusText = aiError ? 'AI 異常/卡住，自動切換 Google 翻譯...' : 'Google 翻譯補齊剩餘字幕...';
        if (typeof updateUiMeta === 'function') updateUiMeta();
        try {
          const gMap = await translatePunctuatedWithGoogle(missingItems, { epoch, onPartial });
          for (const [k, v] of gMap.entries()) {
            map.set(k, v);
            fallbackFilled = true;
          }
        } catch (gErr) {
          if (gErr && gErr.isAborted) throw gErr;
          if (!aiError) aiError = gErr;
        }
      }
    }

    if (aiError && !fallbackFilled) throw aiError;
    return map;
  }

  async function punctuateAndTranslateAsrChunk(rawText, prevSentence, { epoch } = {}) {
    const extraRule = config.customPrompt ? `\n補充要求：${config.customPrompt}` : '';
    const sysPrompt =
      `你是一位專業的字幕校對與翻譯專家。下方是一段沒有標點符號的自動語音辨識(ASR)逐字稿片段。\n` +
      `請完成兩件事：\n` +
      `1. 還原適當的大小寫與標點符號，並依語意將逐字稿切分成自然完整的句子（src）。切勿遺漏、摘要或改寫原詞，也不要把前文重複寫進輸出；單句請保持精簡易讀，每句不超過 22 個英文單字或 40 個日韓中文字，若句子過長請在自然子句處分句。\n` +
      `2. 將每個句子翻譯成自然流暢的「${config.targetLang}」（dst）。\n` +
      `只輸出純 JSON 物件，格式：\n` +
      `{"sentences":[{"src":"完整原文句。","dst":"對應譯文。"}]}` +
      extraRule;

    const userText =
      (prevSentence ? `[前文參考（僅供語意銜接，絕對不要輸出到 sentences 中）]\n${prevSentence}\n\n` : '') +
      `[本次待處理逐字稿]\n${rawText}`;

    const raw = await callChatCompletionWithRetry(
      [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userText },
      ],
      { trackAbort: true, epoch }
    );

    const parsed = extractJsonFromLlm(raw);
    const arr = Array.isArray(parsed) ? parsed : parsed.sentences || parsed.items || [];
    return arr.filter((x) => x && x.src);
  }

  async function lookupWordInContext(word, sentenceSrc, sentenceDst) {
    const wordProvKey = getWordProviderKey();
    const engineTag = wordProvKey === 'google' ? 'google' : `ai:${wordProvKey}`;
    const cacheKey = `${engineTag}::${config.targetLang || ''}::${word.toLowerCase()}::${sentenceSrc.slice(0, 80)}`;
    if (state.lookupCache.has(cacheKey)) {
      return state.lookupCache.get(cacheKey);
    }

    if (wordProvKey === 'google') {
      const parsed = await lookupWordWithGoogle(word, sentenceSrc, sentenceDst);
      state.lookupCache.set(cacheKey, parsed);
      return parsed;
    }

    const wordProvCfg = getWordProviderConfig();
    const sysPrompt =
      `你是一位精準的語言家教。使用者正在看影片學外語，點擊了句子中的某個生字。\n` +
      `請以「${config.targetLang}」簡潔回答該字在「當前句子語境」中的意思。\n` +
      `只輸出純 JSON：{"word":"單字原型","phonetic":"音標(可空)","pos":"詞性","meaning":"在這句中的精準意思(15字內)","note":"補充常用義或用法(25字內)"}`;

    const userMsg = `單字：${word}\n所在原句：${sentenceSrc}` + (sentenceDst ? `\n參考譯文：${sentenceDst}` : '');
    try {
      const raw = await callChatCompletion(
        [
          { role: 'system', content: sysPrompt },
          { role: 'user', content: userMsg },
        ],
        {
          providerOverride: wordProvCfg,
          providerNameOverride: wordProvKey,
        }
      );
      const parsed = extractJsonFromLlm(raw);
      state.lookupCache.set(cacheKey, parsed);
      return parsed;
    } catch (err) {
      if (err && err.isAborted) throw err;
      if (config.googleFallbackOnError !== false) {
        console.warn('[SmartSub] AI 查字失敗，自動改用 Google 查字:', err.message);
        const parsed = await lookupWordWithGoogle(word, sentenceSrc, sentenceDst);
        state.lookupCache.set(cacheKey, parsed);
        return parsed;
      }
      throw err;
    }
  }

  // =========================================================================
  // 7. 字幕載入與漸進式排程引擎
  // =========================================================================
  function getCacheKey(videoId, trackKey) {
    const engineKey = (config.provider || 'openai') === 'google' ? 'google' : 'ai';
    const promptHash = hashString((config.customPrompt || '').trim());
    return `${videoId}::${trackKey}::${config.targetLang}::${engineKey}::${promptHash}`;
  }

  async function persistCurrentSentences() {
    if (!state.videoId || !state.activeTrackKey) return;
    await idbPut({
      key: getCacheKey(state.videoId, state.activeTrackKey),
      cacheSchema: 3,
      videoId: state.videoId,
      trackKey: state.activeTrackKey,
      targetLang: config.targetLang,
      mode: state.mode,
      sentences: state.sentences,
      asrCovered: state.asrCovered,
      updatedAt: Date.now(),
    });
  }

  function hasValidAiKey() {
    const providerName = config.provider || 'openai';
    if (providerName === 'ollama' || providerName === 'google') return true;
    const p = getActiveProviderConfig();
    return Boolean(p && p.apiKey && p.apiKey.trim());
  }

  function buildAsrFallbackSentences(tokens) {
    if (!tokens || tokens.length === 0) return [];
    const out = [];
    let i = 0;
    let id = 0;
    while (i < tokens.length) {
      const startTok = tokens[i];
      let endIdx = i;
      let charCount = startTok.text.length;
      const sampleCjk = isCjkDominant(tokens.slice(i, Math.min(tokens.length, i + 12)).map((t) => t.text).join(''));
      const maxChars = sampleCjk ? 32 : 85;
      const maxTokens = sampleCjk ? 24 : 14;

      while (endIdx + 1 < tokens.length) {
        const curTok = tokens[endIdx];
        const nextTok = tokens[endIdx + 1];
        const gap = nextTok.startMs - curTok.endMs;
        const dur = nextTok.endMs - startTok.startMs;
        if (gap > 650 || dur > 5200 || endIdx - i + 1 >= maxTokens || charCount + 1 + nextTok.text.length > maxChars) {
          break;
        }
        endIdx++;
        charCount += (sampleCjk ? 0 : 1) + nextTok.text.length;
      }

      const slice = tokens.slice(i, endIdx + 1);
      const joinChar = sampleCjk ? '' : ' ';
      const text = slice.map((t) => t.text).join(joinChar).trim();
      if (text) {
        out.push({
          id: id++,
          startMs: startTok.startMs,
          endMs: Math.max(startTok.startMs + 350, tokens[endIdx].endMs),
          src: text,
          dst: '',
          tokStart: i,
          tokEnd: endIdx,
          isPlaceholder: true,
        });
      }
      i = endIdx + 1;
    }
    return out;
  }

  let payloadLoadSeq = 0;
  async function processRawSubtitlePayload(videoId, trackKey, bodyText) {
    if (!videoId) return false;
    const myLoadSeq = ++payloadLoadSeq;
    const currentVid = getVideoIdFromUrl();
    if (currentVid && currentVid !== videoId) return false;

    const [trackLang, , trackTlang] = String(trackKey || '').split('::');
    if (config.englishOnly !== false && !state.userManualTrack && (!isEnglishLangCode(trackLang) || trackTlang)) {
      state.nonEnglishSkipped = true;
      state.statusText = '此影片沒有英文字幕，已自動休眠不顯示';
      updateNativeCaptionHiding();
      updateUiMeta();
      return false;
    }
    state.nonEnglishSkipped = false;

    const hash = `${trackKey}::${bodyText.length}::${bodyText.slice(0, 64)}`;
    if (state.videoId === videoId && state.rawPayloadHash === hash) return true;

    let rawEvents = null;
    const trimmed = bodyText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        rawEvents = parseJson3Raw(JSON.parse(trimmed));
      } catch {}
    } else if (trimmed.startsWith('<')) {
      try {
        rawEvents = parseXmlRaw(trimmed);
      } catch {}
    } else if (trimmed.startsWith('WEBVTT') || trimmed.includes('-->')) {
      try {
        rawEvents = parseVttRaw(trimmed);
      } catch {}
    }

    if (!rawEvents || rawEvents.length === 0) return false;

    // 先讀取本地快取（等待 I/O 後須再次確認尚未被更新的請求或換片取代）
    const isPunctuated = detectPunctuatedTrack(rawEvents);
    const detectedMode = isPunctuated ? 'punctuated' : 'asr';
    const cached = await idbGet(getCacheKey(videoId, trackKey));
    if (myLoadSeq !== payloadLoadSeq) return false;
    const vidAfterIdb = getVideoIdFromUrl();
    if (vidAfterIdb && vidAfterIdb !== videoId) return false;

    const prevVideoId = state.videoId;
    const prevTrackKey = state.activeTrackKey;
    const prevHash = state.rawPayloadHash;
    const isSwitchingFromOtherVideo = Boolean(prevVideoId && prevVideoId !== videoId);
    const payloadChanged = prevVideoId !== videoId || prevTrackKey !== trackKey || prevHash !== hash;

    if (payloadChanged || state.translationQueueRunning || state.translating) {
      abortActiveTranslation();
    }

    if (isSwitchingFromOtherVideo) {
      state.autoCCAttemptVid = '';
      state.autoCCAttemptCount = 0;
      state.initInFlightVid = '';
      state.autoCCCooldownUntil = 0;
      state.userManualTrack = false;
      state.nonEnglishSkipped = false;
      state.captionTracks = [];
      for (const k of Array.from(state.interceptedUrls.keys())) {
        if (!k.startsWith(`${videoId}::`)) state.interceptedUrls.delete(k);
      }
      for (const pVid of Array.from(state.playerResponses.keys())) {
        if (pVid !== videoId) state.playerResponses.delete(pVid);
      }
      lastSeekCheckedMs = -1;
      clearDisplayedSubtitles();
      closeWordPopup(false);
    }
    lastAutoResumeAt = 0;

    state.videoId = videoId;
    state.activeTrackKey = trackKey;
    state.rawPayloadHash = hash;
    state.activeSentenceId = null;
    state.mode = detectedMode;

    const cleanupAutoTriggeredNativeCc = () => {
      if (state.autoCCAttemptVid === videoId && state.autoCCAttemptCount > 0) {
        turnOffNativeYouTubeCaptions();
        const checkAndTurnOff = () => {
          if (getVideoIdFromUrl() !== videoId || !config.enabled) return;
          if (state.sentences.length > 0 || state.tokens.length > 0) {
            turnOffNativeYouTubeCaptions();
          }
        };
        setTimeout(checkAndTurnOff, 150);
        setTimeout(checkAndTurnOff, 500);
      }
    };

    if (cached && cached.cacheSchema === 3 && Array.isArray(cached.sentences) && cached.sentences.length > 0 && cached.mode === state.mode) {
      if (state.mode === 'punctuated') {
        state.sentences = cached.sentences;
        state.tokens = [];
        state.statusText = `已載入快取字幕（共 ${state.sentences.length} 句）`;
        cleanupAutoTriggeredNativeCc();
        updateNativeCaptionHiding();
        updateUiMeta();
        bindVideoSeekListener();
        syncPlaybackRenderTimer();
        renderCurrentSubtitle(true);
        scheduleLookaheadTranslation();
        return true;
      } else {
        state.tokens = buildAsrTokens(rawEvents);
        state.sentences = cached.sentences;
        state.asrCovered = Array.isArray(cached.asrCovered) && cached.asrCovered.length === state.tokens.length
          ? cached.asrCovered
          : new Array(state.tokens.length).fill(false);
        state.statusText = `已載入快取字幕（共 ${state.sentences.length} 句）`;
        cleanupAutoTriggeredNativeCc();
        updateNativeCaptionHiding();
        updateUiMeta();
        bindVideoSeekListener();
        syncPlaybackRenderTimer();
        renderCurrentSubtitle(true);
        scheduleLookaheadTranslation();
        return true;
      }
    }

    if (isPunctuated) {
      state.tokens = [];
      state.asrCovered = [];
      state.sentences = buildPunctuatedSentences(rawEvents);
      state.statusText = hasValidAiKey()
        ? `已載入字幕（共 ${state.sentences.length} 句），準備翻譯...`
        : `還沒設定 AI 金鑰｜點這裡設定即可翻譯（目前先顯示原文）`;
    } else {
      state.tokens = buildAsrTokens(rawEvents);
      state.asrCovered = new Array(state.tokens.length).fill(false);
      // 立即建立臨時分組字幕，即使還沒設金鑰或 AI 尚未翻到，畫面上也立刻有原文字幕可看
      state.sentences = buildAsrFallbackSentences(state.tokens);
      state.statusText = hasValidAiKey()
        ? '已載入字幕，AI 整理斷句與翻譯中...'
        : '還沒設定 AI 金鑰｜點這裡設定即可翻譯（目前先顯示原文）';
    }

    if (state.captionTracks.length === 0) {
      setTimeout(() => {
        if (getVideoIdFromUrl() !== videoId) return;
        const pr = getPlayerResponse();
        if (pr?.videoDetails?.videoId !== videoId) return;
        const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
        if (tracks.length > 0) state.captionTracks = tracks;
      }, 600);
    }

    cleanupAutoTriggeredNativeCc();
    updateNativeCaptionHiding();
    updateUiMeta();
    bindVideoSeekListener();
    syncPlaybackRenderTimer();
    renderCurrentSubtitle(true);
    scheduleLookaheadTranslation();
    return true;
  }

  function findTokenIndexForMs(ms) {
    const arr = state.tokens;
    if (!arr.length) return 0;
    let lo = 0;
    let hi = arr.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].endMs < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function pickAsrChunkEnd(startIdx, urgent = false) {
    const tokens = state.tokens;
    const n = tokens.length;
    const minWords = urgent ? 24 : 40;
    const maxWords = urgent ? 48 : 80;
    if (startIdx + maxWords >= n) return n - 1;

    const minEnd = Math.min(n - 1, startIdx + minWords);
    const maxEnd = Math.min(n - 1, startIdx + maxWords);
    let bestIdx = minEnd;
    let maxGap = -1;

    for (let i = minEnd; i < maxEnd; i++) {
      // 如果碰到已經翻譯過的 token，停在前面
      if (state.asrCovered[i + 1]) {
        return i;
      }
      const gap = tokens[i + 1].startMs - tokens[i].endMs;
      if (gap > maxGap) {
        maxGap = gap;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function insertAlignedAsrSentences(alignedItems) {
    if (!alignedItems.length) return;
    // 移除與新區間重疊的佔位句與完全被涵蓋的同區段舊句，保留邊界外既有譯句並修剪時間重疊
    const minStart = alignedItems[0].tokStart;
    const maxEnd = alignedItems[alignedItems.length - 1].tokEnd;
    state.sentences = state.sentences.filter((s) => {
      if (s.tokEnd < minStart || s.tokStart > maxEnd) return true;
      if (s.isPlaceholder) return false;
      return !(s.tokStart >= minStart && s.tokEnd <= maxEnd);
    });

    const firstNewStart = alignedItems[0].startMs;
    for (const s of state.sentences) {
      if (s.tokEnd < minStart && s.endMs > firstNewStart) {
        s.endMs = Math.max(s.startMs + 150, firstNewStart);
      }
    }

    for (const item of alignedItems) {
      for (let t = item.tokStart; t <= item.tokEnd; t++) {
        if (t >= 0 && t < state.asrCovered.length) state.asrCovered[t] = true;
      }
      state.sentences.push({
        id: 0,
        startMs: item.startMs,
        endMs: item.endMs,
        src: item.src,
        dst: item.dst,
        tokStart: item.tokStart,
        tokEnd: item.tokEnd,
      });
    }
    state.sentences.sort((a, b) => a.startMs - b.startMs);
    state.sentences.forEach((s, idx) => (s.id = idx));
  }

  let lookaheadTimer = null;
  let pendingTranslateAll = false;
  function scheduleLookaheadTranslation(translateAll = false) {
    pendingTranslateAll = pendingTranslateAll || Boolean(translateAll);
    if (lookaheadTimer) clearTimeout(lookaheadTimer);
    lookaheadTimer = setTimeout(() => {
      const runAll = pendingTranslateAll;
      pendingTranslateAll = false;
      lookaheadTimer = null;
      runTranslationLoop(runAll);
    }, 80);
  }

  function getEffectiveVideoMs() {
    const player = getPlayerElement();
    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
      return 0;
    }
    const v = getVideoElement();
    return v && Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0;
  }

  function getEffectiveConcurrency() {
    const mode = config.concurrency || 'auto';
    if (mode === 'auto') {
      return (config.provider || 'openai') === 'ollama' ? 1 : 2;
    }
    const n = parseInt(mode, 10);
    return Number.isFinite(n) ? Math.min(3, Math.max(1, n)) : 2;
  }

  async function translateAsrChunkWithGoogle(anchorTok, chunkEndTok, { epoch } = {}) {
    const slice = state.tokens.slice(anchorTok, chunkEndTok + 1);
    const phrases = buildAsrFallbackSentences(slice);
    if (!phrases.length) {
      return { aligned: [], nextTokIdx: chunkEndTok + 1 };
    }
    const translations = await googleTranslateBatchTexts(
      phrases.map((p) => p.src),
      config.targetLang,
      { sourceLang: mapTrackLangToGoogleSource(), trackAbort: true, epoch }
    );
    const aligned = [];
    for (let i = 0; i < phrases.length; i++) {
      const p = phrases[i];
      const dst = String(translations[i] || '').trim();
      aligned.push({
        src: p.src,
        dst,
        startMs: p.startMs,
        endMs: p.endMs,
        tokStart: anchorTok + p.tokStart,
        tokEnd: anchorTok + p.tokEnd,
      });
    }
    const last = aligned[aligned.length - 1];
    return { aligned, nextTokIdx: last ? last.tokEnd + 1 : chunkEndTok + 1 };
  }

  async function runTranslationLoop(translateAll = false) {
    if (!config.enabled || state.translationQueueRunning) return;
    if (state.mode === 'none') return;
    if (!hasValidAiKey()) {
      const p = getActiveProviderConfig();
      state.statusText = `還沒設定 ${p.label || config.provider} 金鑰｜可在設定填入或改選免費 Google 翻譯`;
      updateUiMeta();
      return;
    }

    const runVideoId = state.videoId;
    const runTrackKey = state.activeTrackKey;
    const myEpoch = state.translateEpoch;
    const myRunId = ++activeTranslationRunId;
    state.translationQueueRunning = true;
    state.lastTranslationProgressAt = Date.now();
    let shouldRestartAfterAbort = false;

    try {
      const nowMs = getEffectiveVideoMs();

      if (state.mode === 'punctuated') {
        const workerCount = getEffectiveConcurrency();
        const inFlightIds = new Set();
        const inFlightBatchStarts = new Map();
        let workerSeq = 0;
        const isGooglePrimary = (config.provider || 'openai') === 'google';

        const updatePunctuatedStatus = () => {
          if (state.videoId !== runVideoId || state.translateEpoch !== myEpoch || activeTranslationRunId !== myRunId) return;
          if (inFlightBatchStarts.size === 0) return;
          const minIdx = Math.min(...inFlightBatchStarts.values());
          state.translating = true;
          state.translatingWindowMs = state.sentences[minIdx]?.startMs ?? 0;
          state.statusText = `${isGooglePrimary ? 'Google 翻譯中' : 'AI 翻譯中'} (${minIdx + 1}/${state.sentences.length} 句)...`;
          updateUiMeta();
        };

        const claimNextBatch = () => {
          const curMs = getEffectiveVideoMs() || nowMs;
          const limitMs = translateAll ? Number.MAX_SAFE_INTEGER : curMs + 180000;

          let firstIdx = state.sentences.findIndex(
            (s) =>
              !s.dst &&
              !s.skipTranslate &&
              !s._skipRetry &&
              !inFlightIds.has(s.id) &&
              s.endMs >= Math.max(0, curMs - 1500) &&
              s.startMs <= limitMs
          );
          if (firstIdx === -1 && translateAll) {
            firstIdx = state.sentences.findIndex(
              (s) => !s.dst && !s.skipTranslate && !s._skipRetry && !inFlightIds.has(s.id)
            );
          }
          if (firstIdx === -1) return null;

          // 播放位置 10 秒內優先用 2 句極速小批讓譯文立即出現，其餘急件 4 句、背景前瞻 6 句
          const deltaMs = state.sentences[firstIdx].startMs - curMs;
          const batchLimit = deltaMs <= 10000 ? 2 : deltaMs <= 25000 ? 4 : 6;
          const batch = [];
          for (let i = firstIdx; i < state.sentences.length && batch.length < batchLimit; i++) {
            const s = state.sentences[i];
            if (!s.dst && !s.skipTranslate && !s._skipRetry && !inFlightIds.has(s.id)) {
              batch.push(s);
              inFlightIds.add(s.id);
            } else {
              // 保持同一批皆為連續相鄰句，避免跨過已翻句或音效註記導致模型誤接語意並錯位
              break;
            }
          }
          if (batch.length === 0) return null;

          const prevCtx = state.sentences
            .slice(Math.max(0, firstIdx - 3), firstIdx)
            .filter((x) => !x.skipTranslate && x.src)
            .slice(-2)
            .map((x) => x.src);
          return { firstIdx, batch, prevCtx };
        };

        let fatalError = null;
        let emptyBatchCount = 0;
        const runWorker = async () => {
          const myWorkerId = ++workerSeq;
          while (
            !fatalError &&
            config.enabled &&
            state.videoId === runVideoId &&
            state.activeTrackKey === runTrackKey &&
            state.translateEpoch === myEpoch &&
            activeTranslationRunId === myRunId
          ) {
            const claimed = claimNextBatch();
            if (!claimed) break;
            const { firstIdx, batch, prevCtx } = claimed;

            try {
              state.lastTranslationProgressAt = Date.now();
              inFlightBatchStarts.set(myWorkerId, firstIdx);
              updatePunctuatedStatus();

              const flushVerifiedMap = (verifiedMap) => {
                if (!verifiedMap || verifiedMap.size === 0) return;
                if (
                  state.videoId !== runVideoId ||
                  state.activeTrackKey !== runTrackKey ||
                  state.translateEpoch !== myEpoch ||
                  activeTranslationRunId !== myRunId
                ) {
                  return;
                }
                state.lastTranslationProgressAt = Date.now();
                let updated = false;
                for (const item of batch) {
                  if (!item.dst && verifiedMap.has(item.id)) {
                    item.dst = verifiedMap.get(item.id);
                    updated = true;
                  }
                }
                if (updated) {
                  state.activeSentenceId = null;
                  renderCurrentSubtitle(true);
                }
              };

              const dstMap = await translatePunctuatedBatch(batch, prevCtx, {
                epoch: myEpoch,
                onPartial: flushVerifiedMap,
              });
              if (
                state.videoId !== runVideoId ||
                state.activeTrackKey !== runTrackKey ||
                state.translateEpoch !== myEpoch ||
                activeTranslationRunId !== myRunId
              ) {
                break;
              }
              state.lastTranslationProgressAt = Date.now();

              if (dstMap.size === 0) {
                emptyBatchCount++;
              } else {
                emptyBatchCount = 0;
              }

              for (const item of batch) {
                item._tries = (item._tries || 0) + 1;
                if (dstMap.has(item.id)) {
                  item.dst = dstMap.get(item.id);
                } else if (item._tries >= 3) {
                  // 防止模型長期跳過單一短句導致無窮重試並卡住後面所有字幕
                  item._skipRetry = true;
                }
              }
              await persistCurrentSentences();
              state.activeSentenceId = null; // 觸發畫面更新
              renderCurrentSubtitle(true);
              if (emptyBatchCount >= 2 && state.sentences.filter((s) => s.dst).length === 0) {
                state.statusText = 'AI 回應未含有效譯文，請點這裡切換 Google 翻譯或檢查模型';
                updateUiMeta();
              }
            } catch (err) {
              if (!fatalError && !(err && err.isAborted)) {
                fatalError = err;
              }
              throw err;
            } finally {
              inFlightBatchStarts.delete(myWorkerId);
              for (const item of batch) inFlightIds.delete(item.id);
            }
          }
        };

        const results = await Promise.allSettled(
          Array.from({ length: workerCount }, () => runWorker())
        );
        const nonAborted = results.find(
          (r) => r.status === 'rejected' && !(r.reason && r.reason.isAborted)
        );
        if (nonAborted) throw nonAborted.reason;
        const aborted = results.find((r) => r.status === 'rejected');
        if (aborted) throw aborted.reason;
      } else if (state.mode === 'asr') {
        const isGooglePrimary = (config.provider || 'openai') === 'google';
        while (
          config.enabled &&
          state.videoId === runVideoId &&
          state.activeTrackKey === runTrackKey &&
          state.translateEpoch === myEpoch &&
          activeTranslationRunId === myRunId
        ) {
          state.lastTranslationProgressAt = Date.now();
          const curMs = getEffectiveVideoMs() || nowMs;
          const limitMs = translateAll ? Number.MAX_SAFE_INTEGER : curMs + 180000;

          let startSearchTok = translateAll ? 0 : findTokenIndexForMs(Math.max(0, curMs - 1500));
          let anchorTok = -1;
          for (let i = startSearchTok; i < state.tokens.length; i++) {
            if (!state.asrCovered[i]) {
              if (state.tokens[i].startMs <= limitMs || translateAll) {
                anchorTok = i;
              }
              break;
            }
          }
          if (anchorTok === -1) break;

          // 如果往前數有未涵蓋的短片段（例如剛跳轉進度條到句中），往回溯至最近停頓
          if (!translateAll && anchorTok > 0 && !state.asrCovered[anchorTok - 1]) {
            let backLimit = Math.max(0, anchorTok - 22);
            let bestStart = anchorTok;
            let bestGap = -1;
            for (let j = anchorTok; j > backLimit; j--) {
              if (state.asrCovered[j - 1]) {
                bestStart = j;
                break;
              }
              const g = state.tokens[j].startMs - state.tokens[j - 1].endMs;
              if (g > bestGap) {
                bestGap = g;
                bestStart = j;
              }
            }
            anchorTok = bestStart;
          }

          const isUrgent = state.tokens[anchorTok].startMs <= curMs + 25000;
          const chunkEndTok = pickAsrChunkEnd(anchorTok, isUrgent);
          const chunkText = state.tokens
            .slice(anchorTok, chunkEndTok + 1)
            .map((t) => t.text)
            .join(' ');

          // 找前一句作為語意參考
          let prevSentence = '';
          let prevDst = '';
          for (let s = state.sentences.length - 1; s >= 0; s--) {
            if (state.sentences[s].tokEnd < anchorTok && !state.sentences[s].isPlaceholder) {
              prevSentence = state.sentences[s].src;
              prevDst = state.sentences[s].dst || '';
              break;
            }
          }

          state.translating = true;
          state.translatingWindowMs = state.tokens[anchorTok].startMs;
          const pct = Math.round(((chunkEndTok + 1) / Math.max(1, state.tokens.length)) * 100);
          state.statusText = isGooglePrimary
            ? `Google 翻譯處理字幕中 (${pct}%)...`
            : `AI 整理斷句與翻譯中 (${pct}%)...`;
          updateUiMeta();

          let aligned = [];
          let nextTokIdx = chunkEndTok + 1;

          if (isGooglePrimary) {
            const gRes = await translateAsrChunkWithGoogle(anchorTok, chunkEndTok, { epoch: myEpoch });
            if (
              state.videoId !== runVideoId ||
              state.activeTrackKey !== runTrackKey ||
              state.translateEpoch !== myEpoch ||
              activeTranslationRunId !== myRunId
            ) {
              break;
            }
            aligned = gRes.aligned;
            nextTokIdx = gRes.nextTokIdx;
          } else {
            try {
              const aiItems = await punctuateAndTranslateAsrChunk(chunkText, prevSentence, { epoch: myEpoch });
              if (
                state.videoId !== runVideoId ||
                state.activeTrackKey !== runTrackKey ||
                state.translateEpoch !== myEpoch ||
                activeTranslationRunId !== myRunId
              ) {
                break;
              }
              const aRes = alignAiSentencesToTokens(aiItems, state.tokens, anchorTok, chunkEndTok, prevSentence, prevDst);
              aligned = aRes.aligned;
              nextTokIdx = aRes.nextTokIdx;
              if (aligned.length === 0 && config.googleFallbackOnError !== false) {
                const gRes = await translateAsrChunkWithGoogle(anchorTok, chunkEndTok, { epoch: myEpoch });
                aligned = gRes.aligned;
                nextTokIdx = gRes.nextTokIdx;
              }
            } catch (err) {
              if (err && err.isAborted) throw err;
              if (config.googleFallbackOnError !== false) {
                state.statusText = `AI 忙碌或逾時，改以 Google 翻譯接手 (${pct}%)...`;
                updateUiMeta();
                const gRes = await translateAsrChunkWithGoogle(anchorTok, chunkEndTok, { epoch: myEpoch });
                if (
                  state.videoId !== runVideoId ||
                  state.activeTrackKey !== runTrackKey ||
                  state.translateEpoch !== myEpoch ||
                  activeTranslationRunId !== myRunId
                ) {
                  break;
                }
                aligned = gRes.aligned;
                nextTokIdx = gRes.nextTokIdx;
              } else {
                throw err;
              }
            }
          }

          state.lastTranslationProgressAt = Date.now();
          if (aligned.length > 0) {
            insertAlignedAsrSentences(aligned);
            await persistCurrentSentences();
            state.activeSentenceId = null;
            renderCurrentSubtitle(true);
          } else {
            // 防止異常死循環：標記此批為已處理
            for (let t = anchorTok; t <= chunkEndTok; t++) state.asrCovered[t] = true;
          }

          if (nextTokIdx >= state.tokens.length) break;
        }
      }

      if (state.videoId === runVideoId && activeTranslationRunId === myRunId) {
        const translatedCount = state.sentences.filter((s) => s.dst).length;
        state.statusText = state.mode === 'asr'
          ? `翻譯已就緒（共 ${translatedCount} 句）`
          : `翻譯完成（${translatedCount}/${state.sentences.length} 句）`;
      }
    } catch (err) {
      if (state.videoId === runVideoId && activeTranslationRunId === myRunId) {
        if (err && err.isAborted) {
          shouldRestartAfterAbort = true;
          state.statusText = '進度已切換，改譯目前片段...';
        } else {
          console.error('[YT-AI-Sub] 翻譯排程錯誤:', err);
          state.statusText = `錯誤：${err.message}`;
        }
      }
    } finally {
      if (activeTranslationRunId === myRunId) {
        state.translating = false;
        state.translatingWindowMs = -1;
        state.translationQueueRunning = false;
        updateUiMeta();
        if (shouldRestartAfterAbort && config.enabled && state.videoId === runVideoId) {
          scheduleLookaheadTranslation(false);
        }
      }
    }
  }

  function scanPerformanceForTimedtextPot(vid) {
    try {
      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return '';
      const entries = performance.getEntriesByType('resource') || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i]?.name || '';
        if (!name.includes('/api/timedtext')) continue;
        const u = new URL(name, location.origin);
        const uVid = u.searchParams.get('v');
        if (vid && uVid && uVid !== vid) continue;
        const pot = u.searchParams.get('pot');
        if (pot) {
          state.poToken = pot;
          return pot;
        }
      }
    } catch {}
    return '';
  }

  function findNativeCcButton(player) {
    if (isShortsPage()) {
      const activeReel =
        (player && typeof player.closest === 'function' && player.closest('ytd-reel-video-renderer')) ||
        document.querySelector('ytd-reel-video-renderer[is-active]');
      if (player && typeof player.querySelector === 'function') {
        const btn = player.querySelector('.ytp-subtitles-button');
        if (btn) return btn;
      }
      if (activeReel && typeof activeReel.querySelector === 'function') {
        return (
          activeReel.querySelector('.ytp-subtitles-button') ||
          activeReel.querySelector('button[aria-keyshortcuts="c"]') ||
          activeReel.querySelector('button[aria-label*="字幕"]') ||
          activeReel.querySelector('button[aria-label*="caption" i]') ||
          activeReel.querySelector('button[aria-label*="subtitle" i]')
        );
      }
      return null;
    }
    return (
      (player && typeof player.querySelector === 'function' && player.querySelector('.ytp-subtitles-button')) ||
      document.querySelector('.ytp-subtitles-button')
    );
  }

  // 主動偵測播放器軌道並在必要時自動觸發 YouTube CC 請求以拿到含 PO Token 的字幕
  async function tryInitVideoCaptions(retryCount = 0) {
    if (!config.enabled) return;
    const vid = getVideoIdFromUrl();
    if (!vid) return;
    if (state.initInFlightVid === vid) return;

    const pr = getPlayerResponse();
    if (!pr || pr.videoDetails?.videoId !== vid) {
      if (retryCount < 20) {
        setTimeout(() => tryInitVideoCaptions(retryCount + 1), 600);
      }
      return;
    }

    scanForPoToken(pr);
    if (!state.poToken) scanPerformanceForTimedtextPot(vid);
    const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    state.captionTracks = tracks;
    updateUiMeta();

    if (tracks.length === 0) {
      state.statusText = '這部影片沒有可用的字幕軌';
      updateUiMeta();
      return;
    }

    // 如果已經拿到目前影片的字幕資料就不再重複抓
    if (state.videoId === vid && (state.sentences.length > 0 || state.tokens.length > 0)) {
      return;
    }

    // 先選最佳軌道 (僅啟用英文模式下只考慮英文軌)
    const selected = pickBestTrack(tracks);
    if (!selected) {
      state.nonEnglishSkipped = true;
      state.statusText = '此影片沒有英文字幕，已自動休眠不顯示';
      updateNativeCaptionHiding();
      updateUiMeta();
      return;
    }
    state.nonEnglishSkipped = false;

    state.initInFlightVid = vid;
    try {
      // 先試直接拉取 (如果有 poToken 或該影片不強制要求 pot)
      const ok = await fetchTrackWithFallback(vid, selected);
      if (ok || getVideoIdFromUrl() !== vid) return;
      if (state.sentences.length > 0 || state.tokens.length > 0) return;

      const player = getPlayerElement();
      if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
        state.statusText = '廣告播放中，結束後會自動載入字幕...';
        updateUiMeta();
        setTimeout(() => tryInitVideoCaptions(retryCount), 1000);
        return;
      }

      if (state.autoCCAttemptVid !== vid) {
        state.autoCCAttemptVid = vid;
        state.autoCCAttemptCount = 0;
        state.autoCCCooldownUntil = 0;
      }

      // 剛觸發過 CC 載入還在等 YouTube 回傳字幕時，勿重複點擊造成把 CC 又按關
      if (Date.now() < state.autoCCCooldownUntil) {
        return;
      }

      const ccBtn = findNativeCcButton(player);
      const canScriptToggle = Boolean(
        player && (typeof player.toggleSubtitlesOn === 'function' || typeof player.toggleSubtitles === 'function')
      );

      if (!ccBtn && !canScriptToggle) {
        if (retryCount < 20) {
          setTimeout(() => tryInitVideoCaptions(retryCount + 1), 600);
        }
        return;
      }

      // 若直接抓回傳空內容（代表 YouTube 需要即時計算 PO Token），自動切換播放器 CC 觸發載入
      if (config.autoTriggerCC && state.autoCCAttemptCount < 4) {
        state.autoCCAttemptCount++;
        state.autoCCCooldownUntil = Date.now() + 2600;
        state.statusText = '正在自動載入影片字幕...';
        updateUiMeta();
        triggerNativeCaptionsSilently(selected, vid);
        setTimeout(() => {
          if (getVideoIdFromUrl() === vid && state.sentences.length === 0 && state.tokens.length === 0) {
            tryInitVideoCaptions(retryCount + 1);
          }
        }, 2700);
      } else {
        state.statusText = '無法自動抓取字幕，請點一下右下「CC」按鈕載入';
        updateUiMeta();
      }
    } finally {
      if (state.initInFlightVid === vid) {
        state.initInFlightVid = '';
      }
    }
  }

  function pickBestTrack(tracks) {
    if (!tracks || tracks.length === 0) return null;
    const englishOnly = config.englishOnly !== false;
    const pool = englishOnly ? tracks.filter((t) => isEnglishLangCode(t.languageCode)) : tracks;
    if (pool.length === 0) return null;

    const prefs = config.preferredSourceLangs || ['en'];
    // 先找偏好語言的非自動字幕
    for (const lang of prefs) {
      const exact = pool.find((t) => t.languageCode === lang && t.kind !== 'asr');
      if (exact) return exact;
      const prefix = pool.find((t) => t.languageCode.startsWith(lang.split('-')[0]) && t.kind !== 'asr');
      if (prefix) return prefix;
    }
    // 再找偏好語言的自動字幕
    for (const lang of prefs) {
      const exactAsr = pool.find((t) => t.languageCode === lang);
      if (exactAsr) return exactAsr;
      const prefixAsr = pool.find((t) => t.languageCode.startsWith(lang.split('-')[0]));
      if (prefixAsr) return prefixAsr;
    }
    // 否則優先非自動字幕，最後取池中第一個
    return pool.find((t) => t.kind !== 'asr') || pool[0];
  }

  function buildTrackCandidateUrls(vid, track) {
    const candidates = [];
    const seen = new Set();
    const pushUrl = (uStr) => {
      if (!uStr || seen.has(uStr)) return;
      try {
        const u = new URL(uStr, location.origin);
        const urlVid = u.searchParams.get('v');
        if (urlVid && urlVid !== vid) return;
        seen.add(u.toString());
        candidates.push(u.toString());
      } catch {}
    };

    const trackKey = `${track.languageCode}::${track.kind || 'manual'}`;
    const exactIntercepted = state.interceptedUrls.get(`${vid}::${trackKey}`);
    if (exactIntercepted) pushUrl(exactIntercepted);

    // 若同影片攔截過附帶 tlang 的請求，移除 tlang 並保留所有播放器簽章與 pot 參數直接重抓原文軌
    const expectedKind = track.kind || 'manual';
    for (const [k, rawUrl] of state.interceptedUrls.entries()) {
      if (!k.startsWith(`${vid}::${track.languageCode}::`)) continue;
      const parts = k.split('::');
      if (parts[2] !== expectedKind) continue;
      try {
        const u = new URL(rawUrl, location.origin);
        u.searchParams.delete('tlang');
        if (!u.searchParams.get('fmt')) u.searchParams.set('fmt', 'json3');
        pushUrl(u.toString());
        u.searchParams.set('fmt', 'json3');
        pushUrl(u.toString());
      } catch {}
    }

    if (track.baseUrl) {
      try {
        const uJson = new URL(track.baseUrl, location.origin);
        if (!uJson.searchParams.get('fmt')) {
          uJson.searchParams.set('fmt', 'json3');
        }
        if (state.poToken && !uJson.searchParams.has('pot')) {
          uJson.searchParams.set('pot', state.poToken);
          if (!uJson.searchParams.has('c')) uJson.searchParams.set('c', 'WEB');
        }

        const pushVariants = (uObj) => {
          pushUrl(uObj.toString());
          if (uObj.searchParams.get('fmt') !== 'json3') {
            const j = new URL(uObj.toString());
            j.searchParams.set('fmt', 'json3');
            pushUrl(j.toString());
          }
          const uSrv3 = new URL(uObj.toString());
          uSrv3.searchParams.set('fmt', 'srv3');
          pushUrl(uSrv3.toString());
        };

        if (uJson.origin !== location.origin && uJson.pathname.startsWith('/api/timedtext')) {
          const sameOriginUrl = new URL(uJson.pathname + uJson.search, location.origin);
          pushVariants(sameOriginUrl);
        }
        pushVariants(uJson);
      } catch {
        let fallbackUrl = track.baseUrl;
        if (!fallbackUrl.includes('fmt=')) fallbackUrl += '&fmt=json3';
        if (state.poToken && !fallbackUrl.includes('pot=')) {
          fallbackUrl += `&pot=${encodeURIComponent(state.poToken)}&c=WEB`;
        }
        pushUrl(fallbackUrl);
      }
    }

    return candidates;
  }

  async function fetchTrackWithFallback(vid, track) {
    if (!vid || getVideoIdFromUrl() !== vid || !track) return false;
    const trackKey = `${track.languageCode}::${track.kind || 'manual'}`;
    const candidateUrls = buildTrackCandidateUrls(vid, track);

    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (getVideoIdFromUrl() !== vid) return false;
        if (res.ok) {
          const text = await res.text();
          if (getVideoIdFromUrl() !== vid) return false;
          if (text && text.trim().length > 0) {
            const ok = await processRawSubtitlePayload(vid, trackKey, text);
            if (ok) return true;
          }
        }
      } catch {}
    }
    return false;
  }

  function triggerNativeCaptionsSilently(track, vid) {
    if (!config.enabled) return;
    updateNativeCaptionHiding();
    const player = getPlayerElement();
    if (!player) return;

    const shouldAbortAutoCc = () =>
      getVideoIdFromUrl() !== vid || !config.enabled || state.sentences.length > 0 || state.tokens.length > 0;

    const applyPreferredTrackOption = () => {
      if (shouldAbortAutoCc()) return;
      try {
        if (typeof player.loadModule === 'function') player.loadModule('captions');
        if (typeof player.setOption === 'function' && track) {
          player.setOption('captions', 'track', {
            languageCode: track.languageCode,
            vssId: track.vssId,
          });
        }
      } catch {}
    };

    applyPreferredTrackOption();

    const ccBtn = findNativeCcButton(player);
    if (ccBtn) {
      const pressed = ccBtn.getAttribute('aria-pressed');
      if (pressed === 'false' || pressed === null) {
        ccBtn.click();
        // loadModule('captions') 為非同步載入，僅在尚未抓到字幕時延遲補設偏好軌道
        setTimeout(applyPreferredTrackOption, 280);
        setTimeout(applyPreferredTrackOption, 750);
      } else if (pressed === 'true') {
        // 先嘗試用已取得的 poToken 或切換軌道抓原文字幕，避免把正在顯示中的原生字幕關掉
        setTimeout(async () => {
          if (shouldAbortAutoCc()) return;
          applyPreferredTrackOption();
          if (!state.poToken) scanPerformanceForTimedtextPot(vid);
          if (track && (state.poToken || state.interceptedUrls.size > 0)) {
            const ok = await fetchTrackWithFallback(vid, track);
            if (ok) return;
          }
          setTimeout(() => {
            if (shouldAbortAutoCc()) return;
            if (ccBtn.getAttribute('aria-pressed') === 'true') {
              ccBtn.click();
              // 輪詢等待按鈕確認切換到 false 後立即重開，避免把 CC 關掉卻未重啟
              let polls = 0;
              const waitOffAndReopen = () => {
                if (shouldAbortAutoCc()) return;
                if (ccBtn.getAttribute('aria-pressed') === 'false' || polls >= 4) {
                  if (ccBtn.getAttribute('aria-pressed') === 'false') {
                    ccBtn.click();
                  }
                  setTimeout(applyPreferredTrackOption, 260);
                  return;
                }
                polls++;
                setTimeout(waitOffAndReopen, 120);
              };
              setTimeout(waitOffAndReopen, 140);
            }
          }, 650);
        }, 250);
      }
    } else {
      const kickShortsCaptions = () => {
        if (shouldAbortAutoCc()) return;
        try {
          applyPreferredTrackOption();
          if (typeof player.toggleSubtitlesOn === 'function') {
            player.toggleSubtitlesOn();
          } else if (typeof player.toggleSubtitles === 'function') {
            const on = typeof player.isSubtitlesOn === 'function' ? player.isSubtitlesOn() : false;
            if (!on) player.toggleSubtitles();
          }
        } catch {}
      };
      kickShortsCaptions();
      setTimeout(kickShortsCaptions, 320);
      setTimeout(kickShortsCaptions, 850);
    }
  }

  // =========================================================================
  // 8. 獨立雙層字幕 Overlay UI (Shadow DOM + 雙向拖曳 + 模糊偷看 + 單字查詢)
  // =========================================================================
  const OVERLAY_CSS = `
    :host {
      display: block;
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 2000;
      font-family: "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", Roboto, Arial, sans-serif;
      user-select: none;
    }
    .yt-sub-box {
      position: absolute;
      transform: translate(-50%, -50%);
      pointer-events: auto;
      padding: 0.28em 0.62em;
      border-radius: 0;
      text-align: center;
      line-height: 1.45;
      letter-spacing: 0.2px;
      text-shadow: 0 2px 6px rgba(0,0,0,0.85), 0 0 2px rgba(0,0,0,0.9);
      cursor: grab;
      transition: opacity 0.16s ease, filter 0.16s ease, box-shadow 0.16s ease;
      box-sizing: border-box;
      word-break: break-word;
      text-wrap: balance;
    }
    .yt-sub-box:hover {
      box-shadow: 0 0 0 1px rgba(255,255,255,0.28);
    }
    .yt-sub-box.dragging {
      cursor: grabbing;
      box-shadow: 0 0 0 2px #3ea6ff;
    }
    .yt-sub-word {
      display: inline;
      border-radius: 0;
      padding: 0 1px;
      cursor: pointer;
      transition: background 0.12s ease, color 0.12s ease;
    }
    .yt-sub-word:hover {
      background: rgba(62, 166, 255, 0.35);
      color: #ffffff;
    }
    .yt-sub-dst-blurred {
      filter: blur(var(--blur-px, 7px));
      opacity: 0.72;
    }
    .yt-sub-dst-box:hover .yt-sub-dst-blurred,
    .yt-sub-dst-box.peeking .yt-sub-dst-blurred {
      filter: blur(0px);
      opacity: 1;
    }
    .yt-sub-hidden {
      display: none !important;
    }
    .yt-sub-status-pill {
      position: absolute;
      top: 14px;
      left: 16px;
      pointer-events: auto;
      padding: 4px 10px;
      border-radius: 0;
      font-size: 12px;
      background: rgba(15, 15, 20, 0.75);
      color: #d6e4ff;
      border: 1px solid rgba(255,255,255,0.14);
      backdrop-filter: blur(6px);
      cursor: pointer;
      opacity: 0.85;
      transition: opacity 0.15s ease;
    }
    .yt-sub-status-pill.yt-sub-shorts-mode {
      top: 76px;
      left: 12px;
    }
    .yt-sub-status-pill:hover {
      opacity: 1;
    }
    .yt-sub-shorts-btn {
      position: absolute;
      top: 76px;
      right: 12px;
      pointer-events: auto;
      padding: 5px 11px;
      border-radius: 0;
      font-size: 12px;
      font-weight: 600;
      background: rgba(15, 15, 20, 0.74);
      color: #ffffff;
      border: 1px solid rgba(255,255,255,0.22);
      backdrop-filter: blur(6px);
      cursor: pointer;
      opacity: 0.84;
      transition: background 0.15s ease, color 0.15s ease, opacity 0.15s ease;
    }
    .yt-sub-shorts-btn.active {
      color: #6cb8ff;
      border-color: rgba(108,184,255,0.5);
    }
    .yt-sub-shorts-btn:hover {
      background: rgba(30, 36, 48, 0.92);
      opacity: 1;
    }
    .yt-sub-shorts-toggle-btn {
      position: absolute;
      top: 76px;
      right: 94px;
      pointer-events: auto;
      padding: 5px 10px;
      border-radius: 0;
      font-size: 12px;
      font-weight: 600;
      background: rgba(15, 15, 20, 0.74);
      color: #cbd5e1;
      border: 1px solid rgba(255,255,255,0.22);
      backdrop-filter: blur(6px);
      cursor: pointer;
      opacity: 0.84;
      transition: background 0.15s ease, color 0.15s ease, opacity 0.15s ease;
    }
    .yt-sub-shorts-toggle-btn.active {
      color: #6cb8ff;
      border-color: rgba(108,184,255,0.5);
    }
    .yt-sub-shorts-toggle-btn:hover {
      background: rgba(30, 36, 48, 0.92);
      opacity: 1;
    }
  `;

  const MODAL_CSS = `
    :host {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483647;
      font-family: "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", Roboto, Arial, sans-serif;
      user-select: none;
    }
    .yt-sub-hidden {
      display: none !important;
    }
    .yt-word-popup {
      position: fixed;
      pointer-events: auto;
      width: 310px;
      max-width: 86vw;
      background: rgba(18, 20, 26, 0.96);
      color: #f5f7fa;
      border: 1px solid rgba(255,255,255,0.18);
      border-radius: 0;
      padding: 12px 14px;
      box-shadow: 0 14px 36px rgba(0,0,0,0.65);
      backdrop-filter: blur(12px);
      z-index: 2147483647;
      font-size: 13px;
      line-height: 1.5;
      user-select: text;
    }
    .yt-word-popup-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
      gap: 8px;
    }
    .yt-word-title {
      font-size: 17px;
      font-weight: 700;
      color: #6cb8ff;
    }
    .yt-word-phonetic {
      font-size: 12px;
      color: #9aa4b2;
      margin-left: 6px;
    }
    .yt-word-actions {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .yt-mini-btn {
      background: rgba(255,255,255,0.1);
      border: none;
      color: #e2e8f0;
      border-radius: 0;
      padding: 3px 8px;
      font-size: 12px;
      cursor: pointer;
    }
    .yt-mini-btn:hover {
      background: rgba(255,255,255,0.2);
    }
    .yt-mini-btn.saved {
      background: rgba(234, 179, 8, 0.24);
      color: #fde047;
    }
    .yt-word-pos {
      display: inline-block;
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 0;
      background: rgba(62,166,255,0.18);
      color: #8cc8ff;
      margin-right: 6px;
    }
    .yt-word-meaning {
      font-size: 14px;
      font-weight: 600;
      color: #ffffff;
      margin: 4px 0;
    }
    .yt-word-note {
      font-size: 12px;
      color: #b7c2d0;
    }
    .yt-word-full-trans {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid rgba(255,255,255,0.12);
      font-size: 12.5px;
      color: #ffe58f;
    }

    /* 設定面板 */
    .yt-settings-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.62);
      pointer-events: auto;
      z-index: 2147483647;
      display: flex;
      align-items: center;
      justify-content: center;
      user-select: text;
    }
    .yt-settings-panel {
      width: 560px;
      max-width: 94vw;
      max-height: 86vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: #14171f;
      color: #edf2f7;
      border: 1px solid #2d3444;
      border-radius: 0;
      box-shadow: 0 22px 50px rgba(0,0,0,0.75);
      font-size: 13.5px;
      pointer-events: auto;
    }
    .yt-set-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 14px 20px;
      border-bottom: 1px solid #283040;
      flex-shrink: 0;
    }
    .yt-set-body {
      flex: 1;
      overflow-y: auto;
      padding: 14px 20px;
    }
    .yt-set-footer {
      padding: 12px 20px;
      border-top: 1px solid #283040;
      background: #14171f;
      flex-shrink: 0;
    }
    .yt-set-title {
      font-size: 16px;
      font-weight: 700;
      color: #ffffff;
    }
    .yt-set-section {
      background: #1b202b;
      border: 1px solid #293142;
      border-radius: 0;
      padding: 12px 14px;
      margin-bottom: 12px;
    }
    .yt-set-section:last-child {
      margin-bottom: 0;
    }
    .yt-set-sec-title {
      font-size: 13px;
      font-weight: 700;
      color: #7ec2ff;
      margin-bottom: 10px;
    }
    .yt-set-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 9px;
    }
    .yt-set-row:last-child {
      margin-bottom: 0;
    }
    .yt-set-label {
      color: #cbd5e1;
      flex-shrink: 0;
    }
    .yt-input, .yt-select, .yt-textarea {
      background: #0f1218;
      color: #f1f5f9;
      border: 1px solid #334155;
      border-radius: 0;
      padding: 6px 9px;
      font-size: 13px;
      outline: none;
      width: 100%;
      box-sizing: border-box;
    }
    .yt-input:focus, .yt-select:focus, .yt-textarea:focus {
      border-color: #3ea6ff;
    }
    .yt-input-secret {
      -webkit-text-security: disc;
    }
    .yt-btn {
      background: #2b6cb0;
      color: #ffffff;
      border: none;
      border-radius: 0;
      padding: 7px 13px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .yt-btn:hover { background: #3182ce; }
    .yt-btn-sec {
      background: #2b3240;
      color: #e2e8f0;
    }
    .yt-btn-sec:hover { background: #394254; }
    .yt-btn-danger {
      background: #9b2c2c;
    }
    .yt-btn-danger:hover { background: #c53030; }
    .yt-grid-2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .yt-hint {
      font-size: 12px;
      color: #94a3b8;
      margin-top: 4px;
    }
  `;

  let overlayHost = null;
  let shadowRoot = null;
  let modalHost = null;
  let modalShadowRoot = null;
  let srcBox = null;
  let srcTextWrap = null;
  let dstBox = null;
  let dstTextWrap = null;
  let statusPill = null;
  let wordPopup = null;
  let settingsModal = null;
  let playerControlBtn = null;
  let playerToggleBtn = null;
  let shortsControlBtn = null;
  let shortsToggleBtn = null;
  let playerResizeObserver = null;
  let observedPlayerEl = null;

  function ensureNativeHideStyle() {
    if (document.getElementById('yt-ai-sub-native-hide-style')) return;
    const style = el('style', { id: 'yt-ai-sub-native-hide-style' });
    style.textContent = `
      html.yt-ai-sub-hide-native .ytp-caption-window-container {
        opacity: 0 !important;
        pointer-events: none !important;
      }
      .ytp-ai-sub-ctrl-btn,
      .ytp-ai-sub-toggle-btn {
        display: inline-flex !important;
        align-items: center;
        justify-content: center;
        width: auto !important;
        height: 100% !important;
        line-height: normal !important;
        padding: 0 8px !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        color: #fff;
        vertical-align: top;
      }
      .ytp-ai-sub-toggle-btn {
        color: #94a3b8;
      }
      .ytp-ai-sub-ctrl-btn.active,
      .ytp-ai-sub-toggle-btn.active {
        color: #6cb8ff;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function updateNativeCaptionHiding() {
    ensureNativeHideStyle();
    const hasSubtitles = state.sentences.length > 0 || state.tokens.length > 0;
    const isFetchingNative = Boolean(state.autoCCAttemptVid && state.autoCCAttemptVid === state.videoId && state.autoCCAttemptCount > 0);
    if (config.enabled && config.hideNative && (hasSubtitles || isFetchingNative)) {
      ensureOverlayMounted();
    }
    const overlayReady = Boolean(overlayHost && overlayHost.isConnected && getVideoElement());
    const shouldHide = config.enabled && config.hideNative && (hasSubtitles || isFetchingNative) && overlayReady;
    document.documentElement.classList.toggle('yt-ai-sub-hide-native', shouldHide);
  }

  function turnOffNativeYouTubeCaptions() {
    try {
      const player = getPlayerElement();
      if (!player) return;
      let didClickCcBtn = false;
      const ccBtn = findNativeCcButton(player);
      if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
        ccBtn.click();
        didClickCcBtn = true;
      }
      if (typeof player.toggleSubtitlesOff === 'function') {
        player.toggleSubtitlesOff();
      } else if (!didClickCcBtn && typeof player.isSubtitlesOn === 'function' && typeof player.toggleSubtitles === 'function') {
        if (player.isSubtitlesOn()) player.toggleSubtitles();
      }
    } catch {}
  }

  function setSubtitlesMasterEnabled(nextEnabled) {
    const enabled = Boolean(nextEnabled);
    config.enabled = enabled;
    saveConfig(config);

    if (!enabled) {
      abortActiveTranslation();
      stopPlaybackRenderTimer();
      closeWordPopup(false);
      clearDisplayedSubtitles();
      turnOffNativeYouTubeCaptions();
      updateNativeCaptionHiding();
      updateUiMeta();
      renderCurrentSubtitle(true);
      return false;
    }

    if (config.hideNative && (state.sentences.length > 0 || state.tokens.length > 0)) {
      turnOffNativeYouTubeCaptions();
    }
    updateNativeCaptionHiding();
    updateUiMeta();
    renderCurrentSubtitle(true);
    syncPlaybackRenderTimer();
    if (!state.nonEnglishSkipped) {
      if (state.sentences.length > 0 || state.tokens.length > 0) {
        scheduleLookaheadTranslation();
      } else if (state.videoId) {
        tryInitVideoCaptions(0);
      }
    }
    return true;
  }

  function makeDraggable(boxEl, styleKey, labelName) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let startXPct = 50;
    let startYPct = 50;
    let moved = false;

    boxEl.addEventListener('pointerdown', (e) => {
      // 如果點在單字 span 上且沒有按住拖曳把手，允許短點擊查詞；移動超過 5px 才進入拖曳
      if (e.button !== 0) return;
      e.stopPropagation();
      const player = getPlayerElement();
      if (!player) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      startXPct = config[styleKey].xPct;
      startYPct = config[styleKey].yPct;
      boxEl.setPointerCapture(e.pointerId);
    });

    boxEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      boxEl.classList.add('dragging');
      const rect = getPlayerElement()?.getBoundingClientRect();
      if (!rect || rect.width < 10 || rect.height < 10) return;

      const nx = Math.max(8, Math.min(92, startXPct + (dx / rect.width) * 100));
      const ny = Math.max(6, Math.min(92, startYPct + (dy / rect.height) * 100));
      config[styleKey].xPct = Math.round(nx * 10) / 10;
      config[styleKey].yPct = Math.round(ny * 10) / 10;
      applyBoxStyles();
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      boxEl.classList.remove('dragging');
      if (moved) {
        e.stopPropagation();
        e.preventDefault();
        saveConfig(config);
        boxEl.__justDraggedAt = Date.now();
      }
      try {
        boxEl.releasePointerCapture(e.pointerId);
      } catch {}
    };

    boxEl.addEventListener('pointerup', endDrag);
    boxEl.addEventListener('pointercancel', endDrag);
    boxEl.addEventListener('click', (e) => e.stopPropagation());
    boxEl.addEventListener('dblclick', (e) => e.stopPropagation());
  }

  function getShortsSafeTopPx(player) {
    let safeTop = 76;
    try {
      if (!player || typeof player.getBoundingClientRect !== 'function') return safeTop;
      const pRect = player.getBoundingClientRect();
      if (!pRect || !pRect.width || !pRect.height || pRect.height < 80) return safeTop;
      const pLeft = Number.isFinite(pRect.left) ? pRect.left : 0;
      const pTop = Number.isFinite(pRect.top) ? pRect.top : 0;
      const pRight = Number.isFinite(pRect.right) ? pRect.right : pLeft + pRect.width;
      const scope =
        (typeof player.closest === 'function' && player.closest('ytd-reel-video-renderer')) ||
        document.querySelector('ytd-reel-video-renderer[is-active]') ||
        player;
      if (!scope || typeof scope.querySelectorAll !== 'function') return safeTop;
      const nodes = scope.querySelectorAll(
        'ytd-shorts-player-controls, .player-controls, [class*="player-controls"], .ytp-subtitles-button, button, [role="button"]'
      );
      for (const node of nodes) {
        if (!node) continue;
        if (overlayHost && (node === overlayHost || (typeof overlayHost.contains === 'function' && overlayHost.contains(node)))) continue;
        if (shadowRoot && typeof node.getRootNode === 'function' && node.getRootNode() === shadowRoot) continue;
        const r = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
        if (!r || !Number.isFinite(r.top) || !Number.isFinite(r.bottom) || !Number.isFinite(r.left) || !Number.isFinite(r.right)) continue;
        if (r.width < 16 || r.height < 16 || r.height > 110) continue;
        if (r.right < pLeft || r.left > pRight) continue;
        const relTop = r.top - pTop;
        const relBottom = r.bottom - pTop;
        if (relTop >= -8 && relTop <= 96 && relBottom <= 120) {
          safeTop = Math.max(safeTop, Math.ceil(relBottom + 10));
        }
      }
    } catch {}
    return Math.min(130, safeTop);
  }

  function computeScaledFontPx(basePx, playerRect, autoScale = true, isShorts = false) {
    const defaultBase = isShorts ? 16 : 22;
    const base = Math.max(10, Math.min(60, Number(basePx) || defaultBase));
    if (!autoScale || !playerRect || !playerRect.width || !playerRect.height || playerRect.width < 10 || playerRect.height < 10) {
      return Math.round(base);
    }
    if (isShorts) {
      const effDim = Math.min(playerRect.width, playerRect.height * 0.56);
      const scale = Math.max(0.8, Math.min(1.5, effDim / 410));
      return Math.max(10, Math.min(64, Math.round(base * scale)));
    }
    const effDim = Math.min(playerRect.width * 0.72, playerRect.height);
    const scale = Math.max(0.62, Math.min(1.6, effDim / 600));
    return Math.max(11, Math.min(64, Math.round(base * scale)));
  }

  function applyBoxStyles() {
    if (!srcBox || !dstBox) return;
    const player = getPlayerElement();
    let rect = null;
    try {
      rect = player && typeof player.getBoundingClientRect === 'function' ? player.getBoundingClientRect() : null;
    } catch {}
    const autoScale = config.autoScaleFont !== false;
    const onShorts = isShortsPage();
    const isPortrait = Boolean(rect && rect.width > 10 && rect.height > rect.width * 1.15);

    const s = config.srcStyle;
    const srcEffY = isPortrait && s.yPct === DEFAULT_CONFIG.srcStyle.yPct ? 72 : s.yPct;
    const srcEffMaxW = isPortrait ? Math.max(s.maxWidthPct, 90) : s.maxWidthPct;
    const srcBaseFont = onShorts ? (s.shortsFontSize ?? 16) : s.fontSize;
    srcBox.style.left = `${s.xPct}%`;
    srcBox.style.top = `${srcEffY}%`;
    srcBox.style.fontSize = `${computeScaledFontPx(srcBaseFont, rect, autoScale, onShorts)}px`;
    srcBox.style.color = s.color;
    srcBox.style.maxWidth = `${srcEffMaxW}%`;
    srcBox.style.background = `rgba(10, 12, 16, ${s.bgOpacity})`;

    const d = config.dstStyle;
    const dstEffY = isPortrait && d.yPct === DEFAULT_CONFIG.dstStyle.yPct ? 61 : d.yPct;
    const dstEffMaxW = isPortrait ? Math.max(d.maxWidthPct, 90) : d.maxWidthPct;
    const dstBaseFont = onShorts ? (d.shortsFontSize ?? 14) : d.fontSize;
    dstBox.style.left = `${d.xPct}%`;
    dstBox.style.top = `${dstEffY}%`;
    dstBox.style.fontSize = `${computeScaledFontPx(dstBaseFont, rect, autoScale, onShorts)}px`;
    dstBox.style.color = d.color;
    dstBox.style.maxWidth = `${dstEffMaxW}%`;
    dstBox.style.background = `rgba(10, 12, 16, ${d.bgOpacity})`;
    dstBox.style.setProperty('--blur-px', `${config.blurAmount}px`);

    if (dstTextWrap) {
      const shouldBlur = config.transMode === 'blur' && !state.peeking;
      dstTextWrap.classList.toggle('yt-sub-dst-blurred', shouldBlur);
    }
    dstBox.classList.toggle('peeking', state.peeking);

    if (onShorts) {
      const safeTop = getShortsSafeTopPx(player);
      if (shortsControlBtn) shortsControlBtn.style.top = `${safeTop}px`;
      if (shortsToggleBtn) shortsToggleBtn.style.top = `${safeTop}px`;
      if (statusPill) {
        statusPill.classList.add('yt-sub-shorts-mode');
        statusPill.style.top = `${safeTop}px`;
        statusPill.style.left = '12px';
      }
    }
  }

  function observePlayerResize(player) {
    if (!player || typeof ResizeObserver !== 'function') return;
    if (observedPlayerEl === player && playerResizeObserver) return;
    try {
      if (playerResizeObserver) playerResizeObserver.disconnect();
      observedPlayerEl = player;
      playerResizeObserver = new ResizeObserver(() => {
        applyBoxStyles();
      });
      playerResizeObserver.observe(player);
    } catch {}
  }

  function ensureModalHostMounted() {
    const mountTarget = document.fullscreenElement || document.documentElement;
    if (!mountTarget) return;

    if (!modalHost) {
      modalHost = el('div', {
        id: 'yt-ai-sub-modal-host',
        style: {
          position: 'fixed',
          inset: '0',
          pointerEvents: 'none',
          zIndex: '2147483647',
        },
      });
      modalShadowRoot = modalHost.attachShadow({ mode: 'open' });
      const styleEl = el('style');
      styleEl.textContent = MODAL_CSS;

      wordPopup = el('div', {
        className: 'yt-word-popup yt-sub-hidden',
        onmouseenter: () => clearTimeout(hoverLookupTimer),
        onpointerdown: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => e.stopPropagation(),
      });

      modalShadowRoot.appendChild(styleEl);
      modalShadowRoot.appendChild(wordPopup);
    }

    if (modalHost.parentElement !== mountTarget) {
      mountTarget.appendChild(modalHost);
    }
  }

  function ensureOverlayMounted() {
    ensureModalHostMounted();
    const player = getPlayerElement();
    if (!player) return;

    if (!overlayHost) {
      overlayHost = el('div', { id: 'yt-ai-sub-overlay-host' });
      shadowRoot = overlayHost.attachShadow({ mode: 'open' });
      const styleEl = el('style');
      styleEl.textContent = OVERLAY_CSS;

      srcTextWrap = el('div');
      srcBox = el('div', { className: 'yt-sub-box yt-sub-hidden' }, [srcTextWrap]);
      makeDraggable(srcBox, 'srcStyle', '原文');

      dstTextWrap = el('div');
      dstBox = el('div', { className: 'yt-sub-box yt-sub-dst-box yt-sub-hidden' }, [dstTextWrap]);
      makeDraggable(dstBox, 'dstStyle', '譯文');

      statusPill = el('div', {
        className: 'yt-sub-status-pill yt-sub-hidden',
        title: '點這裡開啟 AI 字幕設定',
        onclick: (e) => {
          e.stopPropagation();
          openSettingsModal();
        },
      });

      shortsToggleBtn = el('button', {
        type: 'button',
        className: `yt-sub-shorts-toggle-btn yt-sub-hidden${config.enabled ? ' active' : ''}`,
        title: config.enabled
          ? `一鍵關閉腳本原文字幕、譯文字幕與 YouTube 字幕 (快捷鍵: ${String(config.toggleKey || 'g').toUpperCase()})`
          : `一鍵開啟雙語字幕 (快捷鍵: ${String(config.toggleKey || 'g').toUpperCase()})`,
        onpointerdown: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          setSubtitlesMasterEnabled(!config.enabled);
        },
      }, config.enabled ? '字幕:開' : '字幕:關');

      shortsControlBtn = el('button', {
        type: 'button',
        className: `yt-sub-shorts-btn yt-sub-hidden${config.enabled ? ' active' : ''}`,
        title: '開啟 AI 雙語字幕設定',
        onpointerdown: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          openSettingsModal();
        },
      }, '⚙ AI字幕');

      shadowRoot.appendChild(styleEl);
      shadowRoot.appendChild(srcBox);
      shadowRoot.appendChild(dstBox);
      shadowRoot.appendChild(statusPill);
      shadowRoot.appendChild(shortsToggleBtn);
      shadowRoot.appendChild(shortsControlBtn);
      applyBoxStyles();
    }

    if (overlayHost.parentElement !== player) {
      player.appendChild(overlayHost);
      applyBoxStyles();
    }
    observePlayerResize(player);
    ensurePlayerControlButton();
  }

  function syncToggleButtonsState() {
    const keyHint = String(config.toggleKey || 'g').toUpperCase();
    const label = config.enabled ? '字幕:開' : '字幕:關';
    const title = config.enabled
      ? `一鍵關閉腳本原文字幕、譯文字幕與 YouTube 字幕 (快捷鍵: ${keyHint})`
      : `一鍵開啟雙語字幕 (快捷鍵: ${keyHint})`;
    if (playerToggleBtn) {
      playerToggleBtn.classList.toggle('active', config.enabled);
      playerToggleBtn.textContent = label;
      playerToggleBtn.title = title;
    }
    if (shortsToggleBtn) {
      shortsToggleBtn.classList.toggle('active', config.enabled);
      shortsToggleBtn.textContent = label;
      shortsToggleBtn.title = title;
    }
    if (playerControlBtn) {
      playerControlBtn.classList.toggle('active', config.enabled);
    }
    if (shortsControlBtn) {
      shortsControlBtn.classList.toggle('active', config.enabled);
    }
  }

  function ensurePlayerControlButton() {
    const shorts = isShortsPage();
    const player = getPlayerElement();
    const safeTop = shorts ? getShortsSafeTopPx(player) : 14;
    if (shortsToggleBtn) {
      shortsToggleBtn.classList.toggle('yt-sub-hidden', !shorts);
      if (shorts) {
        shortsToggleBtn.style.top = `${safeTop}px`;
      }
    }
    if (shortsControlBtn) {
      shortsControlBtn.classList.toggle('yt-sub-hidden', !shorts);
      if (shorts) {
        shortsControlBtn.style.top = `${safeTop}px`;
      }
    }
    if (statusPill) {
      statusPill.classList.toggle('yt-sub-shorts-mode', shorts);
      statusPill.style.top = shorts ? `${safeTop}px` : '';
      statusPill.style.left = shorts ? '12px' : '';
    }
    if (shorts) {
      syncToggleButtonsState();
      return;
    }

    const rightControls =
      (player && player.querySelector('.ytp-right-controls')) ||
      document.querySelector('.ytp-right-controls');
    if (!rightControls) return;

    if (!playerToggleBtn || !playerToggleBtn.isConnected) {
      playerToggleBtn = el('button', {
        type: 'button',
        className: `ytp-button ytp-ai-sub-toggle-btn${config.enabled ? ' active' : ''}`,
        onpointerdown: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          setSubtitlesMasterEnabled(!config.enabled);
        },
      }, config.enabled ? '字幕:開' : '字幕:關');
      rightControls.insertBefore(playerToggleBtn, rightControls.firstChild);
    }

    if (!playerControlBtn || !playerControlBtn.isConnected) {
      playerControlBtn = el('button', {
        type: 'button',
        className: `ytp-button ytp-ai-sub-ctrl-btn${config.enabled ? ' active' : ''}`,
        title: '開啟 AI 雙語字幕設定',
        onpointerdown: (e) => e.stopPropagation(),
        onmousedown: (e) => e.stopPropagation(),
        onclick: (e) => {
          e.preventDefault();
          e.stopPropagation();
          openSettingsModal();
        },
      }, 'AI字幕');
      const anchor = playerToggleBtn && playerToggleBtn.parentElement === rightControls ? playerToggleBtn.nextSibling : rightControls.firstChild;
      rightControls.insertBefore(playerControlBtn, anchor);
    }

    syncToggleButtonsState();
  }

  function updateUiMeta() {
    ensureOverlayMounted();
    syncToggleButtonsState();
    if (!statusPill) return;
    if (!config.enabled || state.nonEnglishSkipped) {
      statusPill.classList.add('yt-sub-hidden');
      return;
    }

    const hasActiveSubtitles = state.sentences.length > 0 || state.tokens.length > 0;
    const importantMsg =
      state.statusText.startsWith('錯誤') ||
      state.statusText.startsWith('還沒設定') ||
      state.statusText.startsWith('無法自動抓取') ||
      state.statusText.startsWith('廣告播放中') ||
      state.statusText.startsWith('正在自動載入') ||
      state.statusText.startsWith('AI 回應未含');

    if (importantMsg) {
      statusPill.textContent = state.statusText;
      statusPill.classList.remove('yt-sub-hidden');
    } else if (!hasValidAiKey() && hasActiveSubtitles) {
      const p = getActiveProviderConfig();
      statusPill.textContent = `還沒設定 ${p.label || config.provider} 金鑰｜點這裡設定`;
      statusPill.classList.remove('yt-sub-hidden');
    } else {
      statusPill.classList.add('yt-sub-hidden');
    }
  }

  function getCurrentVideoTitle() {
    const pr = getPlayerResponse();
    const prTitle = pr?.videoDetails?.title;
    if (prTitle) return String(prTitle).trim();
    const rawTitle = (document.title || 'youtube-subtitles').replace(/\s*-\s*YouTube\s*$/i, '').trim();
    return rawTitle || state.videoId || 'youtube-subtitles';
  }

  function sanitizeFilename(name) {
    return (
      String(name || 'subtitles')
        .replace(/[\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'subtitles'
    );
  }

  function getTtsLangForActiveTrack(sampleText = '') {
    const lc = ((state.activeTrackKey || '').split('::')[0] || '').toLowerCase();
    const exactMap = {
      'en': 'en-US',
      'en-us': 'en-US',
      'en-gb': 'en-GB',
      'en-au': 'en-AU',
      'ja': 'ja-JP',
      'ko': 'ko-KR',
      'zh': 'zh-TW',
      'zh-tw': 'zh-TW',
      'zh-hant': 'zh-TW',
      'zh-hk': 'zh-HK',
      'zh-cn': 'zh-CN',
      'zh-hans': 'zh-CN',
      'es': 'es-ES',
      'es-419': 'es-MX',
      'fr': 'fr-FR',
      'de': 'de-DE',
      'it': 'it-IT',
      'pt': 'pt-BR',
      'pt-br': 'pt-BR',
      'pt-pt': 'pt-PT',
      'ru': 'ru-RU',
      'vi': 'vi-VN',
      'th': 'th-TH',
      'id': 'id-ID',
    };
    if (lc && exactMap[lc]) return exactMap[lc];
    if (lc) {
      const base = lc.split('-')[0];
      if (exactMap[base]) return exactMap[base];
      if (lc.includes('-')) {
        const [a, b] = lc.split('-');
        return `${a}-${b.toUpperCase()}`;
      }
      return lc;
    }
    if (/[\u3040-\u30ff]/.test(sampleText)) return 'ja-JP';
    if (/[\uac00-\ud7af]/.test(sampleText)) return 'ko-KR';
    if (/[\u4e00-\u9fff]/.test(sampleText)) return 'zh-TW';
    return 'en-US';
  }

  let ttsPlaySeq = 0;
  let ttsWatchdogTimer = null;
  let activeTtsAudio = null;
  let activeTtsBlobUrl = '';

  function stopTtsPlayback() {
    if (ttsWatchdogTimer) {
      clearTimeout(ttsWatchdogTimer);
      ttsWatchdogTimer = null;
    }
    if (activeTtsAudio) {
      try {
        activeTtsAudio.pause();
      } catch {}
      activeTtsAudio = null;
    }
    if (activeTtsBlobUrl) {
      try {
        URL.revokeObjectURL(activeTtsBlobUrl);
      } catch {}
      activeTtsBlobUrl = '';
    }
  }

  function toGoogleTtsLang(ttsLang) {
    const lower = String(ttsLang || 'en-US').toLowerCase();
    if (lower.startsWith('zh-tw') || lower.startsWith('zh-hant') || lower.startsWith('zh-hk')) return 'zh-TW';
    if (lower.startsWith('zh')) return 'zh-CN';
    return lower.split('-')[0] || 'en';
  }

  function playGoogleTtsFallback(spoken, ttsLang, mySeq, onStateChange) {
    if (mySeq !== ttsPlaySeq) return;
    if (typeof GM_xmlhttpRequest !== 'function') {
      if (onStateChange) onStateChange('error', '無法呼叫語音備援服務');
      return;
    }
    const gtLang = toGoogleTtsLang(ttsLang);
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(gtLang)}&q=${encodeURIComponent(spoken.slice(0, 180))}`;

    const playWithWebAudio = (arrayBuf) => {
      try {
        const Ctx = (pageWin && (pageWin.AudioContext || pageWin.webkitAudioContext)) ||
          (typeof AudioContext !== 'undefined' ? AudioContext : null);
        if (!Ctx) return false;
        const ctx = new Ctx();
        ctx.decodeAudioData(
          arrayBuf.slice(0),
          (decoded) => {
            if (mySeq !== ttsPlaySeq) {
              try { ctx.close(); } catch {}
              return;
            }
            const srcNode = ctx.createBufferSource();
            srcNode.buffer = decoded;
            srcNode.connect(ctx.destination);
            srcNode.onended = () => {
              try { ctx.close(); } catch {}
              if (mySeq === ttsPlaySeq && onStateChange) onStateChange('idle');
            };
            srcNode.start(0);
          },
          () => {
            try { ctx.close(); } catch {}
            if (mySeq === ttsPlaySeq && onStateChange) onStateChange('error', '音訊解碼失敗');
          }
        );
        return true;
      } catch {
        return false;
      }
    };

    GM_xmlhttpRequest({
      method: 'GET',
      url,
      responseType: 'arraybuffer',
      timeout: 8000,
      onload: (res) => {
        if (mySeq !== ttsPlaySeq) return;
        if (res.status >= 200 && res.status < 300 && res.response) {
          try {
            stopTtsPlayback();
            const buf = res.response;
            const blob = new Blob([buf], { type: 'audio/mpeg' });
            const blobUrl = URL.createObjectURL(blob);
            activeTtsBlobUrl = blobUrl;
            const AudioCtor = (pageWin && pageWin.Audio) || (typeof Audio !== 'undefined' ? Audio : null);
            const audio = AudioCtor ? new AudioCtor(blobUrl) : el('audio', { src: blobUrl });
            activeTtsAudio = audio;
            audio.onended = () => {
              if (mySeq === ttsPlaySeq) {
                stopTtsPlayback();
                if (onStateChange) onStateChange('idle');
              }
            };
            audio.onerror = () => {
              if (mySeq === ttsPlaySeq) {
                stopTtsPlayback();
                if (!playWithWebAudio(buf) && onStateChange) {
                  onStateChange('error', '瀏覽器無法播放 TTS 音訊');
                }
              }
            };
            const playPromise = audio.play();
            if (playPromise && typeof playPromise.catch === 'function') {
              playPromise.catch((err) => {
                if (mySeq === ttsPlaySeq) {
                  stopTtsPlayback();
                  if (!playWithWebAudio(buf) && onStateChange) {
                    onStateChange('error', `音訊播放受阻: ${err.message}`);
                  }
                }
              });
            }
          } catch (err) {
            if (!playWithWebAudio(res.response) && onStateChange) {
              onStateChange('error', `音訊建立失敗: ${err.message}`);
            }
          }
        } else {
          if (onStateChange) onStateChange('error', `發音服務 HTTP ${res.status}`);
        }
      },
      onerror: () => {
        if (mySeq === ttsPlaySeq && onStateChange) onStateChange('error', '發音連線失敗');
      },
      ontimeout: () => {
        if (mySeq === ttsPlaySeq && onStateChange) onStateChange('error', '發音請求逾時');
      },
    });
  }

  function speakWord(text, lang = '', onStateChange = null) {
    const spoken = String(text || '').trim();
    if (!spoken) return false;
    const ttsLang = lang || getTtsLangForActiveTrack(spoken);
    const mySeq = ++ttsPlaySeq;
    stopTtsPlayback();
    if (onStateChange) onStateChange('speaking');

    // 優先使用同一個 window realm 的 SpeechSynthesis，避免 Tampermonkey sandbox 跨環境 TypeError
    const candidates = [];
    try {
      if (pageWin && pageWin.speechSynthesis && typeof pageWin.SpeechSynthesisUtterance === 'function') {
        candidates.push({ synth: pageWin.speechSynthesis, Utter: pageWin.SpeechSynthesisUtterance });
      }
    } catch {}
    try {
      const w = typeof window !== 'undefined' ? window : globalThis;
      if (w && w.speechSynthesis && typeof w.SpeechSynthesisUtterance === 'function') {
        if (!candidates.some((c) => c.synth === w.speechSynthesis)) {
          candidates.push({ synth: w.speechSynthesis, Utter: w.SpeechSynthesisUtterance });
        }
      }
    } catch {}

    let started = false;
    for (const ctx of candidates) {
      try {
        const { synth, Utter } = ctx;
        const u = new Utter(spoken);
        u.lang = ttsLang;
        try {
          const voices = synth.getVoices ? synth.getVoices() : [];
          if (voices && voices.length > 0) {
            const targetLc = ttsLang.toLowerCase();
            const baseLc = targetLc.split('-')[0];
            const matched =
              voices.find((v) => v.lang && v.lang.toLowerCase() === targetLc) ||
              voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(baseLc));
            if (matched) u.voice = matched;
          }
        } catch {}

        // 保留強參照，避免 Chromium 過早 GC Utterance
        state.activeUtterance = u;
        let speechBegan = false;

        u.onstart = () => {
          speechBegan = true;
          if (mySeq === ttsPlaySeq && ttsWatchdogTimer) {
            clearTimeout(ttsWatchdogTimer);
            ttsWatchdogTimer = null;
          }
        };
        u.onend = () => {
          if (state.activeUtterance === u) state.activeUtterance = null;
          if (mySeq === ttsPlaySeq) {
            if (ttsWatchdogTimer) {
              clearTimeout(ttsWatchdogTimer);
              ttsWatchdogTimer = null;
            }
            if (onStateChange) onStateChange('idle');
          }
        };
        u.onerror = () => {
          if (state.activeUtterance === u) state.activeUtterance = null;
          if (mySeq !== ttsPlaySeq) return;
          if (ttsWatchdogTimer) {
            clearTimeout(ttsWatchdogTimer);
            ttsWatchdogTimer = null;
          }
          playGoogleTtsFallback(spoken, ttsLang, mySeq, onStateChange);
        };

        const dispatchSpeak = () => {
          if (mySeq !== ttsPlaySeq) return;
          try {
            if (synth.paused) synth.resume();
            synth.speak(u);
          } catch {
            playGoogleTtsFallback(spoken, ttsLang, mySeq, onStateChange);
          }
        };

        // Chrome 在 cancel() 同一個 tick 同步呼叫 speak() 易導致靜默丟失，僅在播放/排隊中才取消並延遲 60ms
        if (synth.speaking || synth.pending) {
          synth.cancel();
          setTimeout(dispatchSpeak, 60);
        } else {
          dispatchSpeak();
        }

        // 若系統 TTS 靜默無回應（750ms 內未觸發 onstart），自動切換線上 TTS 音訊備援
        ttsWatchdogTimer = setTimeout(() => {
          ttsWatchdogTimer = null;
          if (mySeq === ttsPlaySeq && !speechBegan) {
            try {
              if (synth.speaking || synth.pending) synth.cancel();
            } catch {}
            playGoogleTtsFallback(spoken, ttsLang, mySeq, onStateChange);
          }
        }, 750);

        started = true;
        break;
      } catch {}
    }

    if (!started) {
      playGoogleTtsFallback(spoken, ttsLang, mySeq, onStateChange);
    }
    return true;
  }

  function formatSrtTime(ms) {
    const totalMs = Math.max(0, Math.round(Number(ms) || 0));
    const hrs = Math.floor(totalMs / 3600000);
    const mins = Math.floor((totalMs % 3600000) / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const remMs = totalMs % 1000;
    const p2 = (n) => String(n).padStart(2, '0');
    const p3 = (n) => String(n).padStart(3, '0');
    return `${p2(hrs)}:${p2(mins)}:${p2(secs)},${p3(remMs)}`;
  }

  function formatBriefTime(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const p2 = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${p2(mins)}:${p2(secs)}` : `${p2(mins)}:${p2(secs)}`;
  }

  function triggerFileDownload(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: filename, style: { display: 'none' } });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function escapeCsvCell(val) {
    const s = String(val === null || val === undefined ? '' : val);
    if (/[",\r\n]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  function exportBilingualSrt() {
    if (!state.sentences || state.sentences.length === 0) return false;
    const offset = Number(config.offsetMs) || 0;
    const blocks = state.sentences.map((s, idx) => {
      const start = Math.max(0, s.startMs + offset);
      const end = Math.max(start + 200, s.endMs + offset);
      const lines = [`${idx + 1}`, `${formatSrtTime(start)} --> ${formatSrtTime(end)}`, s.src || ''];
      if (s.dst && s.dst !== s.src) {
        lines.push(s.dst);
      }
      return lines.join('\n');
    });
    const baseName = sanitizeFilename(getCurrentVideoTitle());
    triggerFileDownload(`${baseName}.bilingual.srt`, blocks.join('\n\n') + '\n');
    return true;
  }

  function exportBilingualTxt() {
    if (!state.sentences || state.sentences.length === 0) return false;
    const offset = Number(config.offsetMs) || 0;
    const title = getCurrentVideoTitle();
    const header = [
      title,
      state.videoId ? `https://www.youtube.com/watch?v=${state.videoId}` : '',
      '========================================',
    ]
      .filter(Boolean)
      .join('\n');

    const body = state.sentences
      .map((s) => {
        const ts = formatBriefTime(Math.max(0, s.startMs + offset));
        const lines = [`[${ts}] ${s.src || ''}`];
        if (s.dst && s.dst !== s.src) lines.push(`  ${s.dst}`);
        return lines.join('\n');
      })
      .join('\n\n');

    const baseName = sanitizeFilename(title);
    triggerFileDownload(`${baseName}.transcript.txt`, `${header}\n\n${body}\n`);
    return true;
  }

  function buildVocabId(word, sentence) {
    const baseWord = String(word || '').trim().toLowerCase();
    const sec = Math.max(0, Math.round((sentence?.startMs || 0) / 1000));
    return `${state.videoId || 'yt'}::${sec}::${baseWord}`;
  }

  async function exportVocabCsv() {
    const items = await idbGetAllFrom(VOCAB_STORE);
    if (!items || items.length === 0) return 0;
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const header = ['單字', '音標', '詞性', '釋義', '補充說明', '原文例句', '譯文例句', '來源影片', '時間戳連結'];
    const rows = [header.map(escapeCsvCell).join(',')];
    for (const item of items) {
      const link = item.videoId ? `https://www.youtube.com/watch?v=${item.videoId}&t=${item.timeSec || 0}s` : '';
      rows.push(
        [
          item.word || item.rawWord || '',
          item.phonetic || '',
          item.pos || '',
          item.meaning || '',
          item.note || '',
          item.sentenceSrc || '',
          item.sentenceDst || '',
          item.videoTitle || '',
          link,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    const content = '\uFEFF' + rows.join('\r\n') + '\r\n';
    triggerFileDownload(`youtube-vocab-${new Date().toISOString().slice(0, 10)}.csv`, content, 'text/csv;charset=utf-8');
    return items.length;
  }

  // 渲染原文拆詞 (支援點擊/懸停單字查詢)
  let hoverLookupTimer = null;
  function renderInteractiveSourceWords(container, sentence) {
    clearNode(container);
    const parts = sentence.src.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        container.appendChild(document.createTextNode(part));
        continue;
      }
      const cleanWord = part.replace(/^[^a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff]+|[^a-zA-Z0-9\u4e00-\u9fff\u3040-\u30ff'-]+$/g, '');
      if (!cleanWord) {
        container.appendChild(document.createTextNode(part));
        continue;
      }
      const span = el('span', {
        className: 'yt-sub-word',
        onclick: (e) => {
          e.stopPropagation();
          if (srcBox && srcBox.__justDraggedAt && Date.now() - srcBox.__justDraggedAt < 250) return;
          if (config.wordLookupOnClick) {
            showWordLookupPopup(cleanWord, sentence, span);
          }
        },
        onmouseenter: () => {
          if (!config.wordLookupOnHover) return;
          clearTimeout(hoverLookupTimer);
          hoverLookupTimer = setTimeout(() => {
            showWordLookupPopup(cleanWord, sentence, span);
          }, 360);
        },
        onmouseleave: () => {
          clearTimeout(hoverLookupTimer);
        },
      }, part);
      container.appendChild(span);
    }
  }

  function closeWordPopup(resumeIfAutoPaused = true) {
    stopTtsPlayback();
    if (wordPopup) wordPopup.classList.add('yt-sub-hidden');
    if (resumeIfAutoPaused && state.pausedByLookup) {
      state.pausedByLookup = false;
      const v = getVideoElement();
      if (v && v.paused) v.play().catch(() => {});
    }
  }

  let lookupReqSeq = 0;

  async function showWordLookupPopup(word, sentence, anchorSpan) {
    ensureModalHostMounted();
    if (!wordPopup) return;
    const mySeq = ++lookupReqSeq;

    const v = getVideoElement();
    if (config.autoPauseOnLookup && v && !v.paused) {
      v.pause();
      state.pausedByLookup = true;
    }

    const spanRect = anchorSpan.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popupWidth = Math.min(310, vw * 0.86);
    const left = Math.max(12, Math.min(vw - popupWidth - 12, spanRect.left - 30));
    const preferTop = spanRect.top - 185;
    const initialTop = preferTop > 12 ? preferTop : Math.min(vh - 190, spanRect.bottom + 10);

    wordPopup.style.left = `${left}px`;
    wordPopup.style.top = `${Math.max(12, initialTop)}px`;

    const vocabId = buildVocabId(word, sentence);
    let isSaved = false;
    let latestInfo = null;
    let didInitialPosition = false;

    const clampPopupPosition = () => {
      if (!wordPopup || wordPopup.classList.contains('yt-sub-hidden')) return;
      const rect = wordPopup.getBoundingClientRect();
      const popH = rect.height || 180;
      const popW = rect.width || popupWidth;
      const clampedLeft = Math.max(12, Math.min(window.innerWidth - popW - 12, left));
      let nextTop = parseFloat(wordPopup.style.top) || initialTop;
      if (!didInitialPosition) {
        didInitialPosition = true;
        nextTop = spanRect.top - Math.max(popH, 175) - 10;
        if (nextTop < 12) {
          nextTop = spanRect.bottom + 10;
        }
      }
      if (nextTop + popH > window.innerHeight - 12) {
        nextTop = window.innerHeight - popH - 12;
      }
      if (nextTop < 12) nextTop = 12;
      wordPopup.style.left = `${clampedLeft}px`;
      wordPopup.style.top = `${nextTop}px`;
    };

    clearNode(wordPopup);

    const titleEl = el('span', { className: 'yt-word-title' }, word);
    const phoneticEl = el('span', { className: 'yt-word-phonetic', style: { display: 'none' } });
    const ttsStatusEl = el('div', {
      className: 'yt-word-note yt-sub-hidden',
      style: { color: '#feb2b2', marginTop: '4px' },
    });

    const speakBtn = el('button', {
      type: 'button',
      className: 'yt-mini-btn',
      title: '發音',
      onclick: (e) => {
        e.stopPropagation();
        ttsStatusEl.classList.add('yt-sub-hidden');
        ttsStatusEl.textContent = '';
        const spokenWord = word || latestInfo?.word || '';
        speakWord(spokenWord, getTtsLangForActiveTrack(spokenWord), (status, detail) => {
          if (!speakBtn.isConnected) return;
          if (status === 'speaking') {
            speakBtn.textContent = '🔈';
            speakBtn.title = '發音中...';
          } else if (status === 'error') {
            speakBtn.textContent = '🔇';
            speakBtn.title = detail || '發音失敗';
            ttsStatusEl.textContent = detail || '語音播放失敗，請檢查瀏覽器語音設定';
            ttsStatusEl.classList.remove('yt-sub-hidden');
            setTimeout(() => {
              if (speakBtn.isConnected) {
                speakBtn.textContent = '🔊';
                speakBtn.title = '發音';
              }
            }, 2200);
          } else {
            speakBtn.textContent = '🔊';
            speakBtn.title = '發音';
          }
        });
      },
    }, '🔊');

    const saveBtnRef = el('button', {
      type: 'button',
      className: 'yt-mini-btn',
      title: '收藏至生字本',
      onclick: async (e) => {
        e.stopPropagation();
        if (isSaved) {
          await idbDeleteFrom(VOCAB_STORE, vocabId);
          isSaved = false;
        } else {
          await idbPutTo(VOCAB_STORE, {
            id: vocabId,
            word: latestInfo?.word || word,
            rawWord: word,
            phonetic: latestInfo?.phonetic || '',
            pos: latestInfo?.pos || '',
            meaning: latestInfo?.meaning || '',
            note: latestInfo?.note || '',
            sentenceSrc: sentence?.src || '',
            sentenceDst: sentence?.dst || '',
            videoId: state.videoId || '',
            videoTitle: getCurrentVideoTitle(),
            timeSec: Math.max(0, Math.floor((sentence?.startMs || 0) / 1000)),
            lang: (state.activeTrackKey || '').split('::')[0] || '',
            createdAt: Date.now(),
          });
          isSaved = true;
        }
        refreshSaveBtn();
      },
    }, '☆ 收藏');

    const refreshSaveBtn = () => {
      saveBtnRef.textContent = isSaved ? '★ 已收藏' : '☆ 收藏';
      saveBtnRef.classList.toggle('saved', isSaved);
    };

    const closeBtn = el('button', {
      type: 'button',
      className: 'yt-mini-btn',
      onclick: (e) => {
        e.stopPropagation();
        closeWordPopup(true);
      },
    }, '✕');

    const header = el('div', { className: 'yt-word-popup-header' }, [
      el('div', null, [titleEl, phoneticEl]),
      el('div', { className: 'yt-word-actions' }, [speakBtn, saveBtnRef, closeBtn]),
    ]);
    const bodyWrap = el('div');

    wordPopup.appendChild(header);
    wordPopup.appendChild(ttsStatusEl);
    wordPopup.appendChild(bodyWrap);

    const renderBody = (loading, info, errMsg) => {
      latestInfo = info || latestInfo;
      titleEl.textContent = info?.word || word;
      if (info?.phonetic) {
        phoneticEl.textContent = info.phonetic;
        phoneticEl.style.display = '';
      } else {
        phoneticEl.textContent = '';
        phoneticEl.style.display = 'none';
      }

      clearNode(bodyWrap);
      if (loading) {
        bodyWrap.appendChild(el('div', { className: 'yt-word-note' }, '查詢字義中...'));
      } else if (errMsg) {
        bodyWrap.appendChild(el('div', { style: { color: '#feb2b2' } }, errMsg));
      } else if (info) {
        bodyWrap.appendChild(
          el('div', { className: 'yt-word-meaning' }, [
            info.pos ? el('span', { className: 'yt-word-pos' }, info.pos) : null,
            info.meaning || '',
          ])
        );
        if (info.note) {
          bodyWrap.appendChild(el('div', { className: 'yt-word-note' }, info.note));
        }
      }

      if (sentence.dst) {
        bodyWrap.appendChild(el('div', { className: 'yt-word-full-trans' }, `整句意思：${sentence.dst}`));
      }

      requestAnimationFrame(clampPopupPosition);
    };

    wordPopup.classList.remove('yt-sub-hidden');
    renderBody(true, null, null);

    idbGetFrom(VOCAB_STORE, vocabId).then((existing) => {
      if (mySeq !== lookupReqSeq) return;
      isSaved = !!existing;
      refreshSaveBtn();
    });

    try {
      const info = await lookupWordInContext(word, sentence.src, sentence.dst);
      if (mySeq !== lookupReqSeq) return;
      renderBody(false, info, null);
    } catch (err) {
      if (mySeq !== lookupReqSeq) return;
      renderBody(false, null, `查不到這個字：${err.message}`);
    }
  }

  function findActiveSentence(currentMs) {
    const list = state.sentences;
    if (!list || list.length === 0) return null;
    let lo = 0;
    let hi = list.length - 1;
    let candidate = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].startMs <= currentMs) {
        candidate = list[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate && currentMs <= candidate.endMs + 250) {
      return candidate;
    }
    return null;
  }

  function renderCurrentSubtitle(force = false) {
    if (!config.enabled) {
      if (srcBox) srcBox.classList.add('yt-sub-hidden');
      if (dstBox) dstBox.classList.add('yt-sub-hidden');
      return;
    }

    ensureOverlayMounted();
    const player = getPlayerElement();
    const video = getVideoElement();
    if (!video || !srcBox || !dstBox) return;

    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
      srcBox.classList.add('yt-sub-hidden');
      dstBox.classList.add('yt-sub-hidden');
      state.activeSentenceId = 'AD_SHOWING';
      return;
    }

    const currentMs = video.currentTime * 1000 - (Number(config.offsetMs) || 0);
    const active = findActiveSentence(currentMs);
    const activeKey = active ? `${active.id}::${active.src}::${active.dst}` : 'NONE';

    if (!force && activeKey === state.activeSentenceId) {
      // 僅需確保 peek 狀態即時生效
      updateDstVisibility(active);
      return;
    }
    state.activeSentenceId = activeKey;

    if (!active) {
      srcBox.classList.add('yt-sub-hidden');
      dstBox.classList.add('yt-sub-hidden');
      return;
    }

    if (config.srcStyle.show && active.src) {
      renderInteractiveSourceWords(srcTextWrap, active);
      srcBox.classList.remove('yt-sub-hidden');
      applyBoxStyles();
    } else {
      srcBox.classList.add('yt-sub-hidden');
    }

    updateDstVisibility(active);
  }

  function updateDstVisibility(active) {
    if (!dstBox || !dstTextWrap) return;
    if (!active || !config.dstStyle.show || !active.dst) {
      dstBox.classList.add('yt-sub-hidden');
      return;
    }
    const mode = config.transMode;
    if (mode === 'hidden' && !state.peeking) {
      dstBox.classList.add('yt-sub-hidden');
      return;
    }
    if (dstTextWrap.textContent !== active.dst) {
      dstTextWrap.textContent = active.dst;
    }
    dstBox.classList.remove('yt-sub-hidden');
    applyBoxStyles();
  }

  // =========================================================================
  // 9. 設定面板 UI (獨立掛載於最頂層 modalHost，確保不被播放器控制列遮擋穿透)
  // =========================================================================
  function closeSettingsModal() {
    if (!settingsModal) return;
    if (typeof settingsModal.__cleanup === 'function') {
      settingsModal.__cleanup();
    }
    settingsModal.remove();
    settingsModal = null;
  }

  function openSettingsModal() {
    ensureModalHostMounted();
    if (!modalShadowRoot) return;
    if (settingsModal) {
      closeSettingsModal();
      return;
    }

    const noPwMgrAttrs = {
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
      'data-bwignore': 'true',
      'data-1p-ignore': 'true',
      'data-lpignore': 'true',
      'data-protonpass-ignore': 'true',
      'data-form-type': 'other',
    };

    const draft = deepMerge({}, config);
    const backdrop = el('div', {
      className: 'yt-settings-backdrop',
      onpointerdown: (e) => {
        if (e.target === backdrop) e.stopPropagation();
      },
      onmousedown: (e) => {
        if (e.target === backdrop) e.stopPropagation();
      },
      onclick: (e) => {
        e.stopPropagation();
        if (e.target === backdrop) {
          closeSettingsModal();
        }
      },
    });

    const panel = el('div', {
      className: 'yt-settings-panel',
      onpointerdown: (e) => e.stopPropagation(),
      onmousedown: (e) => e.stopPropagation(),
      onmouseup: (e) => e.stopPropagation(),
      onclick: (e) => e.stopPropagation(),
      onwheel: (e) => e.stopPropagation(),
    });

    // Header (固定頂部)
    panel.appendChild(
      el('div', { className: 'yt-set-header' }, [
        el('div', { className: 'yt-set-title' }, 'YouTube AI 雙語字幕設定'),
        el('button', {
          type: 'button',
          className: 'yt-btn yt-btn-sec',
          onclick: (e) => {
            e.stopPropagation();
            closeSettingsModal();
          },
        }, '關閉'),
      ])
    );

    const body = el('div', { className: 'yt-set-body' });

    // 僅在尚未設定金鑰時顯示精簡提示
    if (!hasValidAiKey()) {
      body.appendChild(
        el('div', {
          style: {
            background: 'rgba(234, 179, 8, 0.14)',
            border: '1px solid rgba(234, 179, 8, 0.4)',
            color: '#fef08a',
            borderRadius: '0',
            padding: '8px 12px',
            marginBottom: '12px',
            fontSize: '12.5px',
          },
        }, '尚未設定金鑰，可填入 API Key 或改選 Google 翻譯')
      );
    }

    // 1. 翻譯引擎
    const BUILTIN_PROVIDER_LABELS = {
      google: 'Google 翻譯（免金鑰）',
      openai: 'OpenAI',
      groq: 'Groq',
      ollama: 'Ollama（本地）',
    };

    const providerSelect = el('select', { className: 'yt-select', style: { flex: '1', minWidth: '0' }, ...noPwMgrAttrs });
    const wordProviderSelect = el('select', {
      className: 'yt-select',
      style: { width: '100%' },
      title: '可與句子使用不同引擎（各引擎的網址/金鑰/模型請從上方「句子引擎」切換編輯）',
      ...noPwMgrAttrs,
    });

    const formatProviderOptionLabel = (key, p) => {
      if (BUILTIN_PROVIDER_LABELS[key]) return BUILTIN_PROVIDER_LABELS[key];
      const name = String(p?.label || '').trim() || (key === 'custom' ? '自訂相容服務' : key);
      return name.includes('自訂') ? name : `${name}（自訂）`;
    };

    const rebuildProviderSelect = () => {
      clearNode(providerSelect);
      clearNode(wordProviderSelect);
      wordProviderSelect.appendChild(el('option', { value: 'same' }, '跟隨句子引擎'));
      for (const [key, p] of getProviderEntries(draft.providers)) {
        const optLabel = formatProviderOptionLabel(key, p);
        providerSelect.appendChild(el('option', { value: key }, optLabel));
        wordProviderSelect.appendChild(el('option', { value: key }, optLabel));
      }
      if (!draft.providers[draft.provider]) {
        draft.provider = 'openai';
      }
      providerSelect.value = draft.provider;
      if (!draft.wordProvider || (draft.wordProvider !== 'same' && !draft.providers[draft.wordProvider])) {
        draft.wordProvider = 'same';
      }
      wordProviderSelect.value = draft.wordProvider;
    };

    wordProviderSelect.addEventListener('change', () => {
      draft.wordProvider = wordProviderSelect.value || 'same';
    });

    const profileNameInput = el('input', {
      className: 'yt-input',
      type: 'text',
      placeholder: '如：DeepSeek',
      ...noPwMgrAttrs,
    });
    const endpointInput = el('input', {
      className: 'yt-input',
      type: 'text',
      placeholder: 'API 網址（只填網域/路徑會自動補全）',
      ...noPwMgrAttrs,
    });
    // 不使用 type="password"，改以 CSS -webkit-text-security 遮蔽並加註 data-bwignore，防止 Bitwarden 誤判成 Google 登入密碼彈出更新提示
    let keyRevealed = false;
    const apiKeyInput = el('input', {
      className: 'yt-input yt-input-secret',
      type: 'text',
      name: 'yt-ai-sub-token-field',
      placeholder: 'API Key（本地/免金鑰服務可留空）',
      ...noPwMgrAttrs,
    });
    const toggleKeyRevealBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      style: { flexShrink: '0', padding: '6px 10px' },
      onclick: () => {
        keyRevealed = !keyRevealed;
        apiKeyInput.classList.toggle('yt-input-secret', !keyRevealed);
        toggleKeyRevealBtn.textContent = keyRevealed ? '隱藏' : '顯示';
      },
    }, '顯示');
    const apiKeyRowWrap = el('div', { style: { display: 'flex', gap: '6px', width: '100%' } }, [
      apiKeyInput,
      toggleKeyRevealBtn,
    ]);

    backdrop.__cleanup = () => {
      apiKeyInput.value = '';
    };

    const fetchedModelsByProvider = new Map();
    const apiStatusEl = el('div', {
      style: {
        fontSize: '12px',
        color: '#a8d1ff',
        lineHeight: '1.4',
        wordBreak: 'break-word',
        flex: '1',
        minWidth: '0',
      },
    });
    const setApiStatus = (msg, isError = false) => {
      apiStatusEl.textContent = msg || '';
      apiStatusEl.style.color = isError ? '#ff7875' : '#b7eb8f';
    };

    const modelInput = el('input', {
      className: 'yt-input',
      type: 'text',
      placeholder: '如：gpt-4o-mini',
      style: { flex: '1', minWidth: '0' },
      ...noPwMgrAttrs,
    });
    const modelSelect = el('select', {
      className: 'yt-select',
      style: { width: '100%' },
      ...noPwMgrAttrs,
    });
    const modelSelectRow = el('div', { className: 'yt-set-row yt-sub-hidden' }, [
      el('span', { className: 'yt-set-label' }, '選擇模型'),
      modelSelect,
    ]);

    const renderFetchedModelOptions = (provKey) => {
      const models = fetchedModelsByProvider.get(provKey) || [];
      clearNode(modelSelect);
      if (!models.length) {
        modelSelectRow.classList.add('yt-sub-hidden');
        return;
      }
      modelSelect.appendChild(el('option', { value: '' }, `請選擇模型（共 ${models.length} 個）`));
      for (const id of models) {
        modelSelect.appendChild(el('option', { value: id }, id));
      }
      if (models.includes(modelInput.value.trim())) {
        modelSelect.value = modelInput.value.trim();
      }
      modelSelectRow.classList.remove('yt-sub-hidden');
    };

    modelSelect.addEventListener('change', () => {
      const picked = modelSelect.value;
      if (!picked) return;
      modelInput.value = picked;
      const p = draft.providers[draft.provider];
      if (p) p.model = picked;
    });

    const applyEndpointAutocomplete = () => {
      if (draft.provider === 'google') return '';
      const raw = endpointInput.value.trim();
      if (!raw) return '';
      const normalized = normalizeChatEndpoint(raw);
      if (normalized && normalized !== endpointInput.value.trim()) {
        endpointInput.value = normalized;
      }
      return normalized;
    };

    endpointInput.addEventListener('blur', () => {
      const before = endpointInput.value.trim();
      const after = applyEndpointAutocomplete();
      if (after && after !== before) {
        setApiStatus(`已自動補全網址：${after}`, false);
      }
    });

    const fetchModelsBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      style: { flexShrink: '0', padding: '6px 10px' },
      onclick: async () => {
        const provKey = draft.provider;
        if (provKey === 'google') return;
        const normalized = applyEndpointAutocomplete();
        if (!normalized) {
          setApiStatus('請先填寫 API 連線網址', true);
          endpointInput.focus();
          return;
        }
        saveCurrentProviderFields();
        const apiKey = apiKeyInput.value.trim();
        fetchModelsBtn.disabled = true;
        fetchModelsBtn.textContent = '拉取中...';
        setApiStatus('正在拉取模型清單...', false);
        apiStatusEl.style.color = '#a8d1ff';
        try {
          const { models } = await fetchProviderModels(normalized, apiKey);
          if (!models.length) {
            fetchedModelsByProvider.delete(provKey);
            renderFetchedModelOptions(provKey);
            setApiStatus('已連線，但回傳的模型清單是空的', true);
          } else {
            fetchedModelsByProvider.set(provKey, models);
            renderFetchedModelOptions(provKey);
            if (!modelInput.value.trim()) {
              modelInput.value = models[0];
              modelSelect.value = models[0];
              if (draft.providers[provKey]) draft.providers[provKey].model = models[0];
            }
            setApiStatus(`已載入 ${models.length} 個模型`, false);
          }
        } catch (err) {
          setApiStatus(err?.message || '拉取模型清單失敗', true);
        } finally {
          fetchModelsBtn.disabled = false;
          fetchModelsBtn.textContent = '拉取模型';
        }
      },
    }, '拉取模型');

    const testApiBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      style: { flexShrink: '0', padding: '6px 12px' },
      onclick: async () => {
        if (draft.provider === 'google') return;
        const normalized = applyEndpointAutocomplete();
        saveCurrentProviderFields();
        if (!normalized) {
          setApiStatus('請先填寫 API 連線網址', true);
          endpointInput.focus();
          return;
        }
        const model = modelInput.value.trim();
        if (!model) {
          setApiStatus('請先填寫或拉取選擇模型', true);
          modelInput.focus();
          return;
        }
        const apiKey = apiKeyInput.value.trim();
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        testApiBtn.disabled = true;
        testApiBtn.textContent = '測試中...';
        setApiStatus('正在測試 API 連線...', false);
        apiStatusEl.style.color = '#a8d1ff';
        const t0 = Date.now();
        try {
          const data = await gmFetchJson(
            normalized,
            headers,
            {
              model,
              messages: [{ role: 'user', content: 'Reply OK' }],
              temperature: 0,
              max_tokens: 8,
            },
            { timeoutMs: 15000 }
          );
          const reply = String(data?.choices?.[0]?.message?.content ?? data?.message?.content ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40);
          const ms = Date.now() - t0;
          setApiStatus(`連線成功（${ms} ms）${reply ? `：${reply}` : ''}`, false);
        } catch (err) {
          setApiStatus(err?.message || 'API 測試失敗', true);
        } finally {
          testApiBtn.disabled = false;
          testApiBtn.textContent = '測試 API';
        }
      },
    }, '測試 API');

    const targetLangInput = el('input', {
      className: 'yt-input',
      type: 'text',
      placeholder: '繁體中文',
      value: draft.targetLang,
      ...noPwMgrAttrs,
    });

    const profileNameRow = el('div', { className: 'yt-set-row' }, [
      el('span', { className: 'yt-set-label' }, '設定檔名稱'),
      profileNameInput,
    ]);
    const endpointRow = el('div', { className: 'yt-set-row' }, [
      el('span', { className: 'yt-set-label' }, '連線網址'),
      endpointInput,
    ]);
    const apiKeyRow = el('div', { className: 'yt-set-row' }, [
      el('span', { className: 'yt-set-label' }, 'API 金鑰'),
      apiKeyRowWrap,
    ]);
    const modelRow = el('div', { className: 'yt-set-row' }, [
      el('span', { className: 'yt-set-label' }, '模型'),
      el('div', { style: { display: 'flex', gap: '6px', width: '100%' } }, [
        modelInput,
        fetchModelsBtn,
      ]),
    ]);
    const testApiRow = el('div', { className: 'yt-set-row' }, [
      el('span', { className: 'yt-set-label' }, '連線測試'),
      el('div', { style: { display: 'flex', gap: '8px', width: '100%', alignItems: 'center' } }, [
        testApiBtn,
        apiStatusEl,
      ]),
    ]);

    const addCustomProfileBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      style: { flexShrink: '0', padding: '6px 10px' },
      onclick: () => {
        saveCurrentProviderFields();
        const newKey = createCustomProfileKey(draft.providers);
        const existingCustomCount = Object.keys(draft.providers).filter((k) => isCustomProviderKey(k)).length;
        draft.providers[newKey] = {
          label: `自訂相容服務 ${existingCustomCount + 1}`,
          endpoint: '',
          apiKey: '',
          model: '',
        };
        draft.provider = newKey;
        rebuildProviderSelect();
        syncProviderFields();
        profileNameInput.focus();
        profileNameInput.select();
      },
    }, '新增');

    const deleteCustomProfileBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-danger yt-sub-hidden',
      style: { flexShrink: '0', padding: '6px 10px' },
      onclick: () => {
        const curKey = draft.provider;
        if (!/^custom_/.test(String(curKey || ''))) return;
        delete draft.providers[curKey];
        fetchedModelsByProvider.delete(curKey);
        draft.provider = 'custom';
        if (draft.wordProvider === curKey) {
          draft.wordProvider = 'same';
        }
        rebuildProviderSelect();
        syncProviderFields();
      },
    }, '刪除');

    const syncProviderFields = () => {
      const provKey = providerSelect.value;
      const p = draft.providers[provKey] || {};
      const isGoogle = provKey === 'google';
      const isCustom = isCustomProviderKey(provKey);
      const isDeletableCustom = /^custom_/.test(String(provKey || ''));

      profileNameInput.value = p.label || '自訂相容服務';
      endpointInput.value = p.endpoint || '';
      endpointInput.placeholder = isCustom ? 'https://.../v1/chat/completions（可只填前綴）' : 'API 網址';
      apiKeyInput.value = p.apiKey || '';
      modelInput.value = p.model || '';
      setApiStatus('', false);

      profileNameRow.classList.toggle('yt-sub-hidden', !isCustom);
      deleteCustomProfileBtn.classList.toggle('yt-sub-hidden', !isDeletableCustom);
      endpointRow.classList.toggle('yt-sub-hidden', isGoogle);
      apiKeyRow.classList.toggle('yt-sub-hidden', isGoogle);
      modelRow.classList.toggle('yt-sub-hidden', isGoogle);
      testApiRow.classList.toggle('yt-sub-hidden', isGoogle);
      if (isGoogle) {
        modelSelectRow.classList.add('yt-sub-hidden');
      } else {
        renderFetchedModelOptions(provKey);
      }
    };
    const saveCurrentProviderFields = () => {
      const provKey = draft.provider;
      const p = draft.providers[provKey];
      if (!p) return;
      if (isCustomProviderKey(provKey)) {
        p.label = profileNameInput.value.trim() || '自訂相容服務';
      }
      const rawEndpoint = endpointInput.value.trim();
      p.endpoint = provKey === 'google' ? rawEndpoint : (rawEndpoint ? normalizeChatEndpoint(rawEndpoint) : '');
      if (provKey !== 'google' && p.endpoint && p.endpoint !== rawEndpoint) {
        endpointInput.value = p.endpoint;
      }
      p.apiKey = apiKeyInput.value.trim();
      p.model = modelInput.value.trim();
    };

    profileNameInput.addEventListener('input', () => {
      const provKey = draft.provider;
      const p = draft.providers[provKey];
      if (!p || !isCustomProviderKey(provKey)) return;
      p.label = profileNameInput.value.trim() || '自訂相容服務';
      const optLabel = formatProviderOptionLabel(provKey, p);
      const opt = Array.from(providerSelect.options).find((o) => o.value === provKey);
      if (opt) opt.textContent = optLabel;
      const wOpt = Array.from(wordProviderSelect.options).find((o) => o.value === provKey);
      if (wOpt) wOpt.textContent = optLabel;
    });

    rebuildProviderSelect();
    syncProviderFields();

    providerSelect.addEventListener('change', () => {
      saveCurrentProviderFields();
      draft.provider = providerSelect.value;
      syncProviderFields();
    });

    body.appendChild(
      el('div', { className: 'yt-set-section' }, [
        el('div', { className: 'yt-set-sec-title' }, '1. 翻譯引擎'),
        el('div', { className: 'yt-set-row' }, [
          el('span', { className: 'yt-set-label' }, '句子引擎'),
          el('div', { style: { display: 'flex', gap: '6px', width: '100%', alignItems: 'center' } }, [
            providerSelect,
            addCustomProfileBtn,
            deleteCustomProfileBtn,
          ]),
        ]),
        profileNameRow,
        endpointRow,
        apiKeyRow,
        modelRow,
        modelSelectRow,
        testApiRow,
        el('div', { className: 'yt-set-row' }, [
          el('span', { className: 'yt-set-label' }, '單字引擎'),
          wordProviderSelect,
        ]),
        el('div', { className: 'yt-set-row' }, [
          el('span', { className: 'yt-set-label' }, '翻譯成'),
          targetLangInput,
        ]),
      ])
    );

    // 2. 字幕外觀與位置
    const onShortsPage = isShortsPage();
    const createBgSelect = (val) => {
      const num = Number(val);
      const sel = el('select', { className: 'yt-select' }, [
        el('option', { value: '0.75' }, '深'),
        el('option', { value: '0.55' }, '中'),
        el('option', { value: '0' }, '無'),
      ]);
      sel.value = num <= 0.1 ? '0' : num < 0.65 ? '0.55' : '0.75';
      return sel;
    };

    const autoScaleFontChk = el('input', { type: 'checkbox', checked: draft.autoScaleFont !== false });
    const srcShowChk = el('input', { type: 'checkbox', checked: draft.srcStyle.show });
    const srcSizeInput = el('input', {
      className: 'yt-input',
      type: 'number',
      min: onShortsPage ? 10 : 12,
      max: onShortsPage ? 48 : 56,
      value: onShortsPage ? (draft.srcStyle.shortsFontSize ?? 16) : draft.srcStyle.fontSize,
      ...noPwMgrAttrs,
    });
    const srcColorInput = el('input', { type: 'color', value: draft.srcStyle.color });
    const srcBgSelect = createBgSelect(draft.srcStyle.bgOpacity);

    const dstShowChk = el('input', { type: 'checkbox', checked: draft.dstStyle.show });
    const dstSizeInput = el('input', {
      className: 'yt-input',
      type: 'number',
      min: onShortsPage ? 10 : 12,
      max: onShortsPage ? 48 : 56,
      value: onShortsPage ? (draft.dstStyle.shortsFontSize ?? 14) : draft.dstStyle.fontSize,
      ...noPwMgrAttrs,
    });
    const dstColorInput = el('input', { type: 'color', value: draft.dstStyle.color });
    const dstBgSelect = createBgSelect(draft.dstStyle.bgOpacity);

    const sizeLabel = onShortsPage ? 'Shorts 字級' : '字級';

    const swapPosBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      onclick: () => {
        const sx = draft.srcStyle.xPct;
        const sy = draft.srcStyle.yPct;
        draft.srcStyle.xPct = draft.dstStyle.xPct;
        draft.srcStyle.yPct = draft.dstStyle.yPct;
        draft.dstStyle.xPct = sx;
        draft.dstStyle.yPct = sy;
        config.srcStyle.xPct = draft.srcStyle.xPct;
        config.srcStyle.yPct = draft.srcStyle.yPct;
        config.dstStyle.xPct = draft.dstStyle.xPct;
        config.dstStyle.yPct = draft.dstStyle.yPct;
        applyBoxStyles();
      },
    }, '上下互換');

    const resetPosBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      onclick: () => {
        draft.srcStyle.xPct = DEFAULT_CONFIG.srcStyle.xPct;
        draft.srcStyle.yPct = DEFAULT_CONFIG.srcStyle.yPct;
        draft.dstStyle.xPct = DEFAULT_CONFIG.dstStyle.xPct;
        draft.dstStyle.yPct = DEFAULT_CONFIG.dstStyle.yPct;
        config.srcStyle.xPct = draft.srcStyle.xPct;
        config.srcStyle.yPct = draft.srcStyle.yPct;
        config.dstStyle.xPct = draft.dstStyle.xPct;
        config.dstStyle.yPct = draft.dstStyle.yPct;
        applyBoxStyles();
      },
    }, '重設位置');

    body.appendChild(
      el('div', { className: 'yt-set-section' }, [
        el('div', { className: 'yt-set-sec-title' }, '2. 字幕外觀與位置'),
        el('div', { className: 'yt-set-row' }, [
          el('label', null, [autoScaleFontChk, ' 自動縮放字體']),
        ]),
        el('div', { className: 'yt-grid-2' }, [
          el('div', null, [
            el('div', { style: { fontWeight: 600, marginBottom: '6px' } }, [srcShowChk, ' 顯示原文']),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, sizeLabel), srcSizeInput]),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, '文字顏色'), srcColorInput]),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, '底色'), srcBgSelect]),
          ]),
          el('div', null, [
            el('div', { style: { fontWeight: 600, marginBottom: '6px' } }, [dstShowChk, ' 顯示譯文']),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, sizeLabel), dstSizeInput]),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, '文字顏色'), dstColorInput]),
            el('div', { className: 'yt-set-row' }, [el('span', { className: 'yt-set-label' }, '底色'), dstBgSelect]),
          ]),
        ]),
        el('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, [swapPosBtn, resetPosBtn]),
      ])
    );

    // 3. 字幕
    const trackSelect = el('select', { className: 'yt-select' });
    if (state.captionTracks.length === 0) {
      trackSelect.appendChild(el('option', { value: '' }, '未偵測到字幕'));
    } else {
      for (const t of state.captionTracks) {
        const key = `${t.languageCode}::${t.kind || 'manual'}`;
        const label = `${t.name?.simpleText || t.languageCode} (${t.kind === 'asr' ? '自動' : '人工'})`;
        trackSelect.appendChild(el('option', { value: key }, label));
      }
      if (state.activeTrackKey) trackSelect.value = state.activeTrackKey;
    }

    const trackStatusHintEl = el('div', { className: 'yt-hint', style: { marginBottom: '8px' } }, `狀態：${state.statusText}`);

    const switchTrackBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      style: { flexShrink: '0' },
      onclick: async () => {
        const key = trackSelect.value;
        if (!key) return;
        const [lc, kd] = key.split('::');
        const tr = state.captionTracks.find((x) => x.languageCode === lc && (x.kind || 'manual') === kd);
        if (!tr) return;
        state.userManualTrack = true;
        state.nonEnglishSkipped = false;
        abortActiveTranslation();
        state.rawPayloadHash = '';
        state.sentences = [];
        state.tokens = [];
        state.asrCovered = [];
        trackStatusHintEl.textContent = '狀態：切換中...';
        const ok = await fetchTrackWithFallback(state.videoId, tr);
        if (!ok) {
          triggerNativeCaptionsSilently(tr, state.videoId);
        } else {
          trackStatusHintEl.textContent = `狀態：${state.statusText}`;
        }
      },
    }, '套用');

    const clearCacheBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-danger',
      style: { flexShrink: '0' },
      onclick: async () => {
        if (!state.videoId || !state.activeTrackKey) return;
        await idbDelete(getCacheKey(state.videoId, state.activeTrackKey));
        state.rawPayloadHash = '';
        state.sentences = [];
        state.asrCovered = [];
        closeSettingsModal();
        tryInitVideoCaptions();
      },
    }, '重抓重譯');

    body.appendChild(
      el('div', { className: 'yt-set-section' }, [
        el('div', { className: 'yt-set-sec-title' }, '3. 字幕'),
        trackStatusHintEl,
        el('div', { className: 'yt-set-row' }, [trackSelect, switchTrackBtn, clearCacheBtn]),
      ])
    );

    // 4. 匯出
    const actionStatusEl = el('div', { className: 'yt-hint', style: { marginTop: '6px' } });
    const exportSrtBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      onclick: () => {
        if (exportBilingualSrt()) {
          actionStatusEl.textContent = '已下載 .srt';
          actionStatusEl.style.color = '#68d391';
        } else {
          actionStatusEl.textContent = '尚無可下載字幕';
          actionStatusEl.style.color = '#feb2b2';
        }
      },
    }, '.srt');

    const exportTxtBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      onclick: () => {
        if (exportBilingualTxt()) {
          actionStatusEl.textContent = '已下載 .txt';
          actionStatusEl.style.color = '#68d391';
        } else {
          actionStatusEl.textContent = '尚無可下載字幕';
          actionStatusEl.style.color = '#feb2b2';
        }
      },
    }, '.txt');

    const vocabCountEl = el('span', { className: 'yt-set-label' }, '生字本（讀取中...）');
    idbGetAllFrom(VOCAB_STORE).then((list) => {
      vocabCountEl.textContent = `生字本（${list.length}）`;
    });

    const exportVocabBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-sec',
      onclick: async () => {
        const count = await exportVocabCsv();
        if (count > 0) {
          actionStatusEl.textContent = `已匯出 ${count} 字`;
          actionStatusEl.style.color = '#68d391';
        } else {
          actionStatusEl.textContent = '生字本為空';
          actionStatusEl.style.color = '#9ecbff';
        }
      },
    }, '匯出 CSV');

    let confirmClearVocab = false;
    const clearVocabBtn = el('button', {
      type: 'button',
      className: 'yt-btn yt-btn-danger',
      onclick: async () => {
        if (!confirmClearVocab) {
          confirmClearVocab = true;
          clearVocabBtn.textContent = '再點一次確認';
          setTimeout(() => {
            confirmClearVocab = false;
            if (clearVocabBtn.isConnected) clearVocabBtn.textContent = '清空';
          }, 3500);
          return;
        }
        await idbClearStore(VOCAB_STORE);
        confirmClearVocab = false;
        clearVocabBtn.textContent = '清空';
        vocabCountEl.textContent = '生字本（0）';
        actionStatusEl.textContent = '已清空生字本';
        actionStatusEl.style.color = '#9ecbff';
      },
    }, '清空');

    body.appendChild(
      el('div', { className: 'yt-set-section' }, [
        el('div', { className: 'yt-set-sec-title' }, '4. 匯出'),
        el('div', { className: 'yt-set-row', style: { flexWrap: 'wrap' } }, [
          el('span', { className: 'yt-set-label' }, '字幕下載'),
          el('div', { style: { display: 'flex', gap: '8px' } }, [exportSrtBtn, exportTxtBtn]),
        ]),
        el('div', { className: 'yt-set-row', style: { flexWrap: 'wrap' } }, [
          vocabCountEl,
          el('div', { style: { display: 'flex', gap: '8px' } }, [exportVocabBtn, clearVocabBtn]),
        ]),
        actionStatusEl,
      ])
    );

    // 固定底部儲存按鈕
    const saveBtn = el('button', {
      type: 'button',
      className: 'yt-btn',
      style: { width: '100%', padding: '10px', fontSize: '14px' },
      onclick: (e) => {
        e.stopPropagation();
        saveCurrentProviderFields();
        const prevProvider = config.provider;
        const prevLang = config.targetLang;
        const prevPrompt = (config.customPrompt || '').trim();
        const prevPrefLangs = (config.preferredSourceLangs || []).join(',');
        const prevEnglishOnly = config.englishOnly !== false;

        draft.wordProvider = wordProviderSelect.value || 'same';
        draft.targetLang = targetLangInput.value.trim() || '繁體中文';

        draft.autoScaleFont = autoScaleFontChk.checked;
        draft.srcStyle.show = srcShowChk.checked;
        if (onShortsPage) {
          draft.srcStyle.shortsFontSize = Math.max(10, Math.min(48, Number(srcSizeInput.value) || 16));
        } else {
          draft.srcStyle.fontSize = Math.max(12, Math.min(56, Number(srcSizeInput.value) || 22));
        }
        draft.srcStyle.color = srcColorInput.value;
        draft.srcStyle.bgOpacity = parseFloat(srcBgSelect.value);

        draft.dstStyle.show = dstShowChk.checked;
        if (onShortsPage) {
          draft.dstStyle.shortsFontSize = Math.max(10, Math.min(48, Number(dstSizeInput.value) || 14));
        } else {
          draft.dstStyle.fontSize = Math.max(12, Math.min(56, Number(dstSizeInput.value) || 19));
        }
        draft.dstStyle.color = dstColorInput.value;
        draft.dstStyle.bgOpacity = parseFloat(dstBgSelect.value);

        config = deepMerge({}, draft);
        saveConfig(config);
        if (!config.enabled) {
          abortActiveTranslation();
          closeWordPopup(false);
          clearDisplayedSubtitles();
          turnOffNativeYouTubeCaptions();
        }
        applyBoxStyles();
        updateNativeCaptionHiding();
        updateUiMeta();
        renderCurrentSubtitle(true);
        syncPlaybackRenderTimer();

        const nextPrefLangs = config.preferredSourceLangs.join(',');
        if (
          prevProvider !== config.provider ||
          prevLang !== config.targetLang ||
          prevPrompt !== config.customPrompt ||
          prevPrefLangs !== nextPrefLangs ||
          prevEnglishOnly !== config.englishOnly
        ) {
          abortActiveTranslation();
          state.translationQueueRunning = false;
          state.nonEnglishSkipped = false;
          state.userManualTrack = false;
          state.activeTrackKey = '';
          state.rawPayloadHash = '';
          state.sentences = [];
          state.tokens = [];
          state.asrCovered = [];
          state.mode = 'none';
          clearDisplayedSubtitles();
          updateNativeCaptionHiding();
          updateUiMeta();
          tryInitVideoCaptions();
        } else if (config.enabled && !state.nonEnglishSkipped) {
          scheduleLookaheadTranslation();
        }

        closeSettingsModal();
      },
    }, '儲存並套用');

    const footer = el('div', { className: 'yt-set-footer' }, [saveBtn]);

    panel.appendChild(body);
    panel.appendChild(footer);
    backdrop.appendChild(panel);
    modalShadowRoot.appendChild(backdrop);
    settingsModal = backdrop;
  }

  // =========================================================================
  // 10. 快捷鍵、播放同步與 YouTube SPA 生命週期
  // =========================================================================
  function isTypingInInput(e) {
    const path = e.composedPath ? e.composedPath() : [e.target];
    for (const node of path) {
      if (!node || !node.tagName) continue;
      const tag = node.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable) {
        return true;
      }
    }
    return false;
  }

  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (settingsModal) {
      if (k === 'escape') {
        closeSettingsModal();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || isTypingInInput(e)) return;

    if (k === config.peekKey && !state.peeking) {
      state.peeking = true;
      renderCurrentSubtitle(true);
    } else if (k === config.cycleModeKey && !e.repeat) {
      const order = ['blur', 'hidden', 'always'];
      const next = order[(order.indexOf(config.transMode) + 1) % order.length];
      config.transMode = next;
      saveConfig(config);
      renderCurrentSubtitle(true);
    } else if (k === config.toggleKey && !e.repeat) {
      setSubtitlesMasterEnabled(!config.enabled);
    } else if (k === 'escape') {
      closeWordPopup(true);
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.key.toLowerCase() === config.peekKey && state.peeking) {
      state.peeking = false;
      renderCurrentSubtitle(true);
    }
  });

  document.addEventListener('click', (e) => {
    if (!wordPopup || wordPopup.classList.contains('yt-sub-hidden')) return;
    const path = e.composedPath ? e.composedPath() : [e.target];
    if (!path.includes(wordPopup) && !path.some((n) => n && n.classList && n.classList.contains('yt-sub-word'))) {
      closeWordPopup(false);
    }
  });

  let playbackRenderTimer = null;
  let lastSeekCheckedMs = -1;

  function stopPlaybackRenderTimer() {
    if (playbackRenderTimer) {
      clearInterval(playbackRenderTimer);
      playbackRenderTimer = null;
    }
  }

  function syncPlaybackRenderTimer() {
    const v = getVideoElement();
    const hasSubtitles = !state.nonEnglishSkipped && (state.sentences.length > 0 || state.tokens.length > 0);
    if (v && !v.paused && !v.ended && config.enabled && state.videoId && hasSubtitles) {
      if (!playbackRenderTimer) {
        playbackRenderTimer = setInterval(() => {
          const activeVideo = getVideoElement();
          if (!activeVideo || activeVideo.paused || activeVideo.ended || !config.enabled || state.nonEnglishSkipped) {
            stopPlaybackRenderTimer();
            return;
          }
          renderCurrentSubtitle(false);
        }, 90);
      }
    } else {
      stopPlaybackRenderTimer();
    }
  }

  let lastAutoResumeAt = 0;
  function triggerLookaheadCheckForVideo(v) {
    if (!v || !config.enabled || state.mode === 'none') return;
    const player = getPlayerElement();
    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
      return;
    }
    const ms = Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0;
    const now = Date.now();
    if (lastSeekCheckedMs === -1 || Math.abs(ms - lastSeekCheckedMs) > 4000) {
      lastSeekCheckedMs = ms;
      scheduleLookaheadTranslation();
      return;
    }
    if (!state.translationQueueRunning && !state.nonEnglishSkipped && hasValidAiKey() && now - lastAutoResumeAt > 5000) {
      let hasUpcomingUntranslated = false;
      if (state.mode === 'punctuated') {
        hasUpcomingUntranslated = state.sentences.some(
          (s) => !s.dst && !s.skipTranslate && !s._skipRetry && s.endMs >= Math.max(0, ms - 1500) && s.startMs <= ms + 60000
        );
      } else if (state.mode === 'asr' && state.tokens.length > 0) {
        const startTok = findTokenIndexForMs(Math.max(0, ms - 1500));
        for (let i = startTok; i < state.tokens.length && state.tokens[i].startMs <= ms + 60000; i++) {
          if (!state.asrCovered[i]) {
            hasUpcomingUntranslated = true;
            break;
          }
        }
      }
      if (hasUpcomingUntranslated) {
        lastAutoResumeAt = now;
        scheduleLookaheadTranslation();
      }
    }
  }

  function bindVideoSeekListener() {
    const v = getVideoElement();
    if (!v || v.__ytAiSubSeekBound) return;
    v.__ytAiSubSeekBound = true;

    v.addEventListener('play', () => {
      renderCurrentSubtitle(false);
      syncPlaybackRenderTimer();
    });
    v.addEventListener('playing', () => {
      syncPlaybackRenderTimer();
      if (config.enabled && state.videoId && !state.nonEnglishSkipped && state.sentences.length === 0 && state.tokens.length === 0) {
        tryInitVideoCaptions(0);
      }
    });
    v.addEventListener('pause', () => {
      stopPlaybackRenderTimer();
      renderCurrentSubtitle(false);
    });
    v.addEventListener('ended', () => {
      stopPlaybackRenderTimer();
      renderCurrentSubtitle(false);
    });
    v.addEventListener('timeupdate', () => {
      renderCurrentSubtitle(false);
      triggerLookaheadCheckForVideo(v);
    });
    v.addEventListener('seeked', () => {
      renderCurrentSubtitle(true);
      syncPlaybackRenderTimer();
      if (config.enabled && state.mode !== 'none') {
        const player = getPlayerElement();
        if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
          return;
        }
        const curMs = Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0;
        lastSeekCheckedMs = curMs;
        // 若正在背景翻譯的區域距離跳轉目標超過 15 秒，立即中止舊請求並立刻排程翻譯目前片段
        if (state.translationQueueRunning && state.translatingWindowMs >= 0 && Math.abs(curMs - state.translatingWindowMs) > 15000) {
          abortActiveTranslation();
          state.statusText = '進度已切換，改譯目前片段...';
          updateUiMeta();
        }
        scheduleLookaheadTranslation();
      }
    });
    syncPlaybackRenderTimer();
  }

  function clearDisplayedSubtitles() {
    state.activeSentenceId = null;
    if (srcTextWrap) clearNode(srcTextWrap);
    if (dstTextWrap) dstTextWrap.textContent = '';
    if (srcBox) srcBox.classList.add('yt-sub-hidden');
    if (dstBox) dstBox.classList.add('yt-sub-hidden');
  }

  function onNavigateOrVideoChange() {
    const vid = getVideoIdFromUrl();
    if (!vid) {
      abortActiveTranslation();
      stopPlaybackRenderTimer();
      state.videoId = '';
      state.poToken = '';
      state.autoCCAttemptVid = '';
      state.autoCCAttemptCount = 0;
      state.initInFlightVid = '';
      state.autoCCCooldownUntil = 0;
      state.lastTranslationProgressAt = 0;
      state.userManualTrack = false;
      state.nonEnglishSkipped = false;
      state.captionTracks = [];
      state.activeTrackKey = '';
      state.rawPayloadHash = '';
      state.sentences = [];
      state.tokens = [];
      state.asrCovered = [];
      state.mode = 'none';
      clearDisplayedSubtitles();
      updateNativeCaptionHiding();
      return;
    }

    if (vid !== state.videoId) {
      abortActiveTranslation();
      state.videoId = vid;
      state.poToken = '';
      state.autoCCAttemptVid = '';
      state.autoCCAttemptCount = 0;
      state.initInFlightVid = '';
      state.autoCCCooldownUntil = 0;
      state.lastTranslationProgressAt = 0;
      state.userManualTrack = false;
      state.nonEnglishSkipped = false;
      for (const k of Array.from(state.interceptedUrls.keys())) {
        if (!k.startsWith(`${vid}::`)) state.interceptedUrls.delete(k);
      }
      for (const pVid of Array.from(state.playerResponses.keys())) {
        if (pVid !== vid) state.playerResponses.delete(pVid);
      }
      state.captionTracks = [];
      state.activeTrackKey = '';
      state.rawPayloadHash = '';
      state.mode = 'none';
      state.sentences = [];
      state.tokens = [];
      state.asrCovered = [];
      state.translating = false;
      state.translationQueueRunning = false;
      state.statusText = '正在尋找影片字幕...';
      lastSeekCheckedMs = -1;
      lastAutoResumeAt = 0;
      clearDisplayedSubtitles();
      closeWordPopup(false);
      updateNativeCaptionHiding();
      ensureOverlayMounted();
      bindVideoSeekListener();
      syncPlaybackRenderTimer();
      updateUiMeta();
      setTimeout(() => tryInitVideoCaptions(0), 250);
    }
  }

  setInterval(() => {
    const vid = getVideoIdFromUrl();
    if (vid !== state.videoId) {
      onNavigateOrVideoChange();
    }
    ensureOverlayMounted();
    bindVideoSeekListener();
    syncPlaybackRenderTimer();

    if (!state.translationQueueRunning && state.translating) {
      state.translating = false;
      state.translatingWindowMs = -1;
      updateUiMeta();
    }

    // 看門狗：若翻譯佇列持續卡住超過 35 秒無任何進度（例如請求掛死），自動釋放並重試
    if (
      (state.translationQueueRunning || state.translating) &&
      state.lastTranslationProgressAt > 0 &&
      Date.now() - state.lastTranslationProgressAt > 35000
    ) {
      console.warn('[YT-AI-Sub] 偵測到翻譯佇列停滯超過 35 秒，自動重設並恢復翻譯');
      abortActiveTranslation();
      state.statusText = '翻譯逾時停住，已自動恢復重試...';
      updateUiMeta();
      if (config.enabled && state.videoId) {
        scheduleLookaheadTranslation(false);
      }
    }

    const v = getVideoElement();
    if (v && config.enabled && state.videoId) {
      renderCurrentSubtitle(false);
      triggerLookaheadCheckForVideo(v);
    }
  }, 800);

  window.addEventListener('yt-navigate-start', () => setTimeout(onNavigateOrVideoChange, 60));
  window.addEventListener('yt-navigate-finish', () => setTimeout(onNavigateOrVideoChange, 250));
  window.addEventListener('load', () => setTimeout(onNavigateOrVideoChange, 500));
  const refreshLayoutOnResize = () => {
    ensureOverlayMounted();
    applyBoxStyles();
    if (config.enabled && state.videoId) renderCurrentSubtitle(true);
  };
  document.addEventListener('fullscreenchange', () => {
    refreshLayoutOnResize();
    setTimeout(refreshLayoutOnResize, 150);
  });
  window.addEventListener('resize', () => {
    applyBoxStyles();
  });

  try {
    GM_registerMenuCommand('開啟 AI 雙語字幕設定', openSettingsModal);
  } catch {}
})();
