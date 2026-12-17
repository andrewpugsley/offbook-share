// OffBook Web Reader — zero-dependency iPhone-optimised PWA

const STORAGE_KEY_CODE = 'offbook_access_key';
const STORAGE_STATE = 'offbook_web_state_v1';
const DEFAULT_EASE = 2.5;
const MIN_EASE = 1.3;
const MAX_EASE = 2.8;
const MAX_INTERVAL_DAYS = 60;
const SHOW_RUN_MAX_DAYS = 7;
const DEFAULT_NEW_PER_DAY = 10;

let payload = null; // { script, analysis }
let media = null; // { cover, byPage, byScene, byId }
let activeCode = '';

const ui = {
  unlocked: false,
  unlockError: '',
  unlockBusy: false,
  screen: 'overview', // 'overview' | 'brief' | 'scene' | 'rehearsal'
  activeSceneNumber: 1,
  rehearsalTab: 'cards', // 'cards' | 'run' | 'script'
  rehearsalSceneFilter: null, // null = all scenes, or scene number
  cardDeckMode: 'all', // 'all' | 'today' | 'shaky'
  cardIndex: 0,
  cardRevealed: false,
  cardSlideDir: '', // '' | 'next' | 'prev'
  peekWordCount: 0,
  gapExpanded: false,
  briefExpanded: false,
  optionsOpen: false,
  listenThrough: false,
  listenReadsMyLines: false,
  sessionActive: false,
  sessionCardIds: [],
  sessionDoneIds: new Set(),
  sessionMissedIds: new Set(),
  sessionComplete: false,
  runIndex: 0,
  runRevealed: false,
  runReadAloud: false,
  scriptHideMine: false,
  scriptPeekIds: new Set(),
  scrollToBlockId: null,
  expandedOffstageGroups: new Set(),
  modal: null, // null | { type: 'settings' } | { type: 'note', blockId: string }
  confirmReset: false,
  showCodeInModal: false
};

function defaultState() {
  return {
    theme: 'script',
    selectedRoles: null,
    includeEnsemble: true,
    includeOffstageEnsemble: false,
    promptStyle: 'cue', // 'cue' | 'first' | 'half'
    practiceUnit: 'speech', // 'speech' | 'sentence'
    cueContext: 1,
    offBookDate: '', // YYYY-MM-DD
    cardMemory: {},
    notes: {},
    cuts: {},
    claimed: {},
    released: {},
    dismissedIosTip: false
  };
}

let state = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_STATE);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_STATE, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors in private browsing
  }
}

function applyTheme() {
  const t = state.theme === 'curtain' ? 'curtain' : 'script';
  document.documentElement.setAttribute('data-theme', t);
  const bg = t === 'curtain' ? '#110A0D' : '#F3ECDC';
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', bg);
  const appleMeta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (appleMeta) appleMeta.setAttribute('content', t === 'curtain' ? 'black-translucent' : 'default');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.hidden = true;
  }, 2400);
}

// --- Crypto (Web Crypto PBKDF2-SHA256 + AES-256-GCM) ---

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function decryptJsonFile(url, passphrase) {
  const code = passphrase.trim();
  if (!code) throw new Error('Enter an access code.');
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Could not load script data (HTTP ${res.status}).`);
  const enc = await res.json();
  const salt = b64ToBytes(enc.salt);
  const iv = b64ToBytes(enc.iv);
  const ct = b64ToBytes(enc.ct);

  const encUtf8 = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encUtf8.encode(code),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: enc.iter || 200000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
  const plainText = new TextDecoder().decode(plainBuf);
  return JSON.parse(plainText);
}

async function decryptPayload(passphrase) {
  return decryptJsonFile('./payload.enc.json', passphrase);
}

async function loadMediaInBackground(passphrase) {
  try {
    const raw = await decryptJsonFile('./media.enc.json', passphrase);
    const byPage = {};
    const byScene = {};
    const byId = {};
    let cover = null;
    for (const item of raw.images || []) {
      byId[item.id] = item;
      if (item.page === 1 && !cover) {
        cover = item;
        continue;
      }
      if (!byPage[item.page]) byPage[item.page] = [];
      byPage[item.page].push(item);
      if (item.scene) {
        if (!byScene[item.scene]) byScene[item.scene] = [];
        byScene[item.scene].push(item);
      }
    }
    media = { cover, byPage, byScene, byId };
    if (ui.unlocked) render();
  } catch {
    // Media is optional; script works even if media fails to load
  }
}

// --- Time & ReviewScheduler (ported from ReviewScheduler.kt & DailyPlan.kt) ---

function localEpochDay(date = new Date()) {
  const ms = date.getTime() - date.getTimezoneOffset() * 60000;
  return Math.floor(ms / 86400000);
}

function parseIsoDay(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function maxInterval(today, offBookDay) {
  if (offBookDay == null) return MAX_INTERVAL_DAYS;
  if (offBookDay > today) return Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.floor((offBookDay - today) / 2)));
  return SHOW_RUN_MAX_DAYS;
}

function reviewCard(prev, recall, today, offBookDay) {
  const prevInterval = prev?.intervalDays ?? 0;
  const prevEase = prev?.ease ?? DEFAULT_EASE;
  const sameDay = prev != null && prev.lastReviewedDay >= today;
  const lapsed = recall === 'FORGOT' && prevInterval > 0;
  const basis = Math.max(1, Math.min(prevInterval, prev ? today - prev.lastReviewedDay : 0));

  let interval = 0;
  let ease = prevEase;

  if (recall === 'FORGOT') {
    interval = 0;
    ease = lapsed ? prevEase - 0.2 : prevEase;
  } else if (recall === 'SHAKY') {
    interval = sameDay ? 1 : Math.max(1, Math.round(basis * 1.2));
    ease = sameDay ? prevEase : prevEase - 0.15;
  } else {
    if (sameDay && prevInterval > 0) interval = prevInterval;
    else if (prevInterval === 0) interval = 1;
    else if (prevInterval === 1) interval = 3;
    else interval = Math.max(prevInterval, Math.round(basis * prevEase));
    ease = sameDay ? prevEase : prevEase + 0.05;
  }

  const capped = Math.min(interval, maxInterval(today, offBookDay));
  const dueDay = recall === 'KNEW' && sameDay && prevInterval > 0
    ? Math.min(prev.dueDay, today + capped)
    : today + capped;

  return {
    intervalDays: capped,
    ease: Math.max(MIN_EASE, Math.min(MAX_EASE, ease)),
    dueDay,
    firstSeenDay: prev?.firstSeenDay ?? today,
    lastReviewedDay: today,
    reviews: (prev?.reviews ?? 0) + 1,
    lapses: (prev?.lapses ?? 0) + (lapsed ? 1 : 0)
  };
}

function buildDailyPlan(cards, memory, today, offBookDay) {
  const known = [];
  const unseen = [];
  for (const c of cards) {
    if (memory[c.id]) known.push([c, memory[c.id]]);
    else unseen.push(c);
  }
  const introducedToday = known.filter(([, m]) => m.firstSeenDay === today).length;
  const daysLeft = offBookDay != null ? offBookDay - today : null;
  const toIntroduce = unseen.length + introducedToday;

  let newPerDay;
  if (daysLeft == null) newPerDay = DEFAULT_NEW_PER_DAY;
  else if (daysLeft <= 0) newPerDay = toIntroduce;
  else {
    const reserve = Math.min(3, Math.floor(daysLeft / 4));
    newPerDay = Math.ceil(toIntroduce / Math.max(1, daysLeft - reserve));
  }

  const newToday = Math.max(0, Math.min(unseen.length, newPerDay - introducedToday));
  const newIds = new Set(unseen.slice(0, newToday).map((c) => c.id));
  const dueIds = new Set(known.filter(([, m]) => m.dueDay <= today).map(([c]) => c.id));
  const todayCards = cards.filter((c) => dueIds.has(c.id) || newIds.has(c.id));
  const seconds = todayCards.reduce((acc, c) => acc + 10 + (c.spokenTarget.split(/\s+/).filter(Boolean).length * 0.5), 0);

  return {
    cardIds: todayCards.map((c) => c.id),
    dueCount: dueIds.size,
    newCount: newIds.size,
    newPerDay,
    unseenCount: unseen.length,
    daysLeft,
    estimatedMinutes: todayCards.length ? Math.max(1, Math.ceil(seconds / 60)) : 0
  };
}

// --- Track & Cue Card Generation ---

function defaultRole() {
  return payload?.analysis?.generatedFor || 'BOZ';
}

function isDefaultTrack() {
  return state.selectedRoles.length === 1 && state.selectedRoles[0] === defaultRole();
}

function isLineMine(scene, blk) {
  if (blk.type !== 'dialogue') return false;
  if (state.cuts[blk.id]) return false;
  if (state.released[blk.id]) return false;
  if (state.claimed[blk.id]) return true;

  const roles = new Set(state.selectedRoles.map((r) => r.toUpperCase()));
  if (roles.has(blk.character)) return true;
  if (Array.isArray(blk.participatingCharacters) && blk.participatingCharacters.some((p) => roles.has(p))) {
    if (!blk.isEnsemble) return true;
    // Ensemble line that explicitly names one of our roles
    if (state.includeEnsemble) {
      if (isDefaultTrack() && !state.includeOffstageEnsemble) return !!blk.bozOnStage;
      return true;
    }
    return false;
  }

  if (blk.isEnsemble && state.includeEnsemble) {
    if (isDefaultTrack()) {
      return state.includeOffstageEnsemble ? true : !!blk.bozEnsembleMatch;
    }
    // For any other role: include ensemble if that role speaks in this scene (unless offstage ensemble enabled)
    if (state.includeOffstageEnsemble) return true;
    return scene.blocks.some((b) =>
      b.type === 'dialogue' && !b.isEnsemble && (roles.has(b.character) || (b.participatingCharacters || []).some((p) => roles.has(p)))
    );
  }
  return false;
}

function splitSentences(text) {
  const clean = text.trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  return parts.length >= 2 ? parts : [clean];
}

function buildFirstLettersHint(text, revealedWords = 0) {
  const words = text.split(/(\s+)/);
  let wordIdx = 0;
  return words.map((tok) => {
    if (/^\s+$/.test(tok)) return tok;
    const w = wordIdx++;
    if (w < revealedWords) return tok;
    const m = tok.match(/^([^A-Za-z0-9']*)([A-Za-z0-9])([A-Za-z0-9']*?)([^A-Za-z0-9']*)$/);
    if (!m) return tok;
    const [, pre, first, rest, post] = m;
    return pre + first + rest.replace(/[A-Za-z0-9]/g, '·') + post;
  }).join('');
}

function buildHalfBlankedHint(text, revealedWords = 0) {
  let wordIdx = 0;
  return text.split(/(\s+)/).map((tok) => {
    if (/^\s+$/.test(tok)) return tok;
    const w = wordIdx++;
    if (w < revealedWords) return tok;
    if (w % 2 === 0) return tok;
    return tok.replace(/[A-Za-z0-9]/g, '_');
  }).join('');
}

function buildPeekPrefixHint(text, revealedWords) {
  if (revealedWords <= 0) return '';
  const words = text.trim().split(/\s+/);
  return words.slice(0, revealedWords).join(' ') + (revealedWords < words.length ? ' …' : '');
}

function generateCueCards(sceneFilter = null) {
  if (!payload) return [];
  const cards = [];
  const ctxCount = Math.max(1, Number(state.cueContext) || 1);
  const targetScenes = sceneFilter == null
    ? payload.script.scenes
    : payload.script.scenes.filter((s) => s.number === sceneFilter);

  for (const scene of targetScenes) {
    const recentDialogue = [];
    let lastDir = null;
    let prevOwnIdx = -1;

    scene.blocks.forEach((blk, idx) => {
      if (blk.type === 'direction') {
        lastDir = blk.text;
      } else if (blk.type === 'dialogue') {
        if (isLineMine(scene, blk)) {
          const cueSlice = recentDialogue.slice(-ctxCount);
          const cueLines = cueSlice.map((x) => x.blk);
          const firstCueIdx = cueSlice.length ? cueSlice[0].idx : null;
          let gapBlocks = [];
          if (firstCueIdx != null && firstCueIdx > prevOwnIdx + 1) {
            gapBlocks = scene.blocks.slice(prevOwnIdx + 1, firstCueIdx);
          } else if (firstCueIdx == null && prevOwnIdx + 1 < idx) {
            gapBlocks = scene.blocks.slice(prevOwnIdx + 1, idx);
          }
          const spoken = (blk.spokenText || blk.text || '').trim();
          const sentences = state.practiceUnit === 'sentence' ? splitSentences(spoken) : [spoken];

          if (sentences.length < 2) {
            cards.push({
              id: `cue-${blk.id}`,
              blockId: blk.id,
              sceneNumber: scene.number,
              sceneHeading: scene.heading,
              page: blk.page,
              cueLines,
              precedingDir: lastDir,
              targetBlock: blk,
              spokenTarget: spoken,
              sentenceNumber: 1,
              sentenceCount: 1,
              cueIsEcho: false,
              gapBlocks
            });
          } else {
            sentences.forEach((sent, k) => {
              const first = k === 0;
              cards.push({
                id: `cue-${blk.id}#${k + 1}`,
                blockId: blk.id,
                sceneNumber: scene.number,
                sceneHeading: scene.heading,
                page: blk.page,
                cueLines: first ? cueLines : [{ ...blk, spokenText: sentences[k - 1], text: sentences[k - 1] }],
                precedingDir: first ? lastDir : null,
                targetBlock: blk,
                spokenTarget: sent,
                sentenceNumber: k + 1,
                sentenceCount: sentences.length,
                cueIsEcho: !first,
                gapBlocks: first ? gapBlocks : []
              });
            });
          }
          prevOwnIdx = idx;
          lastDir = null;
        }
        recentDialogue.push({ idx, blk });
      }
    });
  }
  return cards;
}

function getCardStatus(cardId) {
  const m = state.cardMemory[cardId];
  if (!m) return 'unseen';
  if (m.intervalDays >= 1) return 'learned';
  return 'shaky';
}

function summarizeCards(cards) {
  let learned = 0;
  let shaky = 0;
  for (const c of cards) {
    const st = getCardStatus(c.id);
    if (st === 'learned') learned++;
    else if (st === 'shaky') shaky++;
  }
  return {
    total: cards.length,
    learned,
    shaky,
    toGo: Math.max(0, cards.length - learned - shaky)
  };
}

// --- Speech Synthesis & Multi-Voice Casting (ported from VoiceCasting.kt) ---

const VOICE_VARIATIONS = [
  [1.0, 1.0],
  [0.85, 0.95],
  [1.15, 1.05],
  [0.75, 0.9],
  [1.25, 1.1],
  [0.95, 1.0],
  [1.08, 0.95]
];

let speechGen = 0;
let speechTimer = null;
let wakeLockSentinel = null;
let voiceCastCache = null;

function canSpeak() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

async function setScreenAwake(keep) {
  try {
    if (keep && 'wakeLock' in navigator && !wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    } else if (!keep && wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
    }
  } catch {
    // Ignore wakeLock permission errors
  }
}

function buildVoiceCast() {
  if (!canSpeak() || !payload) return {};
  const voices = window.speechSynthesis.getVoices() || [];
  const usable = voices
    .filter((v) => v.lang && v.lang.toLowerCase().startsWith('en'))
    .sort((a, b) => {
      const aGb = a.lang.toLowerCase() === 'en-gb' ? 0 : 1;
      const bGb = b.lang.toLowerCase() === 'en-gb' ? 0 : 1;
      if (aGb !== bGb) return aGb - bGb;
      const aLoc = a.localService ? 0 : 1;
      const bLoc = b.localService ? 0 : 1;
      if (aLoc !== bLoc) return aLoc - bLoc;
      return a.name.localeCompare(b.name);
    });
  const pool = usable.length ? usable : [null];
  const chars = [...payload.script.characters].sort((a, b) => b.lineCount - a.lineCount).map((c) => c.name);
  const cast = {};
  chars.forEach((name, idx) => {
    const voice = pool[idx % pool.length];
    const [pitch, rate] = VOICE_VARIATIONS[Math.floor(idx / pool.length) % VOICE_VARIATIONS.length];
    cast[name] = { voice, pitch, rate };
  });
  voiceCastCache = cast;
  return cast;
}

if (canSpeak() && typeof window.speechSynthesis.addEventListener === 'function') {
  window.speechSynthesis.addEventListener('voiceschanged', () => { voiceCastCache = null; });
}

function getVoicePart(character) {
  if (!voiceCastCache) buildVoiceCast();
  return (voiceCastCache && voiceCastCache[character]) || { voice: null, pitch: 1.0, rate: 1.0 };
}

function stopSpeech() {
  speechGen++;
  clearTimeout(speechTimer);
  speechTimer = null;
  if (canSpeak()) window.speechSynthesis.cancel();
  if (!ui.listenThrough && !ui.runReadAloud) setScreenAwake(false);
}

function stopAllPlayback() {
  ui.listenThrough = false;
  ui.runReadAloud = false;
  stopSpeech();
  setScreenAwake(false);
}

function speakText(text, character = null, onDone = null) {
  if (!canSpeak() || !text) {
    if (onDone) onDone();
    return;
  }
  const gen = ++speechGen;
  clearTimeout(speechTimer);
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-GB';
  if (character) {
    const part = getVoicePart(character);
    if (part.voice) u.voice = part.voice;
    u.pitch = part.pitch;
    u.rate = part.rate;
  }
  let finished = false;
  const finish = () => {
    if (finished || gen !== speechGen) return;
    finished = true;
    if (onDone) onDone();
  };
  u.onend = finish;
  u.onerror = finish;
  window.speechSynthesis.speak(u);
}

function speakSequence(lines, onAllDone) {
  const clean = (lines || []).filter((l) => (l.spokenText || l.text || '').trim());
  if (!canSpeak() || !clean.length) {
    if (onAllDone) onAllDone();
    return;
  }
  const startGen = ++speechGen;
  clearTimeout(speechTimer);
  window.speechSynthesis.cancel();

  let i = 0;
  const next = () => {
    if (startGen !== speechGen) return;
    if (i >= clean.length) {
      if (onAllDone) onAllDone();
      return;
    }
    const item = clean[i++];
    const u = new SpeechSynthesisUtterance(item.spokenText || item.text);
    u.lang = 'en-GB';
    const part = getVoicePart(item.character);
    if (part.voice) u.voice = part.voice;
    u.pitch = part.pitch;
    u.rate = part.rate;
    let done = false;
    const step = () => {
      if (done || startGen !== speechGen) return;
      done = true;
      next();
    };
    u.onend = step;
    u.onerror = step;
    window.speechSynthesis.speak(u);
  };
  next();
}

function flipCardInPlace(revealed) {
  ui.cardRevealed = revealed;
  const flipper = document.getElementById('cue-flipper');
  if (flipper) flipper.classList.toggle('is-flipped', revealed);
}

function runListenStep() {
  if (!ui.listenThrough || ui.screen !== 'rehearsal' || ui.rehearsalTab !== 'cards') return;
  const deck = getActiveDeck();
  const card = deck[ui.cardIndex];
  if (!card) {
    stopAllPlayback();
    render();
    return;
  }
  const gen = ++speechGen;
  clearTimeout(speechTimer);
  setScreenAwake(true);

  const afterReveal = () => {
    if (gen !== speechGen || !ui.listenThrough) return;
    if (ui.cardIndex < deck.length - 1) {
      slideToCard(ui.cardIndex + 1, 'next', undefined, () => {
        if (ui.listenThrough) runListenStep();
      });
    } else {
      ui.listenThrough = false;
      setScreenAwake(false);
      render();
      showToast('Listen-through complete');
    }
  };

  const handleOwnLine = () => {
    if (gen !== speechGen || !ui.listenThrough) return;
    if (ui.listenReadsMyLines) {
      flipCardInPlace(true);
      speakSequence([{ character: card.targetBlock.character, text: card.spokenTarget }], () => {
        if (gen !== speechGen || !ui.listenThrough) return;
        speechTimer = setTimeout(afterReveal, 900);
      });
    } else {
      const words = card.spokenTarget.trim().split(/\s+/).filter(Boolean).length;
      const pauseMs = 1500 + words * 450;
      speechTimer = setTimeout(() => {
        if (gen !== speechGen || !ui.listenThrough) return;
        flipCardInPlace(true);
        speechTimer = setTimeout(afterReveal, 1800);
      }, pauseMs);
    }
  };

  speechTimer = setTimeout(() => {
    if (gen !== speechGen || !ui.listenThrough) return;
    if (card.cueLines.length) {
      speakSequence(card.cueLines, handleOwnLine);
    } else {
      handleOwnLine();
    }
  }, 350);
}

function runAutoSpeakCurrent() {
  if (!ui.runReadAloud || ui.screen !== 'rehearsal' || ui.rehearsalTab !== 'run') return;
  const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
  const sc = payload.script.scenes[scNum - 1];
  const b = sc.blocks[ui.runIndex];
  if (!b) return;
  if (b.type === 'dialogue' && !isLineMine(sc, b)) {
    const gen = ++speechGen;
    setScreenAwake(true);
    speakText(b.spokenText || b.text, b.character, () => {
      // speakText incremented speechGen internally, so check ui.runReadAloud & current block match
      if (!ui.runReadAloud || ui.screen !== 'rehearsal' || ui.rehearsalTab !== 'run') return;
      if (sc.blocks[ui.runIndex]?.id !== b.id) return;
      if (ui.runIndex < sc.blocks.length - 1) {
        ui.runIndex = advanceRunToInteresting(sc, ui.runIndex + 1);
        ui.runRevealed = false;
        render();
        runAutoSpeakCurrent();
      } else {
        ui.runReadAloud = false;
        setScreenAwake(false);
        render();
      }
    });
  }
}

// --- HTML escaping ---

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function roleDisplayName() {
  if (isDefaultTrack()) return payload.analysis.characterName;
  return state.selectedRoles.join(' + ');
}

function isIosSafariNotStandalone() {
  const ua = navigator.userAgent || '';
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  return isIos && !isStandalone;
}

// --- Filtered deck helper ---

function getActiveDeck() {
  const base = generateCueCards(ui.rehearsalSceneFilter);
  if (ui.cardDeckMode === 'today') {
    if (ui.sessionActive && ui.sessionCardIds.length) {
      const set = new Set(ui.sessionCardIds);
      const filtered = base.filter((c) => set.has(c.id));
      if (filtered.length) return filtered;
    }
    const today = localEpochDay();
    const offBookDay = parseIsoDay(state.offBookDate);
    const plan = buildDailyPlan(base, state.cardMemory, today, offBookDay);
    const set = new Set(plan.cardIds);
    const filtered = base.filter((c) => set.has(c.id));
    return filtered.length ? filtered : base;
  }
  if (ui.cardDeckMode === 'shaky') {
    const filtered = base.filter((c) => getCardStatus(c.id) === 'shaky');
    return filtered.length ? filtered : base;
  }
  return base;
}

// --- Rendering ---

function render() {
  applyTheme();
  const root = document.getElementById('app');
  if (!ui.unlocked) {
    root.innerHTML = renderUnlockScreen();
    bindUnlockEvents();
    return;
  }

  let html = renderTopBar();
  if (ui.screen === 'overview') html += renderOverview();
  else if (ui.screen === 'brief') html += renderBriefScreen();
  else if (ui.screen === 'scene') html += renderScenePage();
  else if (ui.screen === 'rehearsal') html += renderRehearsalScreen();

  if (ui.modal) html += renderModal();

  root.innerHTML = html;
  bindAppEvents();
}

function renderUnlockScreen() {
  return `
    <div class="unlock-wrap">
      <div class="brand-stamp">OFFBOOK</div>
      <div class="card unlock-card">
        <div style="font-family:var(--font-display);font-size:20px;">Open shared script</div>
        <p class="small muted" style="margin:0;">
          Enter the access code that came with this link to decrypt the script and AI rehearsal notes on your device.
        </p>
        <form id="unlock-form" style="display:flex;flex-direction:column;gap:10px;">
          <input
            id="unlock-input"
            class="input-field"
            type="text"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="Access code"
            value="${esc(activeCode)}"
            ${ui.unlockBusy ? 'disabled' : ''}
          />
          ${ui.unlockError ? `<div class="error-text">${esc(ui.unlockError)}</div>` : ''}
          <button type="submit" class="btn btn-primary" ${ui.unlockBusy ? 'disabled' : ''}>
            ${ui.unlockBusy ? 'Decrypting…' : 'Unlock script'}
          </button>
        </form>
        <p class="tiny muted" style="margin:0;">
          Your script is decrypted locally in your browser and saved offline for backstage rehearsal.
        </p>
      </div>
    </div>
  `;
}

function renderTopBar() {
  const showBack = ui.screen !== 'overview';
  const title = ui.screen === 'overview'
    ? payload.script.title
    : ui.screen === 'brief'
      ? 'Show Summary & Briefing'
      : ui.screen === 'scene'
        ? payload.script.scenes[ui.activeSceneNumber - 1].heading
        : (ui.rehearsalSceneFilter ? payload.script.scenes[ui.rehearsalSceneFilter - 1].heading : payload.script.title);
  const sub = ui.screen === 'overview'
    ? `Playing ${roleDisplayName()} · ${payload.script.draft}`
    : (ui.screen === 'rehearsal' && ui.rehearsalTab === 'cards' && ui.sessionActive)
      ? `Today · ${ui.sessionDoneIds.size} of ${ui.sessionCardIds.length} done`
      : `Playing ${roleDisplayName()}`;

  return `
    <header class="topbar">
      ${showBack ? `<button class="icon-btn" data-action="back" aria-label="Back">← Back</button>` : ''}
      <div class="topbar-title-wrap">
        <div class="topbar-title">${esc(title)}</div>
        <div class="topbar-sub">${esc(sub)}</div>
      </div>
      <button class="icon-btn" data-action="toggle-theme" title="Switch Script / Curtain theme" aria-label="Switch theme">
        ${state.theme === 'curtain' ? '☀ Script' : '🎭 Curtain'}
      </button>
      <button class="icon-btn" data-action="open-settings" aria-label="Role and Settings">⚙</button>
    </header>
  `;
}

function renderProgressBar(sum) {
  const pctOk = sum.total ? (sum.learned * 100 / sum.total) : 0;
  const pctShaky = sum.total ? (sum.shaky * 100 / sum.total) : 0;
  return `
    <div class="progress-track" aria-label="Line progress">
      <div class="progress-seg-ok" style="width:${pctOk.toFixed(1)}%"></div>
      <div class="progress-seg-shaky" style="width:${pctShaky.toFixed(1)}%"></div>
    </div>
    <div class="progress-legend">
      <span><strong>${sum.learned}</strong> learned</span>
      <span><strong>${sum.shaky}</strong> shaky</span>
      <span><strong>${sum.toGo}</strong> to go · ${sum.total} total</span>
    </div>
  `;
}

function renderOverview() {
  const allCards = generateCueCards(null);
  const sum = summarizeCards(allCards);
  const today = localEpochDay();
  const offBookDay = parseIsoDay(state.offBookDate);
  const plan = buildDailyPlan(allCards, state.cardMemory, today, offBookDay);
  const scenes = payload.script.scenes;
  const analysisScenes = payload.analysis.scenes;
  const isDefault = isDefaultTrack();

  const iosBanner = isIosSafariNotStandalone() && !state.dismissedIosTip ? `
    <div class="card card-accent" style="display:flex;flex-direction:column;gap:8px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <span class="badge badge-accent">iPhone Tip · Offline Mode</span>
        <button class="tiny muted" data-action="dismiss-ios-tip" style="min-height:28px;padding:0 6px;">Dismiss</button>
      </div>
      <p class="small" style="margin:0;">
        Tap Safari’s <strong>Share</strong> button → <strong>Add to Home Screen</strong> to use OffBook full-screen offline backstage.
        iOS gives Home Screen apps their own storage, so tap <strong>⚙ → Copy access code</strong> first!
      </p>
    </div>
  ` : '';

  // Role & AI brief card
  const coverArt = media?.cover;
  const briefCard = `
    <div class="card card-emphasis art-card" style="display:flex;flex-direction:column;gap:10px;">
      ${coverArt ? `<div class="art-card-bg" style="background-image:url('${coverArt.src}');"></div>` : ''}
      <div class="art-card-scrim" style="gap:10px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
          ${coverArt ? `<img class="cover-thumb" src="${coverArt.src}" alt="Show artwork" data-action="view-art" data-art-id="${esc(coverArt.id)}" style="cursor:pointer;">` : ''}
          <div style="flex:1;min-width:0;">
            <div style="font-family:var(--font-display);font-size:21px;">${esc(roleDisplayName())}</div>
            <div class="masthead-rules" aria-hidden="true">
              <div class="masthead-rule-thick"></div>
              <div class="masthead-rule-thin"></div>
            </div>
            <div class="small muted">${isDefault ? esc(payload.analysis.characterBrief.bio) : 'Custom role selection'}</div>
          </div>
          <button class="pill-btn" data-action="open-settings">Switch role</button>
        </div>
        ${renderProgressBar(sum)}
        <div class="btn-row">
          <button class="btn btn-spot btn-grow" data-action="open-brief">✦ Show Summary &amp; Briefing</button>
          ${payload.script.spotifyUrl ? `<a class="btn btn-outline" href="${esc(payload.script.spotifyUrl)}" target="_blank" rel="noopener noreferrer">♫ Spotify</a>` : ''}
        </div>
      </div>
    </div>
  `;

  // Today's practice card
  const daysText = plan.daysLeft == null
    ? 'Set your off-book date to pace new lines'
    : plan.daysLeft > 0
      ? `${plan.daysLeft} day${plan.daysLeft === 1 ? '' : 's'} until off-book · ~${plan.newPerDay} new/day`
      : plan.daysLeft === 0
        ? 'Off-book day is today!'
        : 'Show run mode · keeping every line fresh';

  const todayCard = `
    <div class="card" style="display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div style="font-family:var(--font-display);font-size:17px;">Today’s practice</div>
        <span class="badge">${plan.estimatedMinutes} min · ${plan.cardIds.length} cards</span>
      </div>
      <div class="small muted">${esc(daysText)} (${plan.dueCount} due, ${plan.newCount} new)</div>
      <label style="display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px;">
        <span class="muted">Off-book date</span>
        <input type="date" class="input-field" style="width:auto;min-height:38px;padding:4px 10px;" id="offbook-date-input" value="${esc(state.offBookDate)}" />
      </label>
      <div class="btn-row">
        <button class="btn btn-primary btn-grow" data-action="start-rehearsal" data-mode="today" ${allCards.length === 0 ? 'disabled' : ''}>
          ${plan.cardIds.length ? `Start today (${plan.cardIds.length})` : 'All caught up · Review'}
        </button>
        <button class="btn btn-secondary" data-action="start-rehearsal" data-mode="all" ${allCards.length === 0 ? 'disabled' : ''}>
          Rehearse all
        </button>
        ${sum.shaky > 0 ? `<button class="btn btn-outline" data-action="start-rehearsal" data-mode="shaky">Shaky (${sum.shaky})</button>` : ''}
      </div>
    </div>
  `;

  // Group scenes by Act and collapse consecutive offstage scenes
  function buildActRows(actNum) {
    const actScenes = scenes.filter((s) => s.act === actNum);
    const items = [];
    let offBuffer = [];

    const flushOff = () => {
      if (!offBuffer.length) return;
      const key = `off-${actNum}-${offBuffer[0].number}`;
      const open = ui.expandedOffstageGroups.has(key);
      const label = offBuffer.length === 1
        ? `Offstage: ${offBuffer[0].heading}`
        : `Offstage for ${offBuffer.length} scenes (Scenes ${offBuffer[0].sceneInAct}–${offBuffer[offBuffer.length - 1].sceneInAct})`;
      items.push(`
        <div class="card offstage-group">
          <button class="offstage-toggle" data-action="toggle-offstage" data-key="${key}">
            <div>
              <div class="small" style="font-weight:600;">${esc(label)}</div>
              <div class="tiny muted">Tap to ${open ? 'hide' : 'read'} what happens while you’re offstage</div>
            </div>
            <span class="badge">${open ? 'Hide' : 'Show'}</span>
          </button>
          ${open ? `
            <div class="offstage-list">
              ${offBuffer.map((sc) => {
                const an = analysisScenes[sc.number - 1];
                return `
                  <button class="offstage-item" data-action="open-scene" data-scene="${sc.number}">
                    <div style="display:flex;justify-content:space-between;gap:8px;width:100%;">
                      <strong class="small">${esc(sc.heading)}</strong>
                      <span class="tiny muted">p${sc.pageStart}–${sc.pageEnd}</span>
                    </div>
                    <div class="tiny muted">${esc(an.recap)}</div>
                  </button>
                `;
              }).join('')}
            </div>
          ` : ''}
        </div>
      `);
      offBuffer = [];
    };

    for (const sc of actScenes) {
      const an = analysisScenes[sc.number - 1];
      const scCards = allCards.filter((c) => c.sceneNumber === sc.number);
      const scSum = summarizeCards(scCards);
      const onStage = isDefault ? an.bozOnStage : scCards.length > 0;

      if (!onStage) {
        offBuffer.push(sc);
        continue;
      }
      flushOff();

      // Find entrance cue speaker
      let entCue = null;
      let prevSpk = null;
      for (const b of sc.blocks) {
        if (b.type !== 'dialogue') continue;
        if (isLineMine(sc, b)) { entCue = prevSpk; break; }
        prevSpk = b.character;
      }

      const songs = sc.blocks.filter((b) => b.type === 'song');
      const lineBadge = scCards.length > 0
        ? `${scCards.length} card${scCards.length === 1 ? '' : 's'}`
        : 'Silent cameo';
      const sceneArt = media?.byScene?.[sc.number]?.[0];

      items.push(`
        <button class="card scene-row art-card" data-action="open-scene" data-scene="${sc.number}">
          ${sceneArt ? `<div class="art-card-bg" style="background-image:url('${sceneArt.src}');"></div>` : ''}
          <div class="art-card-scrim">
            <div class="scene-row-head">
              <div class="scene-row-title">${esc(sc.heading)}</div>
              <span class="badge ${scCards.length > 0 ? 'badge-accent' : ''}">${lineBadge}</span>
            </div>
            <div class="small muted">${esc(an.recap)}</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
              <span class="badge">p${sc.pageStart}–${sc.pageEnd}</span>
              ${entCue ? `<span class="badge">Cue: ${esc(entCue)}</span>` : (scCards.length ? `<span class="badge badge-ok">Opens scene</span>` : '')}
              ${songs.map((sg) => `<span class="badge badge-spot">♪ ${esc(sg.title)}</span>`).join('')}
            </div>
            ${scSum.total > 0 ? `
              <div class="progress-track" style="height:5px;">
                <div class="progress-seg-ok" style="width:${(scSum.learned * 100 / scSum.total).toFixed(1)}%"></div>
                <div class="progress-seg-shaky" style="width:${(scSum.shaky * 100 / scSum.total).toFixed(1)}%"></div>
              </div>
            ` : ''}
          </div>
        </button>
      `);
    }
    flushOff();
    return items.join('');
  }

  return `
    <main class="main-content">
      ${iosBanner}
      ${briefCard}
      ${todayCard}
      <div class="section-label">Act 1</div>
      ${buildActRows(1)}
      <div class="section-label">Act 2</div>
      ${buildActRows(2)}
    </main>
  `;
}

function renderBriefScreen() {
  const { showBrief, characterBrief, rehearsalStrategy } = payload.analysis;
  const st = characterBrief.stats;
  return `
    <main class="main-content">
      <div class="card card-emphasis" style="display:flex;flex-direction:column;gap:10px;">
        <div style="font-family:var(--font-display);font-size:21px;">${esc(characterBrief.name)}</div>
        <div class="small muted">${esc(characterBrief.bio)}</div>
        <div class="small"><strong>Script spelling:</strong> ${esc(characterBrief.spellingNote)}</div>
        <div class="kv-grid">
          <div class="stat-box"><div class="stat-num">${st.soloLines + st.sharedLines}</div><div class="stat-lbl">Solo &amp; duet lines</div></div>
          <div class="stat-box"><div class="stat-num">${st.ensembleLinesOnStage}</div><div class="stat-lbl">On-stage ensemble</div></div>
          <div class="stat-box"><div class="stat-num">${st.onStageScenes}/17</div><div class="stat-lbl">On-stage scenes</div></div>
        </div>
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <div style="font-family:var(--font-display);font-size:18px;">Last-Minute Rehearsal Strategy</div>
        <p class="small" style="margin:0;">${esc(rehearsalStrategy.headline)}</p>
        <div class="section-label">Suggested Learning Order</div>
        ${rehearsalStrategy.priorityOrder.map((p) => {
          const sc = payload.script.scenes[p.sceneNumber - 1];
          return `
            <div style="padding:10px;border-radius:10px;background:var(--bg-low);border:1px solid var(--rule-soft);display:flex;flex-direction:column;gap:6px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="badge badge-accent">${esc(p.priority)}</span>
                <button class="btn btn-outline btn-sm" data-action="rehearse-scene" data-scene="${p.sceneNumber}" data-tab="cards">Rehearse</button>
              </div>
              <strong class="small">${esc(sc.heading)}</strong>
              <span class="small muted">${esc(p.reason)}</span>
            </div>
          `;
        }).join('')}
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <div style="font-family:var(--font-display);font-size:18px;">Songs for This Role</div>
        ${rehearsalStrategy.keySongs.map((sg) => `
          <div style="padding:8px 10px;border-radius:10px;background:var(--bg-low);border:1px solid var(--rule-soft);display:flex;flex-direction:column;gap:3px;">
            <div style="display:flex;justify-content:space-between;gap:8px;">
              <strong class="small">♪ ${esc(sg.title)} <span class="muted">(${esc(sg.artist)})</span></strong>
              <button class="tiny" style="color:var(--accent);font-weight:700;" data-action="open-scene" data-scene="${sg.sceneNumber}">Scene ${sg.sceneNumber}</button>
            </div>
            <span class="small muted">${esc(sg.bozRole)}</span>
          </div>
        `).join('')}
        ${showBrief.spotifyUrl ? `<a class="btn btn-spot" href="${esc(showBrief.spotifyUrl)}" target="_blank" rel="noopener noreferrer">♫ Open Production Spotify Playlist</a>` : ''}
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-family:var(--font-display);font-size:18px;">Vocal &amp; Physical Business</div>
        <ul class="bullet-list small">${characterBrief.vocalAndPhysical.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        <div class="section-label">Recurring Gags &amp; Callbacks</div>
        <ul class="bullet-list small">${characterBrief.recurringGags.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        <div class="section-label">Tricky Moments to Drill</div>
        <ul class="bullet-list small">${rehearsalStrategy.trickyMoments.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-family:var(--font-display);font-size:18px;">Key Relationships</div>
        ${characterBrief.relationships.map((r) => `
          <div class="small"><strong>${esc(r.character)}:</strong> <span class="muted">${esc(r.note)}</span></div>
        `).join('')}
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:8px;">
        <div style="font-family:var(--font-display);font-size:18px;">Author’s Note &amp; Staging</div>
        <div class="small"><strong>${esc(showBrief.author)}</strong> · ${esc(showBrief.venue)}</div>
        <p class="small muted" style="margin:0;">${esc(payload.script.authorsNote)}</p>
        <p class="small muted" style="margin:0;"><strong>Style:</strong> ${esc(showBrief.toneAndStyle)}</p>
        <p class="small muted" style="margin:0;"><strong>Production:</strong> ${esc(showBrief.stagingNote)}</p>
      </div>
    </main>
  `;
}

function renderScenePage() {
  const sc = payload.script.scenes[ui.activeSceneNumber - 1];
  const an = payload.analysis.scenes[sc.number - 1];
  const scCards = generateCueCards(sc.number);
  const sum = summarizeCards(scCards);
  const sceneArts = media?.byScene?.[sc.number] || [];
  const heroArt = sceneArts[0];

  return `
    <main class="main-content">
      <div class="card card-emphasis art-card" style="display:flex;flex-direction:column;gap:10px;">
        ${heroArt ? `<div class="art-card-bg" style="background-image:url('${heroArt.src}');"></div>` : ''}
        <div class="art-card-scrim" style="gap:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="badge">Pages ${sc.pageStart}–${sc.pageEnd}</span>
            <span class="badge ${an.bozOnStage ? 'badge-accent' : ''}">${an.bozOnStage ? (scCards.length ? `${scCards.length} cue cards` : 'Silent on stage') : 'Offstage'}</span>
          </div>
          <div style="font-family:var(--font-display);font-size:20px;">${esc(sc.heading)}</div>
          <p class="small" style="margin:0;">${esc(an.recap)}</p>
          ${sum.total > 0 ? renderProgressBar(sum) : ''}
          <div class="btn-row">
            ${scCards.length > 0 ? `
              <button class="btn btn-primary btn-grow" data-action="rehearse-scene" data-scene="${sc.number}" data-tab="cards">Cue cards</button>
              <button class="btn btn-secondary" data-action="rehearse-scene" data-scene="${sc.number}" data-tab="run">Run scene</button>
            ` : ''}
            <button class="btn btn-outline ${scCards.length === 0 ? 'btn-grow' : ''}" data-action="rehearse-scene" data-scene="${sc.number}" data-tab="script">Full script</button>
          </div>
        </div>
      </div>

      ${sceneArts.length ? `
        <div class="card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div style="font-family:var(--font-display);font-size:17px;">Stage Backdrop Artwork</div>
            <span class="tiny muted">Tap to enlarge</span>
          </div>
          <div class="art-strip">
            ${sceneArts.map((a) => `
              <button class="art-thumb-btn" data-action="view-art" data-art-id="${esc(a.id)}">
                <img src="${a.src}" alt="Scene ${sc.number} page ${a.page}" loading="lazy">
                <span class="art-thumb-cap">Page ${a.page}</span>
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${an.bozOnStage ? `
        <div class="card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-family:var(--font-display);font-size:17px;">Your role in this scene</div>
          <p class="small" style="margin:0;">${esc(an.bozBrief)}</p>
          <div class="small"><strong>Entrance:</strong> <span class="muted">${esc(an.entrance)}</span></div>
          <div class="small"><strong>Exit:</strong> <span class="muted">${esc(an.exit)}</span></div>
        </div>
      ` : `
        <div class="card" style="display:flex;flex-direction:column;gap:6px;">
          <div style="font-family:var(--font-display);font-size:17px;">Offstage note</div>
          <p class="small muted" style="margin:0;">${esc(an.offstageNote)}</p>
        </div>
      `}

      ${an.songs && an.songs.length ? `
        <div class="card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-family:var(--font-display);font-size:17px;">Songs &amp; Music</div>
          ${an.songs.map((sg) => `
            <div class="small"><strong>♪ ${esc(sg.title)}</strong> <span class="muted">(${esc(sg.artist)})</span> — ${esc(sg.bozRole)}</div>
          `).join('')}
        </div>
      ` : ''}

      ${an.tips && an.tips.length ? `
        <div class="card" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-family:var(--font-display);font-size:17px;">Props, Cues &amp; Comedy Beats</div>
          <ul class="bullet-list small">${an.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
        </div>
      ` : ''}
    </main>
  `;
}

function renderRehearsalScreen() {
  const tabs = `
    <div class="seg-tabs" role="tablist">
      <button class="seg-tab ${ui.rehearsalTab === 'cards' ? 'active' : ''}" data-action="set-tab" data-tab="cards">Cue cards</button>
      <button class="seg-tab ${ui.rehearsalTab === 'run' ? 'active' : ''}" data-action="set-tab" data-tab="run">Run scene</button>
      <button class="seg-tab ${ui.rehearsalTab === 'script' ? 'active' : ''}" data-action="set-tab" data-tab="script">Full script</button>
    </div>
  `;

  let body = '';
  let hasStickyBar = false;
  if (ui.rehearsalTab === 'cards') {
    if (ui.sessionComplete) {
      body = renderTodayDoneCard();
    } else {
      const deck = getActiveDeck();
      hasStickyBar = deck.length > 0;
      body = renderCueCardsTab(deck);
    }
  } else if (ui.rehearsalTab === 'run') {
    body = renderRunSceneTab();
  } else {
    hasStickyBar = true;
    body = renderFullScriptTab();
  }

  return `<main class="main-content ${hasStickyBar ? 'with-sticky-bar' : ''}">${tabs}${body}</main>`;
}

function renderTodayDoneCard() {
  const doneCount = ui.sessionDoneIds.size;
  const missedCount = ui.sessionMissedIds.size;
  const today = localEpochDay();
  const offBookDay = parseIsoDay(state.offBookDate);
  const allCards = generateCueCards(null);
  const plan = buildDailyPlan(allCards, state.cardMemory, today, offBookDay);
  const dueTomorrow = allCards.filter((c) => state.cardMemory[c.id]?.dueDay === today + 1).length;

  return `
    <div class="card card-emphasis" style="display:flex;flex-direction:column;gap:12px;padding:20px;">
      <div style="font-family:var(--font-display);font-size:21px;">Today’s practice is done</div>
      <p class="small" style="margin:0;">You went over <strong>${doneCount}</strong> ${doneCount === 1 ? 'line' : 'lines'}.</p>
      ${missedCount > 0 ? `
        <p class="small muted" style="margin:0;">${missedCount} ${missedCount === 1 ? 'line' : 'lines'} needed another look. One more go while they are fresh?</p>
        <button class="btn btn-primary" data-action="session-retry-missed">Go over ${missedCount === 1 ? 'it' : `those ${missedCount}`} again</button>
        <button class="btn btn-outline" data-action="session-finish">Done for now</button>
      ` : `
        <p class="small muted" style="margin:0;">Every one came back. ${dueTomorrow} due tomorrow${plan.unseenCount ? ` · ${plan.unseenCount} unseen remaining` : ''}.</p>
        <button class="btn btn-primary" data-action="session-finish">Done</button>
      `}
    </div>
  `;
}

function renderCueCardsTab(deck) {
  const sceneOptions = payload.script.scenes.map((sc) =>
    `<option value="${sc.number}" ${ui.rehearsalSceneFilter === sc.number ? 'selected' : ''}>S${sc.number}: ${esc(sc.shortTitle)}</option>`
  ).join('');

  const filterBar = `
    <div style="display:flex;gap:8px;align-items:center;">
      <select id="scene-filter-select" class="input-field" style="flex:1;min-height:40px;padding:6px 10px;font-family:var(--font-ui);font-size:14px;">
        <option value="" ${ui.rehearsalSceneFilter == null ? 'selected' : ''}>All scenes (${generateCueCards(null).length})</option>
        ${sceneOptions}
      </select>
      ${canSpeak() ? `<button class="pill-btn ${ui.listenThrough ? 'badge-accent' : ''}" data-action="toggle-listen-through">${ui.listenThrough ? '⏹ Stop' : '🎧 Listen'}</button>` : ''}
      <button class="pill-btn" data-action="toggle-options">${ui.optionsOpen ? 'Hide' : 'Options'}</button>
    </div>
  `;

  const optionsDrawer = ui.optionsOpen ? `
    <div class="card" style="display:flex;flex-direction:column;gap:10px;">
      <div>
        <div class="tiny muted" style="margin-bottom:4px;">Deck filter</div>
        <div class="chip-row">
          <button class="chip ${ui.cardDeckMode === 'all' ? 'active' : ''}" data-action="set-deck-mode" data-mode="all">All cards</button>
          <button class="chip ${ui.cardDeckMode === 'today' ? 'active' : ''}" data-action="set-deck-mode" data-mode="today">Today’s plan</button>
          <button class="chip ${ui.cardDeckMode === 'shaky' ? 'active' : ''}" data-action="set-deck-mode" data-mode="shaky">Shaky only</button>
        </div>
      </div>
      <div>
        <div class="tiny muted" style="margin-bottom:4px;">Prompt style</div>
        <div class="chip-row">
          <button class="chip ${state.promptStyle === 'cue' ? 'active' : ''}" data-action="set-prompt-style" data-style="cue">Cue only</button>
          <button class="chip ${state.promptStyle === 'first' ? 'active' : ''}" data-action="set-prompt-style" data-style="first">First letters</button>
          <button class="chip ${state.promptStyle === 'half' ? 'active' : ''}" data-action="set-prompt-style" data-style="half">Half blanked</button>
        </div>
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;">
        <div>
          <div class="tiny muted" style="margin-bottom:4px;">Practice unit</div>
          <div class="chip-row">
            <button class="chip ${state.practiceUnit === 'speech' ? 'active' : ''}" data-action="set-unit" data-unit="speech">Whole speech</button>
            <button class="chip ${state.practiceUnit === 'sentence' ? 'active' : ''}" data-action="set-unit" data-unit="sentence">Sentence</button>
          </div>
        </div>
        <div>
          <div class="tiny muted" style="margin-bottom:4px;">Cue lines shown</div>
          <div class="chip-row">
            ${[1, 2, 3].map((n) => `<button class="chip ${state.cueContext === n ? 'active' : ''}" data-action="set-context" data-n="${n}">${n}</button>`).join('')}
          </div>
        </div>
      </div>
      <div class="chip-row">
        <button class="chip ${state.includeEnsemble ? 'active' : ''}" data-action="toggle-ensemble">
          ${state.includeEnsemble ? '✓ Including on-stage ensemble' : 'Solo &amp; shared lines only'}
        </button>
        ${canSpeak() ? `
          <button class="chip ${ui.listenReadsMyLines ? 'active' : ''}" data-action="toggle-listen-my-lines">
            ${ui.listenReadsMyLines ? '✓ Listen-through reads my lines' : 'Listen-through pauses for me'}
          </button>
        ` : ''}
      </div>
    </div>
  ` : '';

  if (!deck.length) {
    return `${filterBar}${optionsDrawer}<div class="card"><p class="small muted" style="margin:0;">No lines match this scene/filter for ${esc(roleDisplayName())}.</p></div>`;
  }

  if (ui.cardIndex >= deck.length) ui.cardIndex = deck.length - 1;
  if (ui.cardIndex < 0) ui.cardIndex = 0;
  const card = deck[ui.cardIndex];
  const an = payload.analysis.scenes[card.sceneNumber - 1];
  const status = getCardStatus(card.id);
  const statusBadge = status === 'learned'
    ? '<span class="badge badge-ok">Learned</span>'
    : status === 'shaky'
      ? '<span class="badge badge-spot">Shaky</span>'
      : '<span class="badge">New</span>';

  const briefingHeader = `
    <div class="card" style="padding:10px 12px;">
      <button style="width:100%;display:flex;justify-content:space-between;align-items:center;gap:8px;text-align:left;" data-action="toggle-brief-card">
        <span class="small" style="font-weight:600;">${esc(card.sceneHeading)}</span>
        <span class="tiny muted">${ui.briefExpanded ? 'Hide recap ▲' : 'Recap ▼'}</span>
      </button>
      ${ui.briefExpanded ? `<div class="small muted" style="margin-top:6px;">${esc(an.recap)}</div>` : ''}
    </div>
  `;

  const gapHtml = card.gapBlocks.length ? `
    <div>
      <button class="tiny" style="color:var(--accent);font-weight:600;min-height:32px;" data-action="toggle-gap">
        ${ui.gapExpanded ? 'Hide what happens before ▲' : `Read what happens before (${card.gapBlocks.length} blocks) ▼`}
      </button>
      ${ui.gapExpanded ? `
        <div style="margin-top:6px;padding:8px 10px;border-radius:8px;background:var(--bg-low);border:1px solid var(--rule-soft);display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;">
          ${card.gapBlocks.map((gb) => gb.type === 'direction'
            ? `<div class="stage-dir">${esc(gb.text)}</div>`
            : gb.type === 'song'
              ? `<div class="tiny" style="font-weight:700;">♪ ${esc(gb.title)}</div>`
              : `<div class="tiny"><strong>${esc(gb.displayCharacter || gb.character)}:</strong> ${esc(gb.spokenText)}</div>`
          ).join('')}
        </div>
      ` : ''}
    </div>
  ` : '';

  const cueHtml = card.cueLines.length
    ? card.cueLines.map((cl) => `
        <div class="cue-line-block" style="${card.cueIsEcho ? 'opacity:0.65;' : ''}">
          <span class="speaker-tag">${card.cueIsEcho ? 'Previous sentence' : esc(cl.displayCharacter || cl.character)}</span>
          <div class="script-text">${esc(cl.spokenText || cl.text)}</div>
        </div>
      `).join('')
    : `<div class="small muted" style="font-style:italic;">You open this exchange.</div>`;

  // Target line hint on front face
  let hintDisplay = '';
  if (state.promptStyle === 'first') hintDisplay = buildFirstLettersHint(card.spokenTarget, ui.peekWordCount);
  else if (state.promptStyle === 'half') hintDisplay = buildHalfBlankedHint(card.spokenTarget, ui.peekWordCount);
  else if (ui.peekWordCount > 0) hintDisplay = buildPeekPrefixHint(card.spokenTarget, ui.peekWordCount);

  const cueSpeakText = card.cueLines.map((c) => c.spokenText || c.text).join(' ');
  const totalWords = card.spokenTarget.trim().split(/\s+/).filter(Boolean).length;
  const userNote = state.notes[card.blockId];
  const statusBorderClass = status === 'learned' ? 'status-learned' : status === 'shaky' ? 'status-shaky' : '';
  const slideAnimClass = ui.cardSlideDir === 'next' ? 'slide-in-next' : ui.cardSlideDir === 'prev' ? 'slide-in-prev' : '';
  ui.cardSlideDir = '';

  const cardSurface = `
    <div class="cue-deck-stage">
      <div class="cue-swipe-wrap ${slideAnimClass}" id="swipe-card">
        <div class="cue-card-flipper ${ui.cardRevealed ? 'is-flipped' : ''}" id="cue-flipper" data-action="toggle-reveal" role="button" tabindex="0">

          <!-- FRONT FACE: CUE + PROMPT -->
          <div class="card cue-face cue-face-front ${statusBorderClass}">
            <div style="display:flex;flex-direction:column;gap:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                  <span class="speaker-tag mine">${card.cueIsEcho ? 'JUST SAID' : 'CUE'}</span>
                  ${statusBadge}
                  <span class="badge">p${card.page}</span>
                  ${card.targetBlock.isLyrics ? '<span class="badge badge-spot">♪ SONG</span>' : ''}
                  ${card.sentenceCount > 1 ? `<span class="badge">Sentence ${card.sentenceNumber}/${card.sentenceCount}</span>` : ''}
                </div>
                ${canSpeak() && cueSpeakText ? `<button class="pill-btn" style="min-height:34px;font-size:12px;" data-action="speak-cue">🔊 Cue</button>` : ''}
              </div>

              ${gapHtml}
              ${card.precedingDir ? `<div class="stage-dir">[${esc(card.precedingDir)}]</div>` : ''}
              ${cueHtml}
            </div>

            <div style="display:flex;flex-direction:column;gap:8px;">
              <hr class="cue-divider">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <span class="speaker-tag mine">
                  YOUR LINE · ${esc(card.targetBlock.displayCharacter || card.targetBlock.character)}
                  ${card.sentenceCount > 1 ? ` · ${card.sentenceNumber}/${card.sentenceCount}` : ''}
                </span>
                ${state.promptStyle === 'cue'
                  ? `<button class="btn btn-outline btn-sm" data-action="${ui.peekWordCount < totalWords ? 'peek-word' : 'toggle-reveal'}">${ui.peekWordCount < totalWords ? 'Peek word' : 'Turn over'}</button>`
                  : ''}
              </div>
              ${hintDisplay
                ? `<div class="hint-text">${esc(hintDisplay)}</div>`
                : `<div class="small muted" style="font-style:italic;">Say it aloud, then tap the card to see it.</div>`
              }
              <div class="tiny muted" style="text-align:center;margin-top:2px;">Tap the card to reveal your line</div>
            </div>
          </div>

          <!-- BACK FACE: REVEALED LINE -->
          <div class="card cue-face cue-face-back ${statusBorderClass}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <span class="speaker-tag mine">${esc(card.targetBlock.displayCharacter || card.targetBlock.character)}${card.sentenceCount > 1 ? ` · ${card.sentenceNumber}/${card.sentenceCount}` : ''}</span>
                ${card.targetBlock.isLyrics ? '<span class="badge badge-spot">♪ Sung</span>' : ''}
              </div>
              <div style="display:flex;gap:6px;">
                <button class="btn btn-outline btn-sm" data-action="open-note" data-block="${card.blockId}">${userNote ? 'Edit note' : '+ Note'}</button>
                <button class="btn btn-outline btn-sm" data-action="jump-to-script" data-scene="${card.sceneNumber}">In script →</button>
              </div>
            </div>

            <div style="flex:1;display:flex;flex-direction:column;justify-content:center;gap:10px;padding:8px 0;">
              ${card.targetBlock.parenthetical ? `<div class="stage-dir">${esc(card.targetBlock.parenthetical)}</div>` : ''}
              <div class="script-text" style="font-size:19px;line-height:1.55;">${esc(card.spokenTarget)}</div>
              ${userNote ? `<div class="note-chip">📝 ${esc(userNote)}</div>` : ''}
            </div>

            <div class="tiny muted" style="text-align:center;">Tap the card to see the cue again</div>
          </div>

        </div>
      </div>
    </div>
  `;

  const stickyBar = `
    <div class="sticky-bar">
      <div class="sticky-bar-inner">
        <div class="grade-row">
          <button class="btn btn-outline" style="border-color:var(--accent);color:var(--accent);" data-action="grade-card" data-recall="FORGOT">Forgot</button>
          <button class="btn btn-spot" data-action="grade-card" data-recall="SHAKY">Shaky</button>
          <button class="btn btn-ok" data-action="grade-card" data-recall="KNEW">Got it</button>
        </div>
        <div class="nav-row">
          <button class="pill-btn" data-action="prev-card" ${ui.cardIndex === 0 ? 'disabled' : ''}>← Prev</button>
          <span class="small muted">Card ${ui.cardIndex + 1} of ${deck.length}</span>
          <button class="pill-btn" data-action="next-card" ${ui.cardIndex >= deck.length - 1 ? 'disabled' : ''}>Next →</button>
        </div>
      </div>
    </div>
  `;

  return `${filterBar}${optionsDrawer}${briefingHeader}${cardSurface}${stickyBar}`;
}

function renderRunSceneTab() {
  const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
  const sc = payload.script.scenes[scNum - 1];
  const blocks = sc.blocks;
  if (ui.runIndex >= blocks.length) ui.runIndex = blocks.length - 1;
  if (ui.runIndex < 0) ui.runIndex = 0;

  const sceneOpts = payload.script.scenes.map((s) =>
    `<option value="${s.number}" ${s.number === scNum ? 'selected' : ''}>S${s.number}: ${esc(s.shortTitle)}</option>`
  ).join('');

  // Advance automatically past non-dialogue up to next dialogue/mine, or render up to ui.runIndex + lookahead
  const currentBlk = blocks[ui.runIndex];
  const currentIsMine = currentBlk && isLineMine(sc, currentBlk);
  const visible = blocks.slice(Math.max(0, ui.runIndex - 6), ui.runIndex + 1);

  const controls = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <select id="run-scene-select" class="input-field" style="flex:1;min-height:40px;padding:6px 10px;font-family:var(--font-ui);font-size:14px;">
        ${sceneOpts}
      </select>
      ${canSpeak() ? `<button class="pill-btn ${ui.runReadAloud ? 'badge-accent' : ''}" data-action="toggle-run-aloud">${ui.runReadAloud ? '🔊 Partners on' : '🔇 Read aloud'}</button>` : ''}
      <button class="pill-btn" data-action="run-restart">Restart</button>
    </div>
  `;

  const feed = visible.map((b, relIdx) => {
    const absIdx = Math.max(0, ui.runIndex - 6) + relIdx;
    const isCurrent = absIdx === ui.runIndex;
    const mine = isLineMine(sc, b);

    if (b.type === 'song') {
      return `<div class="song-banner"><span>♪ <strong>${esc(b.title)}</strong> (${esc(b.artist)})</span><span class="tiny muted">p${b.page}</span></div>`;
    }
    if (b.type === 'direction') {
      return `<div class="script-block"><div class="stage-dir">${esc(b.text)}</div></div>`;
    }
    const showText = !mine || !isCurrent || ui.runRevealed;
    return `
      <div class="script-block ${mine ? 'mine' : ''} ${isCurrent ? 'current-run' : ''}" ${isCurrent && mine && !ui.runRevealed ? 'data-action="run-reveal"' : ''}>
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <span class="speaker-tag ${mine ? 'mine' : ''}">${esc(b.displayCharacter || b.character)}${b.parenthetical ? ` ${esc(b.parenthetical)}` : ''}</span>
          <span class="tiny muted">p${b.page}</span>
        </div>
        ${showText
          ? `<div class="script-text ${isCurrent && mine && ui.runRevealed ? 'run-reveal-pop' : ''}">${esc(b.spokenText || b.text)}</div>`
          : `<div class="hidden-line-mask">Your line — tap to reveal</div>`
        }
      </div>
    `;
  }).join('');

  const atEnd = ui.runIndex >= blocks.length - 1 && (!currentIsMine || ui.runRevealed);

  const actionBar = atEnd
    ? `<div class="card" style="text-align:center;display:flex;flex-direction:column;gap:8px;">
         <strong>End of ${esc(sc.heading)}</strong>
         <div class="btn-row" style="justify-content:center;">
           <button class="btn btn-primary" data-action="run-restart">Run again</button>
           ${scNum < 17 ? `<button class="btn btn-secondary" data-action="run-next-scene" data-scene="${scNum + 1}">Next scene →</button>` : ''}
         </div>
       </div>`
    : currentIsMine
      ? (ui.runRevealed
          ? `<div class="btn-row">
               <button class="btn btn-outline btn-grow" data-action="run-grade" data-learned="0">Not yet</button>
               <button class="btn btn-ok btn-grow" data-action="run-grade" data-learned="1">Got it →</button>
             </div>`
          : `<button class="btn btn-primary" style="width:100%;" data-action="run-reveal">Reveal my line</button>`)
      : `<div class="btn-row">
           <button class="btn btn-outline" data-action="run-prev" ${ui.runIndex === 0 ? 'disabled' : ''}>← Back</button>
           <button class="btn btn-primary btn-grow" data-action="run-step">Next cue →</button>
         </div>`;

  return `${controls}<div style="display:flex;flex-direction:column;gap:8px;">${feed}</div>${actionBar}`;
}

function getScriptJumpIds(sc) {
  const roles = state.selectedRoles.map((r) => r.toLowerCase());
  const ids = [];
  for (const b of sc.blocks) {
    if (b.type === 'dialogue' && isLineMine(sc, b)) {
      ids.push(b.id);
    } else if (b.type === 'direction') {
      const low = b.text.toLowerCase();
      if (roles.some((r) => low.includes(r))) ids.push(b.id);
    }
  }
  return ids;
}

function renderFullScriptTab() {
  const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
  const sc = payload.script.scenes[scNum - 1];
  const jumpIds = getScriptJumpIds(sc);
  const sceneOpts = payload.script.scenes.map((s) =>
    `<option value="${s.number}" ${s.number === scNum ? 'selected' : ''}>S${s.number}: ${esc(s.shortTitle)}</option>`
  ).join('');

  const bar = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <select id="full-scene-select" class="input-field" style="flex:1;min-height:40px;padding:6px 10px;font-family:var(--font-ui);font-size:14px;">
        ${sceneOpts}
      </select>
      <button class="pill-btn ${ui.scriptHideMine ? 'badge-accent' : ''}" data-action="toggle-hide-mine">
        ${ui.scriptHideMine ? '🙈 Hiding mine' : '👁 Hide mine'}
      </button>
    </div>
  `;

  let lastPage = null;
  const blocksHtml = sc.blocks.map((b) => {
    let pageMarker = '';
    if (b.page !== lastPage) {
      lastPage = b.page;
      const pageArts = media?.byPage?.[b.page] || [];
      const pageArtHtml = pageArts.map((a) => `
        <button class="script-art-wrap" style="width:100%;" data-action="view-art" data-art-id="${esc(a.id)}">
          <img src="${a.src}" alt="Page ${b.page} stage art" loading="lazy">
        </button>
      `).join('');
      pageMarker = `<div class="section-label" style="margin-top:8px;">Page ${b.page}</div>${pageArtHtml}`;
    }
    if (b.type === 'song') {
      return `${pageMarker}<div class="song-banner" id="blk-${b.id}"><span>♪ <strong>${esc(b.title)}</strong> ${b.artist ? `— ${esc(b.artist)}` : ''}</span><span class="badge">${esc(b.kind)}</span></div>`;
    }
    if (b.type === 'direction') {
      return `${pageMarker}<div class="script-block" id="blk-${b.id}"><div class="stage-dir">${esc(b.text)}</div></div>`;
    }
    const mine = isLineMine(sc, b);
    const isCut = !!state.cuts[b.id];
    const hidden = mine && ui.scriptHideMine && !ui.scriptPeekIds.has(b.id);
    const note = state.notes[b.id];
    return `${pageMarker}
      <div class="script-block ${mine ? 'mine' : ''} ${isCut ? 'is-cut' : ''}" id="blk-${b.id}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="speaker-tag ${mine ? 'mine' : ''}">${esc(b.displayCharacter || b.character)}${b.parenthetical ? ` <span style="font-weight:400;text-transform:none;">${esc(b.parenthetical)}</span>` : ''}</span>
          <div style="display:flex;gap:6px;align-items:center;">
            ${b.isLyrics ? '<span class="tiny muted">♪</span>' : ''}
            <button class="tiny muted" data-action="open-note" data-block="${b.id}" style="padding:2px 6px;">${note ? '📝' : '+Note'}</button>
            <button class="tiny muted" data-action="toggle-cut" data-block="${b.id}" style="padding:2px 6px;">${isCut ? 'Uncut' : 'Cut'}</button>
            ${mine
              ? `<button class="tiny" style="color:var(--accent);font-weight:600;padding:2px 6px;" data-action="jump-card-for-block" data-block="${b.id}" data-scene="${sc.number}">Card</button>
                 <button class="tiny muted" data-action="release-line" data-block="${b.id}" style="padding:2px 6px;">Drop</button>`
              : `<button class="tiny muted" data-action="claim-line" data-block="${b.id}" style="padding:2px 6px;">Take</button>`
            }
          </div>
        </div>
        ${hidden
          ? `<button class="hidden-line-mask" data-action="peek-script-line" data-block="${b.id}">Tap to peek line</button>`
          : `<div class="script-text">${esc(b.spokenText || b.text)}</div>`
        }
        ${note ? `<div class="note-chip">📝 ${esc(note)}</div>` : ''}
      </div>
    `;
  }).join('');

  const pager = `
    <div class="nav-row" style="margin-top:8px;">
      <button class="pill-btn" data-action="script-scene-nav" data-scene="${scNum - 1}" ${scNum <= 1 ? 'disabled' : ''}>← Scene ${scNum - 1}</button>
      <span class="tiny muted">Scene ${scNum} of 17</span>
      <button class="pill-btn" data-action="script-scene-nav" data-scene="${scNum + 1}" ${scNum >= 17 ? 'disabled' : ''}>Scene ${scNum + 1} →</button>
    </div>
  `;

  const stickyJump = `
    <div class="sticky-bar">
      <div class="sticky-bar-inner">
        <div class="nav-row">
          <button class="pill-btn" data-action="script-jump-mine" data-dir="prev" ${!jumpIds.length ? 'disabled' : ''}>← Prev mine</button>
          <span class="small muted">${jumpIds.length ? `${jumpIds.length} cues/lines` : 'No lines in scene'}</span>
          <button class="pill-btn" data-action="script-jump-mine" data-dir="next" ${!jumpIds.length ? 'disabled' : ''}>Next mine →</button>
        </div>
      </div>
    </div>
  `;

  return `${bar}<div style="display:flex;flex-direction:column;gap:6px;">${blocksHtml}</div>${pager}${stickyJump}`;
}

function renderModal() {
  if (ui.modal.type === 'art') {
    const item = media?.byId?.[ui.modal.artId];
    if (!item) return '';
    return `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-sheet">
          <div class="modal-header">
            <strong style="font-family:var(--font-display);font-size:18px;">${item.page === 1 ? 'Show Artwork' : `Stage Backdrop · Page ${item.page}`}</strong>
            <button class="pill-btn" data-action="close-modal">Close</button>
          </div>
          <img class="lightbox-img" src="${item.src}" alt="Stage artwork page ${item.page}">
        </div>
      </div>
    `;
  }

  if (ui.modal.type === 'note') {
    const blkId = ui.modal.blockId;
    const existing = state.notes[blkId] || '';
    return `
      <div class="modal-backdrop" data-action="close-modal-backdrop">
        <div class="modal-sheet">
          <div class="modal-header">
            <strong style="font-family:var(--font-display);font-size:18px;">Line note</strong>
            <button class="pill-btn" data-action="close-modal">Close</button>
          </div>
          <textarea id="note-textarea" class="input-field" rows="4" placeholder="Blocking, intonation, prop cue…">${esc(existing)}</textarea>
          <div class="btn-row">
            ${existing ? `<button class="btn btn-outline" data-action="delete-note" data-block="${blkId}">Delete</button>` : ''}
            <button class="btn btn-primary btn-grow" data-action="save-note" data-block="${blkId}">Save note</button>
          </div>
        </div>
      </div>
    `;
  }

  // Settings & Role Switcher modal
  const mainRoles = payload.script.characters.filter((c) => !c.isEnsembleGroup).slice(0, 22);
  const rolesChips = mainRoles.map((c) => {
    const sel = state.selectedRoles.includes(c.name);
    return `<button class="chip ${sel ? 'active' : ''}" data-action="toggle-role" data-role="${esc(c.name)}">${esc(c.name)} <span class="tiny" style="opacity:.75;">(${c.lineCount})</span></button>`;
  }).join('');

  return `
    <div class="modal-backdrop" data-action="close-modal-backdrop">
      <div class="modal-sheet">
        <div class="modal-header">
          <strong style="font-family:var(--font-display);font-size:18px;">Role &amp; Settings</strong>
          <button class="pill-btn" data-action="close-modal">Done</button>
        </div>

        <div>
          <div class="section-label" style="margin-bottom:6px;">Who are you playing?</div>
          <div class="chip-row">${rolesChips}</div>
          ${!isDefaultTrack() ? `<button class="btn btn-outline btn-sm" style="margin-top:8px;" data-action="reset-role-default">Reset to ${esc(payload.analysis.characterName)}</button>` : ''}
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;">
          <div class="section-label">Ensemble &amp; Theme</div>
          <button class="chip ${state.includeEnsemble ? 'active' : ''}" data-action="toggle-ensemble">
            ${state.includeEnsemble ? '✓ Include on-stage ensemble (ALL / group lines)' : 'Solo &amp; shared lines only'}
          </button>
          <button class="chip ${state.includeOffstageEnsemble ? 'active' : ''}" data-action="toggle-offstage-ens">
            ${state.includeOffstageEnsemble ? '✓ Also include offstage ensemble lines' : 'Exclude offstage ensemble lines'}
          </button>
          <button class="btn btn-secondary" data-action="toggle-theme">
            Theme: ${state.theme === 'curtain' ? 'Curtain (Dark backstage)' : 'Script (Warm paper)'}
          </button>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--rule-soft);">
          <div class="section-label">Access Code (for iPhone Home Screen)</div>
          <div class="btn-row">
            <button class="btn btn-outline btn-grow" data-action="copy-code">Copy access code</button>
            <button class="btn btn-outline" data-action="toggle-show-code">${ui.showCodeInModal ? 'Hide' : 'Show'}</button>
          </div>
          ${ui.showCodeInModal ? `<div class="input-field" style="user-select:all;-webkit-user-select:all;">${esc(activeCode)}</div>` : ''}
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--rule-soft);">
          <div class="section-label">Progress Backup</div>
          <div class="btn-row">
            <button class="btn btn-outline btn-grow" data-action="export-backup">Export progress</button>
            <label class="btn btn-outline btn-grow" style="cursor:pointer;">
              Restore progress
              <input type="file" id="import-backup-input" accept=".json,application/json" style="display:none;">
            </label>
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--rule-soft);">
          ${!ui.confirmReset
            ? `<button class="btn btn-outline" style="color:var(--accent);border-color:var(--accent);" data-action="ask-reset">Reset rehearsal progress</button>`
            : `<div class="btn-row">
                 <button class="btn btn-outline btn-grow" data-action="cancel-reset">Cancel</button>
                 <button class="btn btn-primary btn-grow" data-action="confirm-reset">Yes, erase progress</button>
               </div>`
          }
        </div>
      </div>
    </div>
  `;
}

// --- Event Binding ---

function bindUnlockEvents() {
  const form = document.getElementById('unlock-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = document.getElementById('unlock-input').value.trim();
    if (!val) {
      ui.unlockError = 'Please enter the access code.';
      render();
      return;
    }
    await attemptUnlock(val);
  });
}

function advanceRunToInteresting(sc, startIdx) {
  let idx = startIdx;
  while (idx < sc.blocks.length - 1) {
    const b = sc.blocks[idx];
    if (b.type === 'dialogue') break;
    idx++;
  }
  return idx;
}

function bindAppEvents() {
  const dateInput = document.getElementById('offbook-date-input');
  if (dateInput) {
    dateInput.addEventListener('change', (e) => {
      state.offBookDate = e.target.value;
      saveState();
      render();
    });
  }

  const sceneSel = document.getElementById('scene-filter-select');
  if (sceneSel) {
    sceneSel.addEventListener('change', (e) => {
      ui.rehearsalSceneFilter = e.target.value ? Number(e.target.value) : null;
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      ui.gapExpanded = false;
      render();
    });
  }

  const runSel = document.getElementById('run-scene-select');
  if (runSel) {
    runSel.addEventListener('change', (e) => {
      const n = Number(e.target.value);
      ui.rehearsalSceneFilter = n;
      ui.activeSceneNumber = n;
      ui.runIndex = advanceRunToInteresting(payload.script.scenes[n - 1], 0);
      ui.runRevealed = false;
      stopSpeech();
      render();
    });
  }

  const fullSel = document.getElementById('full-scene-select');
  if (fullSel) {
    fullSel.addEventListener('change', (e) => {
      const n = Number(e.target.value);
      ui.rehearsalSceneFilter = n;
      ui.activeSceneNumber = n;
      render();
      window.scrollTo(0, 0);
    });
  }

  const backupIn = document.getElementById('import-backup-input');
  if (backupIn) {
    backupIn.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data || typeof data.cardMemory !== 'object') throw new Error('Invalid progress file');
        state = { ...defaultState(), ...state, ...data };
        saveState();
        ui.modal = null;
        render();
        showToast('Progress restored');
      } catch {
        showToast('Could not read progress file');
      }
    });
  }

  if (ui.scrollToBlockId) {
    const id = ui.scrollToBlockId;
    ui.scrollToBlockId = null;
    requestAnimationFrame(() => {
      const el = document.getElementById(`blk-${id}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('jump-flash');
      }
    });
  }

  // Touch swipe with live drag feedback on cue card
  const swipeCard = document.getElementById('swipe-card');
  if (swipeCard) {
    let startX = 0;
    let startY = 0;
    let dragging = false;
    let lockedVertical = false;
    swipeCard.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      dragging = false;
      lockedVertical = false;
    }, { passive: true });
    swipeCard.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1 || lockedVertical) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!dragging) {
        if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
          lockedVertical = true;
          return;
        }
        if (Math.abs(dx) > 10) {
          dragging = true;
          swipeCard.classList.add('dragging');
        }
      }
      if (dragging) {
        const tilt = (dx * 0.018).toFixed(2);
        const fade = Math.max(0.55, 1 - Math.abs(dx) / 420);
        swipeCard.style.transform = `translateX(${dx}px) rotate(${tilt}deg)`;
        swipeCard.style.opacity = String(fade);
      }
    }, { passive: true });
    swipeCard.addEventListener('touchend', (e) => {
      if (e.changedTouches.length !== 1) return;
      swipeCard.classList.remove('dragging');
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      const deck = getActiveDeck();
      if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx < 0 && ui.cardIndex < deck.length - 1) {
          stopAllPlayback();
          slideToCard(ui.cardIndex + 1, 'next', swipeCard);
          return;
        } else if (dx > 0 && ui.cardIndex > 0) {
          stopAllPlayback();
          slideToCard(ui.cardIndex - 1, 'prev', swipeCard);
          return;
        }
      }
      swipeCard.style.transform = '';
      swipeCard.style.opacity = '';
    }, { passive: true });
  }
}

function slideToCard(nextIndex, dir, swipeEl = document.getElementById('swipe-card'), onDone = null) {
  const commit = () => {
    ui.cardIndex = nextIndex;
    ui.cardRevealed = false;
    ui.peekWordCount = 0;
    ui.gapExpanded = false;
    ui.cardSlideDir = dir;
    render();
    if (onDone) onDone();
  };
  if (swipeEl) {
    swipeEl.classList.remove('dragging', 'slide-in-next', 'slide-in-prev');
    swipeEl.style.transform = dir === 'next' ? 'translateX(-64px)' : 'translateX(64px)';
    swipeEl.style.opacity = '0.2';
    setTimeout(commit, 130);
  } else {
    commit();
  }
}

document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const action = target.getAttribute('data-action');

  if (action === 'close-modal-backdrop' && e.target !== target) return;

  switch (action) {
    case 'back':
      stopAllPlayback();
      ui.sessionActive = false;
      ui.sessionComplete = false;
      if (ui.screen === 'rehearsal' && ui.rehearsalSceneFilter) {
        ui.activeSceneNumber = ui.rehearsalSceneFilter;
        ui.screen = 'scene';
      } else {
        ui.screen = 'overview';
      }
      render();
      window.scrollTo(0, 0);
      break;

    case 'toggle-theme':
      state.theme = state.theme === 'curtain' ? 'script' : 'curtain';
      saveState();
      render();
      break;

    case 'open-settings':
      ui.confirmReset = false;
      ui.showCodeInModal = false;
      ui.modal = { type: 'settings' };
      render();
      break;

    case 'close-modal':
    case 'close-modal-backdrop':
      ui.modal = null;
      render();
      break;

    case 'dismiss-ios-tip':
      state.dismissedIosTip = true;
      saveState();
      render();
      break;

    case 'open-brief':
      ui.screen = 'brief';
      render();
      window.scrollTo(0, 0);
      break;

    case 'open-scene':
      ui.activeSceneNumber = Number(target.getAttribute('data-scene'));
      ui.screen = 'scene';
      render();
      window.scrollTo(0, 0);
      break;

    case 'toggle-offstage': {
      const k = target.getAttribute('data-key');
      if (ui.expandedOffstageGroups.has(k)) ui.expandedOffstageGroups.delete(k);
      else ui.expandedOffstageGroups.add(k);
      render();
      break;
    }

    case 'start-rehearsal': {
      stopAllPlayback();
      const mode = target.getAttribute('data-mode') || 'all';
      ui.cardDeckMode = mode;
      ui.rehearsalSceneFilter = null;
      ui.rehearsalTab = 'cards';
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      ui.gapExpanded = false;
      ui.sessionDoneIds = new Set();
      ui.sessionMissedIds = new Set();
      ui.sessionComplete = false;
      if (mode === 'today') {
        const all = generateCueCards(null);
        const plan = buildDailyPlan(all, state.cardMemory, localEpochDay(), parseIsoDay(state.offBookDate));
        ui.sessionCardIds = [...plan.cardIds];
        ui.sessionActive = ui.sessionCardIds.length > 0;
      } else {
        ui.sessionCardIds = [];
        ui.sessionActive = false;
      }
      ui.screen = 'rehearsal';
      render();
      window.scrollTo(0, 0);
      break;
    }

    case 'rehearse-scene': {
      stopAllPlayback();
      const scNum = Number(target.getAttribute('data-scene'));
      const tab = target.getAttribute('data-tab') || 'cards';
      ui.activeSceneNumber = scNum;
      ui.rehearsalSceneFilter = scNum;
      ui.rehearsalTab = tab;
      ui.cardDeckMode = 'all';
      ui.sessionActive = false;
      ui.sessionComplete = false;
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      ui.gapExpanded = false;
      ui.runIndex = advanceRunToInteresting(payload.script.scenes[scNum - 1], 0);
      ui.runRevealed = false;
      ui.screen = 'rehearsal';
      render();
      window.scrollTo(0, 0);
      break;
    }

    case 'set-tab':
      stopAllPlayback();
      ui.rehearsalTab = target.getAttribute('data-tab');
      if (ui.rehearsalTab === 'run') {
        const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
        ui.rehearsalSceneFilter = scNum;
        ui.runIndex = advanceRunToInteresting(payload.script.scenes[scNum - 1], 0);
        ui.runRevealed = false;
      }
      render();
      break;

    case 'toggle-options':
      ui.optionsOpen = !ui.optionsOpen;
      render();
      break;

    case 'set-deck-mode':
      ui.cardDeckMode = target.getAttribute('data-mode');
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      render();
      break;

    case 'set-prompt-style':
      state.promptStyle = target.getAttribute('data-style');
      saveState();
      render();
      break;

    case 'set-unit':
      state.practiceUnit = target.getAttribute('data-unit');
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      saveState();
      render();
      break;

    case 'set-context':
      state.cueContext = Number(target.getAttribute('data-n'));
      saveState();
      render();
      break;

    case 'toggle-ensemble':
      state.includeEnsemble = !state.includeEnsemble;
      ui.cardIndex = 0;
      saveState();
      render();
      break;

    case 'toggle-offstage-ens':
      state.includeOffstageEnsemble = !state.includeOffstageEnsemble;
      ui.cardIndex = 0;
      saveState();
      render();
      break;

    case 'toggle-brief-card':
      ui.briefExpanded = !ui.briefExpanded;
      render();
      break;

    case 'toggle-gap':
      ui.gapExpanded = !ui.gapExpanded;
      render();
      break;

    case 'toggle-reveal': {
      ui.cardRevealed = !ui.cardRevealed;
      const flipper = document.getElementById('cue-flipper');
      if (flipper) {
        flipper.classList.toggle('is-flipped', ui.cardRevealed);
      } else {
        render();
      }
      break;
    }

    case 'peek-word':
      ui.peekWordCount++;
      render();
      break;

    case 'toggle-listen-through':
      ui.listenThrough = !ui.listenThrough;
      if (!ui.listenThrough) {
        stopSpeech();
        render();
      } else {
        render();
        runListenStep();
      }
      break;

    case 'toggle-listen-my-lines':
      ui.listenReadsMyLines = !ui.listenReadsMyLines;
      render();
      break;

    case 'session-retry-missed':
      ui.sessionCardIds = [...ui.sessionMissedIds];
      ui.sessionDoneIds = new Set();
      ui.sessionMissedIds = new Set();
      ui.sessionComplete = false;
      ui.cardDeckMode = 'today';
      ui.cardIndex = 0;
      ui.cardRevealed = false;
      ui.peekWordCount = 0;
      render();
      break;

    case 'session-finish':
      stopAllPlayback();
      ui.sessionActive = false;
      ui.sessionComplete = false;
      ui.screen = 'overview';
      render();
      window.scrollTo(0, 0);
      break;

    case 'speak-cue': {
      const deck = getActiveDeck();
      const card = deck[ui.cardIndex];
      if (card) speakSequence(card.cueLines);
      break;
    }

    case 'prev-card':
      if (ui.cardIndex > 0) {
        stopAllPlayback();
        slideToCard(ui.cardIndex - 1, 'prev');
      }
      break;

    case 'next-card': {
      const deck = getActiveDeck();
      if (ui.cardIndex < deck.length - 1) {
        stopAllPlayback();
        slideToCard(ui.cardIndex + 1, 'next');
      }
      break;
    }

    case 'grade-card': {
      stopAllPlayback();
      const recall = target.getAttribute('data-recall');
      const deck = getActiveDeck();
      const card = deck[ui.cardIndex];
      if (card) {
        const today = localEpochDay();
        const offBookDay = parseIsoDay(state.offBookDate);
        state.cardMemory[card.id] = reviewCard(state.cardMemory[card.id], recall, today, offBookDay);
        saveState();
        if (ui.sessionActive) {
          ui.sessionDoneIds.add(card.id);
          if (recall === 'FORGOT' || recall === 'SHAKY') ui.sessionMissedIds.add(card.id);
          else ui.sessionMissedIds.delete(card.id);
        }
        const newDeck = getActiveDeck();
        if (ui.sessionActive && ui.cardIndex >= newDeck.length - 1) {
          ui.sessionComplete = true;
          ui.cardRevealed = false;
          render();
        } else if (ui.cardIndex < newDeck.length - 1) {
          const nextIdx = (ui.sessionActive || ui.cardDeckMode === 'all' || recall === 'FORGOT') ? ui.cardIndex + 1 : ui.cardIndex;
          slideToCard(nextIdx, 'next');
        } else {
          ui.cardIndex = Math.max(0, newDeck.length - 1);
          ui.cardRevealed = false;
          ui.peekWordCount = 0;
          ui.gapExpanded = false;
          render();
          showToast('Reached end of deck');
        }
      }
      break;
    }

    case 'jump-to-script': {
      stopAllPlayback();
      const deck = getActiveDeck();
      const card = deck[ui.cardIndex];
      ui.rehearsalSceneFilter = Number(target.getAttribute('data-scene'));
      ui.scrollToBlockId = card ? (card.cueLines[0]?.id || card.targetBlock.id) : null;
      ui.rehearsalTab = 'script';
      render();
      break;
    }

    case 'jump-card-for-block': {
      const blkId = target.getAttribute('data-block');
      const scNum = Number(target.getAttribute('data-scene'));
      ui.rehearsalSceneFilter = scNum;
      ui.cardDeckMode = 'all';
      const deck = getActiveDeck();
      const found = deck.findIndex((c) => c.blockId === blkId);
      ui.cardIndex = found >= 0 ? found : 0;
      ui.cardRevealed = false;
      ui.rehearsalTab = 'cards';
      render();
      window.scrollTo(0, 0);
      break;
    }

    case 'toggle-run-aloud':
      ui.runReadAloud = !ui.runReadAloud;
      if (!ui.runReadAloud) {
        stopSpeech();
        render();
      } else {
        render();
        runAutoSpeakCurrent();
      }
      break;

    case 'run-restart': {
      stopSpeech();
      const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
      ui.runIndex = advanceRunToInteresting(payload.script.scenes[scNum - 1], 0);
      ui.runRevealed = false;
      render();
      if (ui.runReadAloud) runAutoSpeakCurrent();
      break;
    }

    case 'run-step': {
      const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
      const sc = payload.script.scenes[scNum - 1];
      if (ui.runIndex < sc.blocks.length - 1) {
        ui.runIndex = advanceRunToInteresting(sc, ui.runIndex + 1);
        ui.runRevealed = false;
        render();
        if (ui.runReadAloud) runAutoSpeakCurrent();
      }
      break;
    }

    case 'run-prev':
      stopSpeech();
      if (ui.runIndex > 0) {
        ui.runIndex--;
        ui.runRevealed = false;
        render();
      }
      break;

    case 'run-reveal':
      ui.runRevealed = true;
      render();
      break;

    case 'run-grade': {
      const learned = target.getAttribute('data-learned') === '1';
      const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
      const sc = payload.script.scenes[scNum - 1];
      const b = sc.blocks[ui.runIndex];
      if (b) {
        const today = localEpochDay();
        const offBookDay = parseIsoDay(state.offBookDate);
        const cardId = `cue-${b.id}`;
        state.cardMemory[cardId] = reviewCard(state.cardMemory[cardId], learned ? 'KNEW' : 'SHAKY', today, offBookDay);
        saveState();
      }
      if (ui.runIndex < sc.blocks.length - 1) {
        ui.runIndex = advanceRunToInteresting(sc, ui.runIndex + 1);
        ui.runRevealed = false;
      }
      render();
      if (ui.runReadAloud) runAutoSpeakCurrent();
      break;
    }

    case 'run-next-scene': {
      stopSpeech();
      const n = Number(target.getAttribute('data-scene'));
      ui.rehearsalSceneFilter = n;
      ui.activeSceneNumber = n;
      ui.runIndex = advanceRunToInteresting(payload.script.scenes[n - 1], 0);
      ui.runRevealed = false;
      render();
      window.scrollTo(0, 0);
      if (ui.runReadAloud) runAutoSpeakCurrent();
      break;
    }

    case 'script-jump-mine': {
      const dir = target.getAttribute('data-dir');
      const scNum = ui.rehearsalSceneFilter || ui.activeSceneNumber || 1;
      const sc = payload.script.scenes[scNum - 1];
      const jumpIds = getScriptJumpIds(sc);
      if (!jumpIds.length) break;
      const midY = window.innerHeight * 0.42;
      let targetId = jumpIds[0];
      if (dir === 'next') {
        const found = jumpIds.find((id) => {
          const r = document.getElementById(`blk-${id}`)?.getBoundingClientRect();
          return r && r.top > midY + 12;
        });
        targetId = found || jumpIds[0];
      } else {
        const rev = [...jumpIds].reverse();
        const found = rev.find((id) => {
          const r = document.getElementById(`blk-${id}`)?.getBoundingClientRect();
          return r && r.top < midY - 12;
        });
        targetId = found || jumpIds[jumpIds.length - 1];
      }
      const el = document.getElementById(`blk-${targetId}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('jump-flash');
        void el.offsetWidth;
        el.classList.add('jump-flash');
      }
      break;
    }

    case 'export-backup': {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'offbook-progress.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Progress exported');
      break;
    }

    case 'toggle-hide-mine':
      ui.scriptHideMine = !ui.scriptHideMine;
      ui.scriptPeekIds.clear();
      render();
      break;

    case 'peek-script-line':
      ui.scriptPeekIds.add(target.getAttribute('data-block'));
      render();
      break;

    case 'script-scene-nav': {
      const n = Number(target.getAttribute('data-scene'));
      if (n >= 1 && n <= payload.script.scenes.length) {
        ui.rehearsalSceneFilter = n;
        ui.activeSceneNumber = n;
        render();
        window.scrollTo(0, 0);
      }
      break;
    }

    case 'open-note':
      ui.modal = { type: 'note', blockId: target.getAttribute('data-block') };
      render();
      break;

    case 'view-art':
      ui.modal = { type: 'art', artId: target.getAttribute('data-art-id') };
      render();
      break;

    case 'save-note': {
      const blkId = target.getAttribute('data-block');
      const txt = document.getElementById('note-textarea').value.trim();
      if (txt) state.notes[blkId] = txt;
      else delete state.notes[blkId];
      saveState();
      ui.modal = null;
      render();
      break;
    }

    case 'delete-note': {
      const blkId = target.getAttribute('data-block');
      delete state.notes[blkId];
      saveState();
      ui.modal = null;
      render();
      break;
    }

    case 'toggle-cut': {
      const blkId = target.getAttribute('data-block');
      if (state.cuts[blkId]) delete state.cuts[blkId];
      else state.cuts[blkId] = true;
      saveState();
      render();
      break;
    }

    case 'claim-line': {
      const blkId = target.getAttribute('data-block');
      state.claimed[blkId] = true;
      delete state.released[blkId];
      saveState();
      render();
      showToast('Line added to your track');
      break;
    }

    case 'release-line': {
      const blkId = target.getAttribute('data-block');
      state.released[blkId] = true;
      delete state.claimed[blkId];
      saveState();
      render();
      showToast('Line removed from your track');
      break;
    }

    case 'toggle-role': {
      const role = target.getAttribute('data-role');
      const idx = state.selectedRoles.indexOf(role);
      if (idx >= 0) {
        if (state.selectedRoles.length > 1) state.selectedRoles.splice(idx, 1);
      } else {
        state.selectedRoles.push(role);
      }
      ui.cardIndex = 0;
      saveState();
      render();
      break;
    }

    case 'reset-role-default':
      state.selectedRoles = [defaultRole()];
      ui.cardIndex = 0;
      saveState();
      render();
      break;

    case 'toggle-show-code':
      ui.showCodeInModal = !ui.showCodeInModal;
      render();
      break;

    case 'copy-code':
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(activeCode).then(
          () => showToast('Access code copied'),
          () => { ui.showCodeInModal = true; render(); showToast('Tap the code box to copy'); }
        );
      } else {
        ui.showCodeInModal = true;
        render();
        showToast('Tap the code box to copy');
      }
      break;

    case 'ask-reset':
      ui.confirmReset = true;
      render();
      break;

    case 'cancel-reset':
      ui.confirmReset = false;
      render();
      break;

    case 'confirm-reset':
      state.cardMemory = {};
      state.notes = {};
      state.cuts = {};
      state.claimed = {};
      state.released = {};
      state.offBookDate = '';
      ui.confirmReset = false;
      ui.modal = null;
      saveState();
      render();
      showToast('Rehearsal progress cleared');
      break;
  }
});

// --- Boot ---

async function attemptUnlock(code) {
  ui.unlockBusy = true;
  ui.unlockError = '';
  render();
  try {
    payload = await decryptPayload(code);
    if (!Array.isArray(state.selectedRoles) || state.selectedRoles.length === 0) {
      state.selectedRoles = [defaultRole()];
    }
    activeCode = code.trim();
    try { localStorage.setItem(STORAGE_KEY_CODE, activeCode); } catch {}
    ui.unlocked = true;
    ui.unlockBusy = false;
    render();
    loadMediaInBackground(activeCode);
  } catch (err) {
    ui.unlockBusy = false;
    ui.unlocked = false;
    ui.unlockError = "That access code didn't work — check for typos and try again.";
    try { localStorage.removeItem(STORAGE_KEY_CODE); } catch {}
    render();
  }
}

async function boot() {
  applyTheme();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  let hashCode = '';
  if (location.hash && location.hash.includes('k=')) {
    const params = new URLSearchParams(location.hash.slice(1));
    hashCode = params.get('k') || '';
  }
  let storedCode = '';
  try { storedCode = localStorage.getItem(STORAGE_KEY_CODE) || ''; } catch {}

  const candidate = (hashCode || storedCode).trim();
  if (candidate) {
    activeCode = candidate;
    await attemptUnlock(candidate);
  } else {
    render();
  }
}

window.addEventListener('hashchange', async () => {
  if (!ui.unlocked && location.hash && location.hash.includes('k=')) {
    const k = new URLSearchParams(location.hash.slice(1)).get('k') || '';
    if (k.trim()) {
      activeCode = k.trim();
      await attemptUnlock(activeCode);
    }
  }
});

boot();
