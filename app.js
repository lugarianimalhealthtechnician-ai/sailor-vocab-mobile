/* 水手英语 · 手机端教材单词连续跟读 PWA 核心引擎 V2.0（24kHz 无损直出拼轨 + iPhone 锁屏保活） */
(function () {
  'use strict';

  const DATA = window.SMVocabData;
  if (!DATA) {
    document.getElementById('app').innerHTML = '<div style="padding:32px;text-align:center;">词库数据加载失败，请刷新重试。</div>';
    return;
  }

  const STORAGE_KEY = 'sailorMobileVocabV1';
  const CACHE_NAME = 'sailor-mobile-vocab-v2';
  const BATCH_SIZE = 32; // 每批最多 32 词拼成单条 24kHz 无损连续 WAV（约 3.5 分钟 ≈ 10MB），极速起播且锁屏 100% 不断播
  const TARGET_SR = 24000; // 与全部母带 MP3 原生 24kHz 100% 匹配，彻底消灭 16kHz 电话音质与高频发闷

  const MODES = {
    standard: {
      name: '标准跟读',
      shortName: '标准跟读',
      desc: '英文 → 留白跟读 → 中文 → 复听英文',
      steps: [
        { key: 'en1', label: '① 听英文', type: 'en' },
        { key: 'pause', label: '② 跟读', type: 'pause' },
        { key: 'zh', label: '③ 听中文', type: 'zh' },
        { key: 'en2', label: '④ 复听', type: 'en' }
      ]
    },
    listen: {
      name: '听音辨义',
      shortName: '听音辨义',
      desc: '英文 → 思考留白 → 中文释义',
      steps: [
        { key: 'en1', label: '① 听英文', type: 'en' },
        { key: 'pause', label: '② 思考', type: 'pause' },
        { key: 'zh', label: '③ 中文核对', type: 'zh' }
      ]
    },
    speak: {
      name: '开口自测',
      shortName: '开口自测',
      desc: '中文 → 开口说英文 → 标准音核对',
      steps: [
        { key: 'zh', label: '① 听中文', type: 'zh' },
        { key: 'pause', label: '② 开口说', type: 'pause' },
        { key: 'en1', label: '③ 英文核对', type: 'en' }
      ]
    }
  };

  // 构建 5 章树结构
  const CHAPTERS = [];
  const chMap = {};
  DATA.sections.forEach(s => {
    if (!chMap[s.ch]) {
      chMap[s.ch] = { ch: s.ch, title: s.chTitle, sections: [] };
      CHAPTERS.push(chMap[s.ch]);
    }
    chMap[s.ch].sections.push(s);
  });

  const validVoiceIds = new Set((DATA.voices || []).map(v => v.id));
  const validZhIds = new Set((DATA.zhVoices || [{ id: 'xx' }]).map(v => v.id));

  // 默认状态 + 恢复本地持久化（自动平滑迁移 V1 音色配置）
  const saved = (() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); }
    catch (_) { return {}; }
  })();

  const defaultVoice = DATA.voices?.[0]?.id || 'heart';
  const defaultZhVoice = DATA.zhVoices?.[0]?.id || 'xx';

  const state = {
    view: 'picker', // 'picker' | 'player' | 'settings'
    dark: !!saved.dark,
    pocket: false,
    filter: saved.filter || 'all', // 'all' | 'pic' | 'star'
    expandedCh: new Set(Array.isArray(saved.expandedCh) ? saved.expandedCh : [2]),
    selectedSec: new Set(Array.isArray(saved.selectedSec) && saved.selectedSec.length ? saved.selectedSec : ['T2-3', 'T2-4']),
    stars: new Set(Array.isArray(saved.stars) ? saved.stars : []),
    voice: validVoiceIds.has(saved.voice) ? saved.voice : defaultVoice,
    zhVoice: validZhIds.has(saved.zhVoice) ? saved.zhVoice : defaultZhVoice,
    mode: MODES[saved.mode] ? saved.mode : 'standard',
    rate: [0.8, 1.0, 1.2].includes(saved.rate) ? saved.rate : 1.0,
    pauseSec: typeof saved.pauseSec === 'number' ? saved.pauseSec : 2.0,
    shuffle: !!saved.shuffle,
    announceSec: saved.announceSec !== false,
    timerMin: [0, 15, 30, 45].includes(saved.timerMin) ? saved.timerMin : 0,
    hideZh: !!saved.hideZh,
    offlineReadyV2: saved.offlineCacheVer === CACHE_NAME && !!saved.offlineReady,
    // 运行时队列与批轨状态
    queue: [],
    batches: [],
    batchIdx: 0,
    wordIdx: 0,
    stepIdx: 0,
    stepKey: '',
    playing: false,
    building: false,
    roundDone: false,
    roundStars: new Set(),
    sleepEndAt: 0,
    caching: false,
    cacheDone: 0,
    cacheTotal: 0
  };

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        dark: state.dark,
        filter: state.filter,
        expandedCh: Array.from(state.expandedCh),
        selectedSec: Array.from(state.selectedSec),
        stars: Array.from(state.stars),
        voice: state.voice,
        zhVoice: state.zhVoice,
        mode: state.mode,
        rate: state.rate,
        pauseSec: state.pauseSec,
        shuffle: state.shuffle,
        announceSec: state.announceSec,
        timerMin: state.timerMin,
        hideZh: state.hideZh,
        offlineReady: state.offlineReadyV2,
        offlineCacheVer: CACHE_NAME
      }));
    } catch (_) {}
  }

  // 全局 DOM 引用
  const appEl = document.getElementById('app');
  const audioEl = document.getElementById('mainAudio');
  const toastEl = document.getElementById('toast');
  const pocketOverlay = document.getElementById('pocketOverlay');
  const pocketWordEl = document.getElementById('pocketWord');
  const pocketZhEl = document.getElementById('pocketZh');
  const pocketPhaseEl = document.getElementById('pocketPhase');
  const pocketUnlockBtn = document.getElementById('pocketUnlockBtn');
  const metaThemeColor = document.getElementById('metaThemeColor');

  // Web Audio 高精度解码上下文与 PCM 缓存
  let audioCtx = null;
  const pcmCache = new Map(); // url -> Float32Array (24kHz mono)
  let currentTrack = null;
  let buildToken = 0;
  let syncRaf = null;
  let testAudio = null;

  function ensureAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try { audioCtx = new AC({ sampleRate: TARGET_SR }); }
        catch (_) { audioCtx = new AC(); }
      }
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 2200);
  }

  function applyTheme() {
    document.body.classList.toggle('theme-dark', state.dark);
    document.body.classList.toggle('theme-light', !state.dark);
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', state.dark ? '#08131E' : '#14507A');
    }
  }

  function buildQueue() {
    const seen = new Set();
    const list = [];
    DATA.sections.forEach(sec => {
      if (!state.selectedSec.has(sec.id)) return;
      const picSet = new Set(sec.p || []);
      (sec.v || []).forEach(vid => {
        if (seen.has(vid)) return;
        if (state.filter === 'pic' && !picSet.has(vid)) return;
        if (state.filter === 'star' && !state.stars.has(vid)) return;
        const v = DATA.vocab[vid];
        if (!v) return;
        seen.add(vid);
        const parts = sec.title.split(' ');
        const shortSec = parts.length > 1 ? `${parts[0]} · ${parts.slice(1).join('')}` : sec.title;
        list.push({
          id: vid,
          en: v.en,
          ipa: v.ipa || '',
          zh: v.zh || '',
          ex: v.ex || '',
          isPic: picSet.has(vid),
          secId: sec.id,
          secLabel: `第${sec.ch}章 ${shortSec}`
        });
      });
    });
    if (state.shuffle) {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
    }
    return list;
  }

  function splitBatches(queue) {
    const out = [];
    for (let i = 0; i < queue.length; i += BATCH_SIZE) {
      out.push({ startIdx: i, items: queue.slice(i, i + BATCH_SIZE) });
    }
    return out;
  }

  function estimateMinutes(count) {
    if (!count) return 0;
    const perWord = (state.mode === 'standard' ? 4.6 : 3.0) + state.pauseSec;
    return Math.max(1, Math.round((count * perWord) / (60 * state.rate)));
  }

  function audioPath(bank, id) {
    return `./audio/${bank}/${id}.mp3`;
  }

  function zhBank() { return `zh_${state.zhVoice}`; }
  function secBank() { return `sec_${state.zhVoice}`; }

  // 抗混叠高精度重采样（优先零重采样直出；当 iOS 硬件解码为 48kHz 时使用原生 OfflineAudioContext sinc 滤波器）
  async function toHighQualityMono24k(audioBuffer) {
    let mono;
    if (audioBuffer.sampleRate === TARGET_SR) {
      if (audioBuffer.numberOfChannels === 1) {
        mono = new Float32Array(audioBuffer.getChannelData(0));
      } else {
        const len = audioBuffer.length;
        mono = new Float32Array(len);
        for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
          const data = audioBuffer.getChannelData(ch);
          for (let i = 0; i < len; i++) mono[i] += data[i] / audioBuffer.numberOfChannels;
        }
      }
    } else {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const dstLen = Math.max(1, Math.ceil(audioBuffer.duration * TARGET_SR));
      if (OAC) {
        try {
          const off = new OAC(1, dstLen, TARGET_SR);
          const srcNode = off.createBufferSource();
          srcNode.buffer = audioBuffer;
          srcNode.connect(off.destination);
          srcNode.start(0);
          const rendered = await off.startRendering();
          mono = new Float32Array(rendered.getChannelData(0));
        } catch (_) {
          mono = null;
        }
      }
      if (!mono) {
        // 极端旧浏览器回退：3 点平滑均值抽取，避免直接跳点混叠
        const srcLen = audioBuffer.length;
        const ch0 = audioBuffer.getChannelData(0);
        const ratio = audioBuffer.sampleRate / TARGET_SR;
        mono = new Float32Array(dstLen);
        for (let i = 0; i < dstLen; i++) {
          const idx = Math.min(srcLen - 1, Math.round(i * ratio));
          const a = ch0[Math.max(0, idx - 1)] || 0;
          const b = ch0[idx] || 0;
          const c = ch0[Math.min(srcLen - 1, idx + 1)] || 0;
          mono[i] = 0.25 * a + 0.5 * b + 0.25 * c;
        }
      }
    }

    // 首尾 4ms 极微余弦淡入淡出，彻底消灭任何静音拼接爆音（click/pop）
    const fadeN = Math.min(Math.floor(TARGET_SR * 0.004), Math.floor(mono.length / 4));
    for (let i = 0; i < fadeN; i++) {
      const w = 0.5 * (1 - Math.cos((Math.PI * i) / fadeN));
      mono[i] *= w;
      mono[mono.length - 1 - i] *= w;
    }
    return mono;
  }

  async function fetchPCM(url) {
    if (pcmCache.has(url)) return pcmCache.get(url);
    const ctx = ensureAudioCtx();
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('音频加载失败: ' + url);
    const arr = await resp.arrayBuffer();
    const buf = await ctx.decodeAudioData(arr.slice(0));
    const pcm = await toHighQualityMono24k(buf);
    if (pcmCache.size > 220) {
      const firstKey = pcmCache.keys().next().value;
      pcmCache.delete(firstKey);
    }
    pcmCache.set(url, pcm);
    return pcm;
  }

  function encodeWavBlob(chunks, totalSamples, sampleRate) {
    const dataBytes = totalSamples * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (const chunk of chunks) {
      if (chunk.silenceSamples) {
        offset += chunk.silenceSamples * 2;
      } else if (chunk.pcm) {
        const pcm = chunk.pcm;
        for (let i = 0; i < pcm.length; i++) {
          const s = Math.max(-1, Math.min(1, pcm[i]));
          view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
          offset += 2;
        }
      }
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  async function buildBatchTrack(batchIdx, token) {
    const batch = state.batches[batchIdx];
    if (!batch) return null;
    const modeCfg = MODES[state.mode];
    const items = batch.items;
    const curZhBank = zhBank();
    const curSecBank = secBank();

    const urlSet = new Set();
    let prevSec = batchIdx > 0 ? state.queue[batch.startIdx - 1]?.secId : null;
    const announceAt = new Map();
    items.forEach((item, localIdx) => {
      urlSet.add(audioPath(state.voice, item.id));
      urlSet.add(audioPath(curZhBank, item.id));
      if (state.announceSec && item.secId !== prevSec) {
        announceAt.set(localIdx, audioPath(curSecBank, item.secId));
        urlSet.add(audioPath(curSecBank, item.secId));
        prevSec = item.secId;
      }
    });

    const urls = Array.from(urlSet);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(8, urls.length) }, async () => {
      while (cursor < urls.length) {
        if (token !== buildToken) return;
        const u = urls[cursor++];
        try { await fetchPCM(u); } catch (_) {}
      }
    });
    await Promise.all(workers);
    if (token !== buildToken) return null;

    const chunks = [];
    const timeline = [];
    let totalSamples = 0;

    const pushSilence = sec => {
      const n = Math.max(1, Math.round(sec * TARGET_SR));
      chunks.push({ silenceSamples: n });
      totalSamples += n;
    };
    const pushPCM = pcm => {
      if (!pcm || !pcm.length) return;
      chunks.push({ pcm });
      totalSamples += pcm.length;
    };

    pushSilence(0.24);

    items.forEach((item, localIdx) => {
      const globalWordIdx = batch.startIdx + localIdx;
      const wordStart = totalSamples / TARGET_SR;
      const steps = [];

      if (announceAt.has(localIdx)) {
        const annPcm = pcmCache.get(announceAt.get(localIdx));
        if (annPcm) {
          const st = totalSamples / TARGET_SR;
          pushPCM(annPcm);
          pushSilence(0.48);
          const ed = totalSamples / TARGET_SR;
          steps.push({ idx: -1, key: 'sec', type: 'sec', label: '播报章节', start: st, end: ed });
        }
      }

      const enPcm = pcmCache.get(audioPath(state.voice, item.id));
      const zhPcm = pcmCache.get(audioPath(curZhBank, item.id));

      modeCfg.steps.forEach((stepCfg, sIdx) => {
        const st = totalSamples / TARGET_SR;
        if (stepCfg.type === 'en') {
          pushPCM(enPcm);
          pushSilence(0.30);
        } else if (stepCfg.type === 'zh') {
          pushPCM(zhPcm);
          pushSilence(0.34);
        } else if (stepCfg.type === 'pause') {
          const enDur = enPcm ? (enPcm.length / TARGET_SR) : 1.0;
          const adaptSec = Math.max(state.pauseSec, Math.min(state.pauseSec + 1.5, enDur + 0.90));
          pushSilence(adaptSec);
        }
        const ed = totalSamples / TARGET_SR;
        steps.push({ idx: sIdx, key: stepCfg.key, type: stepCfg.type, label: stepCfg.label, start: st, end: ed });
      });

      pushSilence(0.48);
      const wordEnd = totalSamples / TARGET_SR;
      timeline.push({ wordIdx: globalWordIdx, start: wordStart, end: wordEnd, steps });
    });

    const blob = encodeWavBlob(chunks, totalSamples, TARGET_SR);
    const blobUrl = URL.createObjectURL(blob);
    return { batchIdx, blobUrl, duration: totalSamples / TARGET_SR, timeline };
  }

  function releaseCurrentTrack() {
    if (currentTrack && currentTrack.blobUrl) {
      URL.revokeObjectURL(currentTrack.blobUrl);
    }
    currentTrack = null;
  }

  function updateMediaSession(item) {
    if (!('mediaSession' in navigator) || !item) return;
    try {
      const artworkUrl = new URL('./icons/icon-512.png', window.location.href).href;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `${item.en} · ${item.zh}`,
        artist: `水手英语 · ${item.secLabel}`,
        album: `教材单词母带跟读 (${state.wordIdx + 1}/${state.queue.length})`,
        artwork: [{ src: artworkUrl, sizes: '512x512', type: 'image/png' }]
      });
      navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
    } catch (_) {}
  }

  function bindMediaSessionHandlers() {
    if (!('mediaSession' in navigator)) return;
    const safeSet = (action, fn) => {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch (_) {}
    };
    safeSet('play', () => resumeOrStart());
    safeSet('pause', () => pausePlayback());
    safeSet('previoustrack', () => jumpWord(-1));
    safeSet('nexttrack', () => jumpWord(1));
  }

  async function loadAndPlayBatch(batchIdx, targetWordIdx, autoPlay = true) {
    const token = ++buildToken;
    state.building = true;
    state.roundDone = false;
    state.batchIdx = batchIdx;
    state.wordIdx = targetWordIdx;
    state.stepIdx = 0;
    render();

    try {
      const track = await buildBatchTrack(batchIdx, token);
      if (token !== buildToken || !track) return;
      releaseCurrentTrack();
      currentTrack = track;
      state.building = false;

      audioEl.src = track.blobUrl;
      audioEl.playbackRate = state.rate;
      audioEl.preservesPitch = true;

      const entry = track.timeline.find(t => t.wordIdx === targetWordIdx) || track.timeline[0];
      if (entry) {
        audioEl.currentTime = entry.start;
        state.wordIdx = entry.wordIdx;
      }

      if (autoPlay) {
        if (state.timerMin > 0 && !state.sleepEndAt) {
          state.sleepEndAt = Date.now() + state.timerMin * 60 * 1000;
        }
        await audioEl.play();
        state.playing = true;
        startSyncLoop();
      } else {
        state.playing = false;
      }
      updateMediaSession(state.queue[state.wordIdx]);
      render();
    } catch (_) {
      if (token !== buildToken) return;
      state.building = false;
      state.playing = false;
      showToast('请点击屏幕播放键启动高清跟读');
      render();
    }
  }

  function pausePlayback() {
    audioEl.pause();
    state.playing = false;
    stopSyncLoop();
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = 'paused'; } catch (_) {}
    }
    render();
  }

  async function resumeOrStart() {
    ensureAudioCtx();
    if (!state.queue.length) {
      state.queue = buildQueue();
      state.batches = splitBatches(state.queue);
      state.wordIdx = 0;
      state.batchIdx = 0;
    }
    if (!state.queue.length) {
      showToast('当前筛选下没有单词');
      return;
    }
    if (state.roundDone) {
      state.roundDone = false;
      state.wordIdx = 0;
      await loadAndPlayBatch(0, 0, true);
      return;
    }
    if (currentTrack && currentTrack.batchIdx === state.batchIdx && audioEl.src) {
      audioEl.playbackRate = state.rate;
      if (state.timerMin > 0 && !state.sleepEndAt) {
        state.sleepEndAt = Date.now() + state.timerMin * 60 * 1000;
      }
      try {
        await audioEl.play();
        state.playing = true;
        startSyncLoop();
        updateMediaSession(state.queue[state.wordIdx]);
        render();
      } catch (_) {
        showToast('请点击播放按钮启动音频');
      }
    } else {
      await loadAndPlayBatch(state.batchIdx, state.wordIdx, true);
    }
  }

  function jumpToWordIndex(newWordIdx) {
    if (!state.queue.length) return;
    const clamped = ((newWordIdx % state.queue.length) + state.queue.length) % state.queue.length;
    const targetBatch = Math.floor(clamped / BATCH_SIZE);
    const shouldPlay = state.playing;
    state.wordIdx = clamped;
    state.roundDone = false;

    if (currentTrack && currentTrack.batchIdx === targetBatch) {
      const entry = currentTrack.timeline.find(t => t.wordIdx === clamped);
      if (entry) {
        audioEl.currentTime = entry.start;
        state.stepIdx = 0;
        updateMediaSession(state.queue[clamped]);
        render();
        syncVisuals();
        if (shouldPlay && audioEl.paused) audioEl.play().catch(() => {});
        return;
      }
    }
    loadAndPlayBatch(targetBatch, clamped, shouldPlay);
  }

  function jumpWord(delta) { jumpToWordIndex(state.wordIdx + delta); }

  function replayCurrentWord() {
    if (!state.queue.length) return;
    const targetBatch = Math.floor(state.wordIdx / BATCH_SIZE);
    if (currentTrack && currentTrack.batchIdx === targetBatch) {
      const entry = currentTrack.timeline.find(t => t.wordIdx === state.wordIdx);
      if (entry) {
        audioEl.currentTime = entry.start;
        audioEl.playbackRate = state.rate;
        audioEl.play().then(() => {
          state.playing = true;
          startSyncLoop();
          render();
          syncVisuals();
        }).catch(() => {});
        return;
      }
    }
    loadAndPlayBatch(targetBatch, state.wordIdx, true);
  }

  function stopSyncLoop() {
    if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = null; }
  }

  function startSyncLoop() {
    stopSyncLoop();
    const tick = () => {
      if (!state.playing) return;
      if (state.sleepEndAt && Date.now() >= state.sleepEndAt) {
        state.sleepEndAt = 0;
        pausePlayback();
        showToast('定时跟读已到点，休息一下吧');
        return;
      }
      syncVisuals();
      syncRaf = requestAnimationFrame(tick);
    };
    syncRaf = requestAnimationFrame(tick);
  }

  function syncVisuals() {
    if (!currentTrack || !currentTrack.timeline.length) return;
    const t = audioEl.currentTime;
    const tl = currentTrack.timeline;
    let entry = tl[tl.length - 1];
    for (let i = 0; i < tl.length; i++) {
      if (t < tl[i].end) { entry = tl[i]; break; }
    }
    if (!entry) return;

    const wordChanged = entry.wordIdx !== state.wordIdx;
    state.wordIdx = entry.wordIdx;
    const item = state.queue[state.wordIdx];

    let activeStep = entry.steps[entry.steps.length - 1];
    for (let i = 0; i < entry.steps.length; i++) {
      if (t < entry.steps[i].end) { activeStep = entry.steps[i]; break; }
    }
    const prevKey = state.stepKey;
    state.stepIdx = activeStep ? activeStep.idx : 0;
    state.stepKey = activeStep ? activeStep.key : '';

    if (wordChanged) {
      updateMediaSession(item);
      if (state.view === 'player') render();
    } else if (state.mode === 'speak' && prevKey !== state.stepKey && state.view === 'player') {
      render();
    }

    if (state.pocket && item) {
      pocketWordEl.textContent = (state.mode === 'speak' && state.stepIdx < 2) ? '• • •' : item.en;
      pocketZhEl.textContent = item.zh;
      if (activeStep && activeStep.type === 'pause') {
        const left = Math.max(0, (activeStep.end - t) / state.rate);
        pocketPhaseEl.textContent = `请开口跟读 · ${left.toFixed(1)}s`;
      } else {
        pocketPhaseEl.textContent = activeStep ? activeStep.label : '连续跟读中';
      }
    }

    if (state.view !== 'player') return;
    const modeCfg = MODES[state.mode];
    const stepEls = document.querySelectorAll('.rhythm-step');
    stepEls.forEach((el, i) => {
      const cfg = modeCfg.steps[i];
      const isActive = state.playing && activeStep && activeStep.idx === i;
      const isDone = state.playing && activeStep && activeStep.idx > i;
      el.classList.toggle('active', isActive);
      el.classList.toggle('done', isDone);
      el.classList.toggle('is-pause', isActive && cfg && cfg.type === 'pause');
      if (cfg && cfg.type === 'pause') {
        if (isActive) {
          const left = Math.max(0, (activeStep.end - t) / state.rate);
          el.textContent = `${cfg.label} ${left.toFixed(1)}s`;
        } else {
          el.textContent = cfg.label;
        }
      }
    });

    const fillEl = document.getElementById('breathFill');
    const lblEl = document.getElementById('breathLabel');
    if (fillEl && lblEl) {
      if (state.building) {
        fillEl.style.width = '100%';
        lblEl.textContent = '正在拼装 24kHz 高清锁屏音轨…';
        lblEl.classList.remove('pause-now');
      } else if (state.playing && activeStep && activeStep.type === 'pause') {
        const dur = Math.max(0.1, activeStep.end - activeStep.start);
        const leftRaw = Math.max(0, activeStep.end - t);
        const pct = Math.max(0, Math.min(100, (leftRaw / dur) * 100));
        fillEl.style.width = pct.toFixed(1) + '%';
        fillEl.style.background = 'var(--amber)';
        lblEl.textContent = `请开口跟读 · 剩余 ${(leftRaw / state.rate).toFixed(1)}s`;
        lblEl.classList.add('pause-now');
      } else if (state.playing && activeStep) {
        fillEl.style.width = '100%';
        fillEl.style.background = 'var(--primary)';
        lblEl.textContent = activeStep.type === 'sec' ? `章节播报：${item?.secLabel || ''}` : `正在播放：${activeStep.label}`;
        lblEl.classList.remove('pause-now');
      } else {
        fillEl.style.width = '0%';
        lblEl.textContent = state.roundDone ? '本轮跟读已完成！' : '点击下方大按钮继续连续跟读';
        lblEl.classList.remove('pause-now');
      }
    }
  }

  audioEl.addEventListener('ended', () => {
    if (!state.playing) return;
    if (state.batchIdx < state.batches.length - 1) {
      const nextBatch = state.batchIdx + 1;
      const nextWord = state.batches[nextBatch].startIdx;
      loadAndPlayBatch(nextBatch, nextWord, true);
    } else {
      state.playing = false;
      state.roundDone = true;
      state.sleepEndAt = 0;
      stopSyncLoop();
      if (state.roundStars.size > 0) {
        showToast(`本轮完成！本轮标记了 ${state.roundStars.size} 个不熟词，可立即回炉强化`);
      } else {
        showToast('太棒了！本轮教材单词已全部跟读完成');
      }
      render();
    }
  });

  audioEl.addEventListener('pause', () => {
    if (state.playing && !audioEl.ended) {
      state.playing = false;
      stopSyncLoop();
      render();
    }
  });

  audioEl.addEventListener('play', () => {
    if (!state.playing && currentTrack) {
      state.playing = true;
      startSyncLoop();
      render();
    }
  });

  // 一键离线缓存 V2 母带音频包
  async function cacheOfflineAudio(allVoices) {
    if (state.caching) return;
    if (!('caches' in window)) {
      showToast('当前环境不支持离线缓存，请使用 Safari HTTPS 链接打开');
      return;
    }
    const ids = Object.keys(DATA.vocab);
    const urls = [];
    if (allVoices) {
      const banks = [...DATA.voices.map(v => v.id), 'zh_xx', 'zh_yy'];
      banks.forEach(b => ids.forEach(id => urls.push(audioPath(b, id))));
      DATA.sections.forEach(s => {
        urls.push(audioPath('sec_xx', s.id));
        urls.push(audioPath('sec_yy', s.id));
      });
    } else {
      [state.voice, zhBank()].forEach(b => ids.forEach(id => urls.push(audioPath(b, id))));
      DATA.sections.forEach(s => urls.push(audioPath(secBank(), s.id)));
    }

    state.caching = true;
    state.cacheDone = 0;
    state.cacheTotal = urls.length;
    render();

    try {
      const cache = await caches.open(CACHE_NAME);
      let idx = 0;
      const workers = Array.from({ length: 12 }, async () => {
        while (idx < urls.length) {
          const u = urls[idx++];
          try {
            const hit = await cache.match(u);
            if (!hit) {
              const resp = await fetch(u);
              if (resp.ok) await cache.put(u, resp);
            }
          } catch (_) {}
          state.cacheDone++;
          if (state.cacheDone % 25 === 0 || state.cacheDone === state.cacheTotal) {
            updateCacheUI();
          }
        }
      });
      await Promise.all(workers);
      state.offlineReadyV2 = true;
      persist();
      showToast('母带高清离线包缓存完成，出门断网也能畅听！');
    } catch (_) {
      showToast('离线缓存中断，请检查网络后重试');
    } finally {
      state.caching = false;
      render();
    }
  }

  function updateCacheUI() {
    const pct = state.cacheTotal ? Math.round((state.cacheDone / state.cacheTotal) * 100) : 0;
    const txt = document.getElementById('cacheProgressTxt');
    const fill = document.getElementById('cacheProgressFill');
    const bTxt = document.getElementById('bannerCacheTxt');
    if (txt) txt.textContent = `正在缓存母带语音 ${pct}% (${state.cacheDone}/${state.cacheTotal})`;
    if (fill) fill.style.width = pct + '%';
    if (bTxt) bTxt.textContent = `正在离线缓存母带语音 ${pct}%…`;
  }

  function testVoiceSample(bank, vid = 'V422') {
    if (testAudio) { testAudio.pause(); testAudio = null; }
    testAudio = new Audio(audioPath(bank, vid));
    testAudio.playbackRate = state.rate;
    testAudio.play().catch(() => showToast('试听播放失败，请检查手机静音开关'));
  }

  function toggleStarCurrent() {
    const item = state.queue[state.wordIdx];
    if (!item) return;
    if (state.stars.has(item.id)) {
      state.stars.delete(item.id);
      state.roundStars.delete(item.id);
      showToast(`已移出生词本：${item.en}`);
    } else {
      state.stars.add(item.id);
      state.roundStars.add(item.id);
      showToast(`★ 已标为不熟：${item.en}`);
    }
    persist();
    render();
    syncVisuals();
  }

  // ==================== 视图渲染 ====================
  function renderPicker() {
    const previewQ = buildQueue();
    const estMin = estimateMinutes(previewQ.length);
    const totalVocab = Object.keys(DATA.vocab).length;
    const allSelected = state.selectedSec.size === DATA.sections.length;

    const chaptersHtml = CHAPTERS.map(chObj => {
      const secIds = chObj.sections.map(s => s.id);
      const selCount = secIds.filter(id => state.selectedSec.has(id)).length;
      const allCh = selCount === secIds.length;
      const someCh = selCount > 0 && !allCh;
      const isExp = state.expandedCh.has(chObj.ch);

      const uniqueInCh = new Set();
      chObj.sections.forEach(s => (s.v || []).forEach(v => uniqueInCh.add(v)));

      const secListHtml = isExp ? `
        <div class="section-list">
          ${chObj.sections.map(sec => {
            const isSel = state.selectedSec.has(sec.id);
            const cnt = state.filter === 'pic' ? sec.p.length : sec.v.length;
            return `
              <label class="section-item ${isSel ? 'selected' : ''}">
                <span class="section-left">
                  <input type="checkbox" class="checkbox" data-sec="${sec.id}" ${isSel ? 'checked' : ''} />
                  <span class="section-name">${sec.title}</span>
                </span>
                <span class="section-count">${cnt}词</span>
              </label>`;
          }).join('')}
        </div>` : '';

      return `
        <div class="chapter-card ${selCount > 0 ? 'has-selected' : ''}">
          <div class="chapter-head">
            <label class="chapter-check-label">
              <input type="checkbox" class="checkbox ch-checkbox" data-ch="${chObj.ch}" data-indet="${someCh ? '1' : '0'}" ${allCh ? 'checked' : ''} />
              <div class="chapter-info">
                <div class="chapter-title">第${chObj.ch}章 ${chObj.title}</div>
                <div class="chapter-meta">${chObj.sections.length}节 · 共${uniqueInCh.size}词${selCount > 0 ? ` · 已选${selCount}节` : ''}</div>
              </div>
            </label>
            <button type="button" class="expand-btn ${isExp ? 'open' : ''}" data-exp="${chObj.ch}" aria-label="展开或收起小节">
              <span class="chev">▾</span>
            </button>
          </div>
          ${secListHtml}
        </div>`;
    }).join('');

    const curVoiceObj = DATA.voices.find(v => v.id === state.voice) || DATA.voices[0];
    const curZhObj = (DATA.zhVoices || []).find(v => v.id === state.zhVoice) || { name: '晓晓' };

    return `
      <header class="topbar">
        <div class="topbar-title-wrap">
          <h1 class="topbar-title">教材单词跟读 <span style="font-size:11px;font-weight:700;padding:2px 7px;border-radius:99px;background:var(--amber-bg);color:var(--amber-ink);vertical-align:3px;">母带HD</span></h1>
          <div class="topbar-sub">5章18节 · ${totalVocab}词 · ${curVoiceObj.short || curVoiceObj.name} + ${curZhObj.name.split(' ')[0]}</div>
        </div>
        <div class="topbar-actions">
          <button type="button" id="btnOpenSettings" class="icon-btn" aria-label="音色与节奏设置">⚙️</button>
          <button type="button" id="btnToggleDark" class="icon-btn" aria-label="切换夜间护眼">${state.dark ? '☀️' : '🌙'}</button>
        </div>
      </header>

      <div class="filter-row">
        <button type="button" class="pill-btn ${state.filter === 'all' ? 'active' : ''}" data-filter="all">全部教材词</button>
        <button type="button" class="pill-btn ${state.filter === 'pic' ? 'active' : ''}" data-filter="pic">看图必考</button>
        <button type="button" class="pill-btn ${state.filter === 'star' ? 'active' : ''}" data-filter="star">生词本 (${state.stars.size})</button>
        <button type="button" id="btnToggleAllSec" class="pill-ghost">${allSelected ? '全不选' : '全选18节'}</button>
      </div>

      <div class="offline-banner ${state.offlineReadyV2 ? 'ready' : ''}">
        <span id="bannerCacheTxt">
          ${state.caching ? '正在缓存母带离线音频…' : state.offlineReadyV2 ? '✅ 母带高清离线包已就绪（出门断网畅听）' : '📶 一键缓存当前英+中母带语音（约 10 MB）'}
        </span>
        ${state.offlineReadyV2 ? '' : `<button type="button" id="btnQuickCache" class="offline-btn" ${state.caching ? 'disabled' : ''}>${state.caching ? '缓存中…' : '一键缓存'}</button>`}
      </div>

      <main class="scroll-area">
        ${chaptersHtml}
      </main>

      <footer class="bottom-bar">
        <button type="button" id="btnStartFollow" class="primary-cta" ${previewQ.length ? '' : 'disabled'}>
          ${previewQ.length ? `开始连续跟读（已选 ${previewQ.length} 词 · 约 ${estMin} 分钟）` : (state.filter === 'star' ? '生词本暂无词，请先切回全部教材词' : '请至少勾选 1 个章节')}
        </button>
      </footer>
    `;
  }

  function renderPlayer() {
    if (!state.queue.length) {
      state.queue = buildQueue();
      state.batches = splitBatches(state.queue);
    }
    const item = state.queue[state.wordIdx] || { id: '', en: 'starboard', ipa: '', zh: '右舷', secLabel: '第2章', isPic: true };
    const isStar = state.stars.has(item.id);
    const modeCfg = MODES[state.mode];
    const hideEnNow = state.mode === 'speak' && state.playing && state.stepIdx < 2;
    const lenCls = item.en.length > 22 ? 'xlong' : item.en.length > 14 ? 'long' : '';
    const curVoiceObj = DATA.voices.find(v => v.id === state.voice) || DATA.voices[0];

    const reviewBanner = (state.roundDone && state.roundStars.size > 0) ? `
      <button type="button" id="btnReviewRoundStars" class="primary-cta" style="background:var(--amber);color:#1A1100;box-shadow:none;padding:12px;">
        ★ 本轮有 ${state.roundStars.size} 个不熟词，点此立即二轮强化 →
      </button>` : '';

    return `
      <header class="topbar">
        <button type="button" id="btnBackPicker" class="icon-btn" aria-label="返回选章节">‹</button>
        <div class="player-progress-pill">
          <div class="badge-pill">
            <span class="sec-txt">${item.secLabel}</span>
            <span class="idx-txt">${state.wordIdx + 1}/${state.queue.length}</span>
          </div>
        </div>
        <div class="topbar-actions">
          <button type="button" id="btnPocketMode" class="icon-btn" aria-label="口袋防误触">🔒</button>
          <button type="button" id="btnToggleDark" class="icon-btn" aria-label="日夜护眼切换">${state.dark ? '☀️' : '🌙'}</button>
        </div>
      </header>

      <main class="player-stage">
        <div class="word-card">
          <div class="word-card-top">
            <span class="tag-amber">${item.isPic ? '看图高频 · 教材核心' : '教材核心词表'}</span>
            <button type="button" id="btnHideZh" class="mini-toggle">${state.hideZh ? '👁 显示中文' : '🙈 遮挡中文'}</button>
          </div>

          <div class="word-main-wrap">
            <div class="word-en ${lenCls}">${hideEnNow ? '• • • • •' : item.en}</div>
            <div class="word-ipa">${hideEnNow ? '请根据中文开口说出英文' : item.ipa}</div>
            <div class="word-zh ${state.hideZh ? 'masked' : ''}">${item.zh}</div>
          </div>

          <div class="rhythm-grid" style="grid-template-columns:repeat(${modeCfg.steps.length}, minmax(0, 1fr));">
            ${modeCfg.steps.map(s => `<div class="rhythm-step">${s.label}</div>`).join('')}
          </div>

          <div class="breath-wrap">
            <div class="breath-track">
              <div id="breathFill" class="breath-fill"></div>
            </div>
            <div id="breathLabel" class="breath-label">${state.building ? '正在拼装 24kHz 高清锁屏音轨…' : '准备就绪'}</div>
          </div>
        </div>
      </main>

      <section class="thumb-zone">
        ${reviewBanner}

        <div class="queue-scrubber-wrap">
          <input id="queueRange" class="queue-scrubber" type="range" min="0" max="${Math.max(0, state.queue.length - 1)}" value="${state.wordIdx}" />
          <span class="scrubber-time">${state.wordIdx + 1}/${state.queue.length}</span>
        </div>

        <div class="main-controls">
          <button type="button" id="btnPrev" class="ctrl-side" aria-label="上一个词">⏮</button>
          <button type="button" id="btnPlayPause" class="ctrl-play" aria-label="播放或暂停">${state.building ? '⏳' : (state.playing ? '❚❚' : '▶')}</button>
          <button type="button" id="btnNext" class="ctrl-side" aria-label="下一个词">⏭</button>
        </div>

        <div class="action-duo">
          <button type="button" id="btnStar" class="btn-star ${isStar ? 'starred' : ''}">${isStar ? '★ 已标为不熟' : '☆ 标为不熟'}</button>
          <button type="button" id="btnReplay" class="btn-replay">↻ 重读本词</button>
        </div>

        <div class="quick-toolbar">
          <button type="button" id="qtMode" class="qt-btn"><span class="qt-ico">🗣️</span><span>${modeCfg.shortName}</span></button>
          <button type="button" id="qtVoice" class="qt-btn"><span class="qt-ico">🎙️</span><span>${curVoiceObj.short || curVoiceObj.name}</span></button>
          <button type="button" id="qtRate" class="qt-btn"><span class="qt-ico">⚡</span><span>${state.rate.toFixed(1)}×语速</span></button>
          <button type="button" id="qtSettings" class="qt-btn"><span class="qt-ico">⚙️</span><span>更多设置</span></button>
        </div>
      </section>
    `;
  }

  function renderSettings() {
    const pct = state.cacheTotal ? Math.round((state.cacheDone / state.cacheTotal) * 100) : (state.offlineReadyV2 ? 100 : 0);
    return `
      <header class="topbar" style="border-bottom:1px solid var(--border);">
        <button type="button" id="btnBackFromSettings" class="icon-btn" aria-label="返回">‹</button>
        <div class="topbar-title-wrap">
          <h1 class="topbar-title" style="font-size:18px;">母带音色、节奏与离线设置</h1>
        </div>
        <button type="button" id="btnToggleDark" class="icon-btn" aria-label="日夜切换">${state.dark ? '☀️' : '🌙'}</button>
      </header>

      <main class="scroll-area" style="padding-bottom:calc(var(--safe-bottom) + 28px);">
        <div class="settings-group-title">英文旗舰音色（24kHz 无损直出拼轨）</div>
        <div class="settings-card">
          ${DATA.voices.map(v => `
            <div class="choice-item ${state.voice === v.id ? 'selected' : ''}" data-voice="${v.id}" role="button" tabindex="0">
              <div>
                <div class="choice-title">${v.name} ${state.voice === v.id ? '✓' : ''}</div>
                <div class="choice-desc">${v.sub}</div>
              </div>
              <button type="button" class="voice-test-btn" data-test-voice="${v.id}">🔊 试听</button>
            </div>`).join('')}
        </div>

        <div class="settings-group-title">中文释义与章节播报搭档（母带精修）</div>
        <div class="settings-card">
          ${(DATA.zhVoices || []).map(v => `
            <div class="choice-item ${state.zhVoice === v.id ? 'selected' : ''}" data-zh-voice="${v.id}" role="button" tabindex="0">
              <div>
                <div class="choice-title">${v.name} ${state.zhVoice === v.id ? '✓' : ''}</div>
                <div class="choice-desc">${v.sub}</div>
              </div>
              <button type="button" class="voice-test-btn" data-test-zh="${v.id}">🔊 试听</button>
            </div>`).join('')}
        </div>

        <div class="settings-group-title">跟读节奏模板</div>
        <div class="settings-card">
          ${Object.entries(MODES).map(([k, cfg]) => `
            <button type="button" class="choice-item ${state.mode === k ? 'selected' : ''}" data-mode="${k}">
              <div>
                <div class="choice-title">${cfg.name}${k === 'standard' ? '（推荐）' : ''}</div>
                <div class="choice-desc">${cfg.desc}</div>
              </div>
              <span style="color:var(--primary);font-weight:800;">${state.mode === k ? '✓' : ''}</span>
            </button>`).join('')}
        </div>

        <div class="settings-group-title">散步节奏与播报微调</div>
        <div class="settings-card">
          <div>
            <div class="setting-row" style="margin-bottom:8px;">
              <span>跟读留白基准（按词长自适应）</span>
              <span id="pauseValLabel" style="color:var(--primary);font-variant-numeric:tabular-nums;">${state.pauseSec.toFixed(1)} 秒</span>
            </div>
            <input id="pauseSlider" class="slider-full" type="range" min="1.0" max="3.5" step="0.5" value="${state.pauseSec}" />
          </div>

          <div>
            <div class="setting-row" style="margin-bottom:8px;">
              <span>朗读语速</span>
            </div>
            <div class="seg-row">
              ${[0.8, 1.0, 1.2].map(r => `<button type="button" class="seg-btn ${state.rate === r ? 'active' : ''}" data-rate="${r}">${r.toFixed(1)}×</button>`).join('')}
            </div>
          </div>

          <label class="setting-row" style="cursor:pointer;">
            <span>随机乱序播放</span>
            <input id="chkShuffle" type="checkbox" class="checkbox" ${state.shuffle ? 'checked' : ''} />
          </label>

          <label class="setting-row" style="cursor:pointer;">
            <span>章节切换中文语音播报</span>
            <input id="chkAnnounce" type="checkbox" class="checkbox" ${state.announceSec ? 'checked' : ''} />
          </label>

          <div>
            <div class="setting-row" style="margin-bottom:8px;">
              <span>定时自动停止</span>
            </div>
            <div class="seg-row" style="grid-template-columns:repeat(4,1fr);">
              ${[0, 15, 30, 45].map(m => `<button type="button" class="seg-btn ${state.timerMin === m ? 'active' : ''}" data-timer="${m}">${m === 0 ? '播完' : m + '分'}</button>`).join('')}
            </div>
          </div>
        </div>

        <div class="settings-group-title">iPhone 母带离线缓存与锁屏说明</div>
        <div class="settings-card">
          <div id="cacheProgressTxt" style="font-size:13px;font-weight:600;">
            ${state.caching ? `正在缓存母带语音 ${pct}%…` : state.offlineReadyV2 ? '✅ 母带高清离线语音已缓存到手机' : '尚未缓存 V2.0 母带高清语音'}
          </div>
          <div class="cache-progress-track">
            <div id="cacheProgressFill" class="cache-progress-fill" style="width:${pct}%;"></div>
          </div>
          <div class="action-duo">
            <button type="button" id="btnCacheCurrent" class="btn-replay" style="font-size:13px;padding:10px;" ${state.caching ? 'disabled' : ''}>缓存当前组合 (~10MB)</button>
            <button type="button" id="btnCacheAll" class="primary-cta" style="font-size:13px;padding:10px;box-shadow:none;" ${state.caching ? 'disabled' : ''}>缓存全部 5 套 (~24MB)</button>
          </div>
          <div class="info-note">
            💡 <b>V2.0 母带音质升级：</b>全链路已升级为 24kHz 无损直出拼轨（支持 iOS 硬件高精度抗混叠重采样）+ 96~128kbps 广播级 -16 LUFS 响度均衡；锁屏放口袋持续跟读不断播，支持 AirPods 单击暂停、双击下一词、三击上一词。
          </div>
        </div>

        <div class="settings-group-title">生词本管理（当前 ${state.stars.size} 词）</div>
        <div class="settings-card">
          <button type="button" id="btnClearStars" class="btn-replay" style="font-size:13px;padding:10px;color:#B83B1F;border-color:#E7BDB3;" ${state.stars.size ? '' : 'disabled'}>清空全部已标“不熟”生词</button>
        </div>
      </main>
    `;
  }

  function bindEvents() {
    const btnDark = document.getElementById('btnToggleDark');
    if (btnDark) btnDark.onclick = () => { state.dark = !state.dark; applyTheme(); persist(); render(); };

    if (state.view === 'picker') {
      document.querySelectorAll('.ch-checkbox').forEach(el => {
        el.indeterminate = el.dataset.indet === '1';
        el.onchange = () => {
          const chNum = Number(el.dataset.ch);
          const secs = CHAPTERS.find(c => c.ch === chNum).sections;
          secs.forEach(s => { if (el.checked) state.selectedSec.add(s.id); else state.selectedSec.delete(s.id); });
          persist();
          render();
        };
      });
      document.querySelectorAll('[data-sec]').forEach(el => {
        el.onchange = () => {
          const sid = el.dataset.sec;
          if (el.checked) state.selectedSec.add(sid); else state.selectedSec.delete(sid);
          persist();
          render();
        };
      });
      document.querySelectorAll('[data-exp]').forEach(btn => {
        btn.onclick = () => {
          const ch = Number(btn.dataset.exp);
          if (state.expandedCh.has(ch)) state.expandedCh.delete(ch); else state.expandedCh.add(ch);
          persist();
          render();
        };
      });
      document.querySelectorAll('[data-filter]').forEach(btn => {
        btn.onclick = () => { state.filter = btn.dataset.filter; persist(); render(); };
      });
      const btnAll = document.getElementById('btnToggleAllSec');
      if (btnAll) btnAll.onclick = () => {
        if (state.selectedSec.size === DATA.sections.length) state.selectedSec.clear();
        else DATA.sections.forEach(s => state.selectedSec.add(s.id));
        persist();
        render();
      };
      const btnOpenSet = document.getElementById('btnOpenSettings');
      if (btnOpenSet) btnOpenSet.onclick = () => { state._prevView = 'picker'; state.view = 'settings'; render(); };

      const btnQuickCache = document.getElementById('btnQuickCache');
      if (btnQuickCache) btnQuickCache.onclick = () => cacheOfflineAudio(false);

      const btnStart = document.getElementById('btnStartFollow');
      if (btnStart) btnStart.onclick = () => {
        ensureAudioCtx();
        state.queue = buildQueue();
        if (!state.queue.length) return;
        state.batches = splitBatches(state.queue);
        state.batchIdx = 0;
        state.wordIdx = 0;
        state.roundStars.clear();
        state.sleepEndAt = state.timerMin > 0 ? Date.now() + state.timerMin * 60 * 1000 : 0;
        state.view = 'player';
        loadAndPlayBatch(0, 0, true);
      };
    }

    if (state.view === 'player') {
      document.getElementById('btnBackPicker').onclick = () => {
        pausePlayback();
        state.view = 'picker';
        render();
      };
      document.getElementById('btnPocketMode').onclick = () => {
        state.pocket = true;
        pocketOverlay.classList.remove('hidden');
        syncVisuals();
      };
      document.getElementById('btnHideZh').onclick = () => {
        state.hideZh = !state.hideZh;
        persist();
        render();
        syncVisuals();
      };
      document.getElementById('btnPlayPause').onclick = () => {
        if (state.building) return;
        if (state.playing) pausePlayback();
        else resumeOrStart();
      };
      document.getElementById('btnPrev').onclick = () => jumpWord(-1);
      document.getElementById('btnNext').onclick = () => jumpWord(1);
      document.getElementById('btnStar').onclick = toggleStarCurrent;
      document.getElementById('btnReplay').onclick = replayCurrentWord;

      const rangeEl = document.getElementById('queueRange');
      if (rangeEl) rangeEl.onchange = () => jumpToWordIndex(Number(rangeEl.value));

      const revBtn = document.getElementById('btnReviewRoundStars');
      if (revBtn) revBtn.onclick = () => {
        const starItems = state.queue.filter(x => state.roundStars.has(x.id));
        if (!starItems.length) return;
        state.queue = starItems;
        state.batches = splitBatches(state.queue);
        state.roundStars.clear();
        loadAndPlayBatch(0, 0, true);
      };

      document.getElementById('qtMode').onclick = () => {
        const order = ['standard', 'listen', 'speak'];
        state.mode = order[(order.indexOf(state.mode) + 1) % order.length];
        persist();
        showToast(`切换模式：${MODES[state.mode].name}`);
        loadAndPlayBatch(Math.floor(state.wordIdx / BATCH_SIZE), state.wordIdx, state.playing);
      };
      document.getElementById('qtVoice').onclick = () => {
        const ids = DATA.voices.map(v => v.id);
        state.voice = ids[(ids.indexOf(state.voice) + 1) % ids.length];
        const vObj = DATA.voices.find(v => v.id === state.voice);
        persist();
        showToast(`切换音色：${vObj.name}`);
        loadAndPlayBatch(Math.floor(state.wordIdx / BATCH_SIZE), state.wordIdx, state.playing);
      };
      document.getElementById('qtRate').onclick = () => {
        const rates = [0.8, 1.0, 1.2];
        state.rate = rates[(rates.indexOf(state.rate) + 1) % rates.length];
        audioEl.playbackRate = state.rate;
        persist();
        showToast(`朗读语速：${state.rate.toFixed(1)}×`);
        render();
        syncVisuals();
      };
      document.getElementById('qtSettings').onclick = () => {
        state._prevView = 'player';
        state.view = 'settings';
        render();
      };
    }

    if (state.view === 'settings') {
      document.getElementById('btnBackFromSettings').onclick = () => {
        const backTo = state._prevView || 'picker';
        state.view = backTo;
        if (backTo === 'player' && state._needRebuild) {
          state._needRebuild = false;
          loadAndPlayBatch(Math.floor(state.wordIdx / BATCH_SIZE), state.wordIdx, state.playing);
          return;
        }
        render();
        if (backTo === 'player') syncVisuals();
      };

      document.querySelectorAll('[data-voice]').forEach(el => {
        el.onclick = e => {
          if (e.target.closest('[data-test-voice]')) return;
          const vid = el.dataset.voice;
          if (state.voice !== vid) {
            state.voice = vid;
            state._needRebuild = true;
            persist();
            render();
          }
        };
      });
      document.querySelectorAll('[data-test-voice]').forEach(btn => {
        btn.onclick = e => {
          e.stopPropagation();
          testVoiceSample(btn.dataset.testVoice, 'V422');
        };
      });
      document.querySelectorAll('[data-zh-voice]').forEach(el => {
        el.onclick = e => {
          if (e.target.closest('[data-test-zh]')) return;
          const zid = el.dataset.zhVoice;
          if (state.zhVoice !== zid) {
            state.zhVoice = zid;
            state._needRebuild = true;
            persist();
            render();
          }
        };
      });
      document.querySelectorAll('[data-test-zh]').forEach(btn => {
        btn.onclick = e => {
          e.stopPropagation();
          testVoiceSample(`zh_${btn.dataset.testZh}`, 'V422');
        };
      });

      document.querySelectorAll('[data-mode]').forEach(btn => {
        btn.onclick = () => {
          if (state.mode !== btn.dataset.mode) {
            state.mode = btn.dataset.mode;
            state._needRebuild = true;
            persist();
            render();
          }
        };
      });
      const pSlider = document.getElementById('pauseSlider');
      if (pSlider) {
        pSlider.oninput = () => {
          state.pauseSec = Number(pSlider.value);
          document.getElementById('pauseValLabel').textContent = `${state.pauseSec.toFixed(1)} 秒`;
        };
        pSlider.onchange = () => { state._needRebuild = true; persist(); };
      }
      document.querySelectorAll('[data-rate]').forEach(btn => {
        btn.onclick = () => {
          state.rate = Number(btn.dataset.rate);
          audioEl.playbackRate = state.rate;
          persist();
          render();
        };
      });
      const chkShuf = document.getElementById('chkShuffle');
      if (chkShuf) chkShuf.onchange = () => { state.shuffle = chkShuf.checked; persist(); };
      const chkAnn = document.getElementById('chkAnnounce');
      if (chkAnn) chkAnn.onchange = () => { state.announceSec = chkAnn.checked; state._needRebuild = true; persist(); };
      document.querySelectorAll('[data-timer]').forEach(btn => {
        btn.onclick = () => {
          state.timerMin = Number(btn.dataset.timer);
          state.sleepEndAt = (state.playing && state.timerMin > 0) ? Date.now() + state.timerMin * 60 * 1000 : 0;
          persist();
          render();
        };
      });
      document.getElementById('btnCacheCurrent').onclick = () => cacheOfflineAudio(false);
      document.getElementById('btnCacheAll').onclick = () => cacheOfflineAudio(true);
      document.getElementById('btnClearStars').onclick = () => {
        state.stars.clear();
        state.roundStars.clear();
        persist();
        showToast('已清空生词本');
        render();
      };
    }
  }

  function render() {
    if (state.view === 'picker') appEl.innerHTML = renderPicker();
    else if (state.view === 'player') appEl.innerHTML = renderPlayer();
    else if (state.view === 'settings') appEl.innerHTML = renderSettings();
    bindEvents();
  }

  let lastUnlockTap = 0;
  pocketUnlockBtn.addEventListener('click', () => {
    const now = Date.now();
    if (now - lastUnlockTap < 480) {
      state.pocket = false;
      pocketOverlay.classList.add('hidden');
    } else {
      lastUnlockTap = now;
      showToast('再点一次解锁屏幕');
    }
  });

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then(reg => {
        reg.update().catch(() => {});
      }).catch(() => {});
    });
  }

  applyTheme();
  bindMediaSessionHandlers();
  render();
})();
