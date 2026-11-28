const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  screen,
  shell,
  clipboard,
} = require('electron');
const fs = require('fs');

/**
 * Windows에서 CPU는 낮은데 커서만 몇 초 끊기는 경우, GPU 합성·투명 창(DWM) 부담인 경우가 많음.
 * ALWAYSLYRICS_DISABLE_GPU=1 이면 하드웨어 가속을 끔(일부 환경에서 커서 끊김 완화, 대신 CPU 사용 증가 가능).
 */
if (process.env.ALWAYSLYRICS_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}
const path = require('path');
const { pathToFileURL } = require('url');
const { TunaHttpServer } = require('./tuna-server');
const { buildLyricTimeline, findActiveLyricIndex } = require('../renderer/lyric-timeline');
const { loadWindowBounds, saveWindowBounds } = require('./window-state');
const settingsStore = require('./settings-store');
const { createTrayNativeImage } = require('./tray-icon');
const {
  computeOverlayBounds,
  resolveDisplay,
  listDisplaysForRenderer,
} = require('./overlay-geometry');

const DEFAULT_PORT = 1608;

let mainWindow = null;
let overlayWindow = null;
let tray = null;
const tuna = new TunaHttpServer();
/** 가사 검색·동기 가사는 MusixMatch만 사용 (다른 LRCLIB 등 경로 없음) */
let musixMatchProvider = null;
/** scheduleLyricFetch가 곡 단위로만 타이머를 걸도록 (보간마다 리셋되면 500ms 타이머가 영원히 안 돎) */
let lastLyricScheduleKey = '';
let lyricTimer = null;
let lyricRequestId = 0;
let lastMainPlaybackSecond = -1;
let lastMainLyricIndex = -1;
let lyricTimeline = [];
/** 렌더러가 늦게 뜨면 lyric IPC가 유실되므로 마지막 상태를 보관해 renderer-ready 시 재전송 */
let lastLyricStatusForRenderer = { state: 'idle' };
let lastLyricUpdateForRenderer = null;
/** @type {ReturnType<settingsStore.get>} */
let settings = settingsStore.get();
/** 오버레이 가사 카드에 표시할 현재 트랙 커버 URL */
let lastOverlayCoverUrl = '';
/** 동기 가사가 없어도 오버레이에 제목·가수·커버를 넣기 위한 Tuna 트랙 스냅샷 */
let lastPlayingTrackForOverlay = null;
/** 동적 import로 로드한 가사 캐시 API (IPC에서 사용) */
let lyricStore = null;
/** 가사 모듈 로드 완료 전 IPC가 오면 대기 */
let musixmatchInitPromise = Promise.resolve();
let manualSearchId = 0;
let manualCandidate = null;

app.isQuitting = false;

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-bounds.json');
}

function slimNowPlayingPayload(payload) {
  if (!payload || payload.meta || !payload.data) return payload;
  const d = payload.data;
  if (d.type === 'idle') {
    return { provider: payload.provider || 'tuna-obs', data: { type: 'idle' } };
  }
  return {
    provider: payload.provider || 'tuna-obs',
    data: {
      type: d.type,
      id: d.trackKey,
      title: d.title,
      artists: Array.isArray(d.artists) ? d.artists : [],
      progress: typeof d.progress === 'number' && Number.isFinite(d.progress) ? d.progress : 0,
      duration: typeof d.duration === 'number' && Number.isFinite(d.duration) ? d.duration : 0,
      coverUrl: typeof d.coverUrl === 'string' ? d.coverUrl : '',
      sourceUrl: typeof d.sourceUrl === 'string' ? d.sourceUrl : '',
    },
  };
}

function broadcastNowPlaying(payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const toSend = payload?.meta ? payload : slimNowPlayingPayload(payload);
  try {
    mainWindow.webContents.send('now-playing', toSend);
  } catch (e) {
    console.error('[AlwaysLyrics] IPC now-playing send failed:', e?.message || e);
  }
}

function getLyricOffsetMsForCurrentTrack() {
  const d = tuna.lastUpdateData?.data;
  if (!d || d.type === 'idle' || d.id == null) return 0;
  const map = settings.lyricOffsetsMsByTrackId || {};
  const v = Number(map[d.trackKey] ?? map[d.id]);
  if (!Number.isFinite(v)) return 0;
  return Math.min(15000, Math.max(-8000, Math.round(v)));
}

function broadcastPlaybackTick(payload, force = false) {
  const d = payload?.data;
  const progress = d && d.type !== 'idle' ? d.progress : 0;
  const duration = d && d.type !== 'idle' ? d.duration : 0;
  const playing = !!(d && d.type === 'playing');
  const lyricProgress = progress + getLyricOffsetMsForCurrentTrack();
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    try {
      overlayWindow.webContents.send('playback-tick', {
        progress,
        lyricProgress,
        duration,
      });
    } catch {
      /* ignore */
    }
  }
  const second = Math.floor(progress / 1000);
  if (!mainWindow?.isVisible() || mainWindow.isMinimized()) return;
  const lyricIndex = findActiveLyricIndex(lyricTimeline, lyricProgress);
  if (force || second !== lastMainPlaybackSecond || lyricIndex !== lastMainLyricIndex) {
    lastMainPlaybackSecond = second;
    lastMainLyricIndex = lyricIndex;
    try {
      mainWindow.webContents.send('playback-tick', { progress, lyricProgress, duration, playing });
    } catch {
      /* ignore */
    }
  }
}

function buildOverlaySlimFromTrackOnly() {
  if (!lastPlayingTrackForOverlay) {
    return { meta: null, metaTuna: null, metaMatch: null, lyric: null, coverUrl: '' };
  }
  const t = lastPlayingTrackForOverlay.title;
  const a = lastPlayingTrackForOverlay.artist;
  return {
    meta: { title: t, artist: a, album: lastPlayingTrackForOverlay.album || '' },
    metaTuna: { title: t, artist: a },
    metaMatch: null,
    lyric: null,
    coverUrl: lastOverlayCoverUrl || '',
  };
}

function broadcastLyricUpdate(result) {
  const slim = result
    ? {
        meta: {
          title: result.title,
          artist: result.artist,
          album: result.album,
        },
        metaTuna: lastPlayingTrackForOverlay
          ? {
              title: lastPlayingTrackForOverlay.title,
              artist: lastPlayingTrackForOverlay.artist,
            }
          : null,
        metaMatch: { title: result.title, artist: result.artist },
        lyric: result.lyric,
        coverUrl: lastOverlayCoverUrl || '',
      }
    : buildOverlaySlimFromTrackOnly();
  lastLyricUpdateForRenderer = slim;
  lyricTimeline = buildLyricTimeline(slim.lyric);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lyric-update', slim);
  }
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    overlayWindow.webContents.send('lyric-update', slim);
  }
  broadcastPlaybackTick(tuna.lastUpdateData, true);
}

/** @param {{ state: string, detail?: string }} payload */
function broadcastLyricStatus(payload) {
  lastLyricStatusForRenderer = { ...payload };
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('lyric-status', payload);
    } catch {
      /* ignore */
    }
  }
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
    overlayWindow.webContents.send('lyric-status', payload);
  }
}

function currentTrackKey(d) {
  return d?.trackKey || '';
}

function cancelLyricRequest() {
  clearTimeout(lyricTimer);
  lyricTimer = null;
  return ++lyricRequestId;
}

async function fetchLyricsForPlaying(d, requestId, skipLegacy) {
  await musixmatchInitPromise;
  if (requestId !== lyricRequestId) return;
  if (!musixMatchProvider) {
    broadcastLyricUpdate(null);
    broadcastLyricStatus({
      state: 'no-provider',
      detail: 'MusixMatch 가사 모듈을 불러오지 못했습니다. 콘솔 로그를 확인하세요.',
    });
    return;
  }
  const title = d.title || '';
  const artist = (d.artists && d.artists[0]) || '';
  try {
    const saved = findTrackLyric(d, skipLegacy);
    const found = saved?.entry || await musixMatchProvider.findMatch({ title, artist });
    if (requestId !== lyricRequestId) return;
    const raw = found && !saved ? await musixMatchProvider.addTranslations(found) : found;
    const res = raw && await musixMatchProvider.buildResultFromRaw(raw);
    if (requestId !== lyricRequestId) return;
    if (res && Object.values(res.lyric).some(([line]) => line)) {
      if (saved?.key !== d.trackKey) {
        saveTrackLyric(d, raw);
        if (saved) lyricStore.clearLyricsCacheKey(saved.key);
      }
      broadcastLyricUpdate(res);
      broadcastLyricStatus({ state: 'ok' });
    } else {
      broadcastLyricUpdate(null);
      broadcastLyricStatus({
        state: 'empty',
        detail:
          '동기 가사를 찾지 못했습니다. 제목·아티스트가 비어 있거나 MusixMatch에 없을 수 있습니다.',
      });
    }
  } catch (e) {
    if (requestId !== lyricRequestId) return;
    console.error('[AlwaysLyrics] 가사 불러오기 실패', e?.message || e);
    broadcastLyricUpdate(null);
    broadcastLyricStatus({
      state: 'error',
      detail: e?.message || String(e),
    });
  }
}

function scheduleLyricFetch(payload, force = false, skipLegacy = false) {
  const d = payload?.data;
  const scheduleKey = currentTrackKey(d);
  if (!force && scheduleKey === lastLyricScheduleKey) return;
  const requestId = cancelLyricRequest();
  manualSearchId += 1;
  manualCandidate = null;
  lastLyricScheduleKey = scheduleKey;
  broadcastLyricUpdate(null);
  broadcastLyricStatus({ state: scheduleKey ? 'loading' : 'idle' });
  if (scheduleKey) {
    lyricTimer = setTimeout(() => fetchLyricsForPlaying(d, requestId, skipLegacy), 500);
  }
}

function onTunaUpdate(payload) {
  const d0 = payload?.data;
  if (d0 && d0.type !== 'idle') {
    lastOverlayCoverUrl = typeof d0.coverUrl === 'string' ? d0.coverUrl : '';
    lastPlayingTrackForOverlay = {
      title: d0.title || '',
      artist:
        Array.isArray(d0.artists) && d0.artists.length ? d0.artists.join(', ') : '',
      album: '',
    };
  } else {
    lastOverlayCoverUrl = '';
    lastPlayingTrackForOverlay = null;
  }
  broadcastNowPlaying(payload);
  scheduleLyricFetch(payload);
  broadcastPlaybackTick(payload, true);
}

function createOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return;
  const s = settingsStore.get();
  const display = resolveDisplay(s.overlayDisplayId);
  const b = computeOverlayBounds(display, s);
  overlayWindow = new BrowserWindow({
    ...b,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    resizable: false,
    focusable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/overlay-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.webContents.on('did-finish-load', () => {
    if (overlayWindow.isVisible()) syncOverlayWindow();
  });
  overlayWindow.loadFile(path.join(__dirname, '../renderer/overlay.html'));
  overlayWindow.once('ready-to-show', () => {
    settings = settingsStore.get();
    applyOverlayGeometry();
    if (settings.showOverlay) {
      overlayWindow.show();
      syncOverlayWindow();
      startOverlayHoverOpacityPoll();
    }
  });
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return;
  createOverlayWindow();
}

function setOverlayVisible(show) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('overlay-visibility', show);
  }
  if (show && (!overlayWindow || overlayWindow.isDestroyed())) {
    ensureOverlayWindow();
    return;
  }
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (show) {
    if (overlayWindow.webContents.isLoading()) return;
    applyOverlayGeometry();
    overlayWindow.show();
    syncOverlayWindow();
    startOverlayHoverOpacityPoll();
  } else {
    stopOverlayHoverOpacityPoll();
    overlayWindow.hide();
  }
}

function syncOverlayWindow() {
  broadcastOverlayStyle();
  overlayWindow.webContents.send(
    'lyric-update',
    lastLyricUpdateForRenderer || buildOverlaySlimFromTrackOnly()
  );
  overlayWindow.webContents.send('lyric-status', lastLyricStatusForRenderer);
  broadcastPlaybackTick(tuna.lastUpdateData);
}

function applyOverlayGeometry() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const s = settingsStore.get();
  const display = resolveDisplay(s.overlayDisplayId);
  const b = computeOverlayBounds(display, s);
  try {
    overlayWindow.setBounds(b);
  } catch (e) {
    console.error('[AlwaysLyrics] overlay setBounds failed', e?.message || e);
  }
}

function normalizeHexColor(v, fallback) {
  const t = String(v || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(t)) return t;
  return fallback;
}

function saveTrackLyric(track, raw) {
  lyricStore.setLyricsCacheEntry(track.trackKey, {
    ...raw,
    autoExtract: settingsStore.get().extractOriginalTrack === true,
    playback: {
      title: track.title,
      artist: track.artists.join(', '),
      legacyId: track.id,
    },
  });
}

function findTrackLyric(track, skipLegacy = false) {
  if (!track?.trackKey || !lyricStore) return null;
  const config = settingsStore.get();
  const extract = config.extractOriginalTrack === true;
  const entry = lyricStore.getLyricsCacheEntry(track.trackKey);
  if (entry?.syncedLyrics && (entry.method === 'manual' || entry.method === 'cache' || entry.autoExtract === extract)) {
    return { key: track.trackKey, entry };
  }
  return skipLegacy ? null : findLegacyTrackLyric(track, config);
}

function findLegacyTrackLyric(track, config) {
  const extract = config.extractOriginalTrack === true;
  const { key, searchTitle, searchArtist } = lyricStore.getLegacyLyricSearch(track.title, track.artists[0], extract);
  const legacy = key && lyricStore.getLyricsCacheEntry(key);
  if (!legacy?.syncedLyrics || !legacy.lyric) return null;
  const mapped = config.lyricCacheTrackMapByKey?.[key];
  if (mapped?.trackId && (mapped.trackId !== track.id || mapped.originalArtist !== (track.artists[0] || ''))) {
    return null;
  }
  if ((!mapped?.trackId || !track.coverUrl) && (!searchArtist || !lyricStore.isTrackMatch(legacy.lyric, {
    title: searchTitle,
    artist: searchArtist,
  }))) return null;
  return {
    key,
    entry: { ...legacy, searchTitle, searchArtist, method: 'legacy' },
  };
}

function describeLyricEntry(key, raw, config) {
  const mapped = config.lyricCacheTrackMapByKey?.[key];
  const offsets = config.lyricOffsetsMsByTrackId || {};
  const segments = key.split('|');
  const offset = raw.playback
    ? offsets[key] ?? offsets[raw.playback.legacyId]
    : mapped?.offsetMs;
  return {
    key,
    videoId: key.match(/^video:([\w-]{11})$/)?.[1] || '',
    playbackTitle: raw.playback?.title ?? mapped?.originalTitle ?? '',
    playbackArtist: raw.playback?.artist ?? mapped?.originalArtist ?? '',
    searchTitle: raw.searchTitle ?? segments[0],
    searchArtist: raw.searchArtist ?? segments.slice(1).join('|'),
    matchTitle: raw.lyric?.trackName || '',
    matchArtist: raw.lyric?.artistName || '',
    matchAlbum: raw.lyric?.albumName || '',
    matchDuration: Number(raw.lyric?.duration) * 1000 || 0,
    method: raw.method || 'legacy',
    offsetMs: Number(offset) || 0,
  };
}

function getOverlayStylePayload() {
  const s = settingsStore.get();
  const head = Number(s.overlayHeadFontPx);
  const lyric = Number(s.overlayLyricFontPx);
  const ho = Number(s.overlayHoverOpacity);
  const headRgbSpeed = Number(s.overlayHeadRgbSpeedSec);
  return {
    overlayHeadFontPx: Number.isFinite(head) ? Math.min(40, Math.max(10, Math.round(head))) : 17,
    overlayLyricFontPx: Number.isFinite(lyric) ? Math.min(40, Math.max(10, Math.round(lyric))) : 16,
    overlayHoverOpacity: Number.isFinite(ho) ? Math.min(1, Math.max(0.25, ho)) : 0.78,
    overlayFillWindowBackground: s.overlayFillWindowBackground !== false,
    overlayPanelBgColor: normalizeHexColor(s.overlayPanelBgColor, '#0c0e16'),
    overlayHeadTextColor: normalizeHexColor(s.overlayHeadTextColor, '#f2f2f2'),
    overlayHeadBgColor: normalizeHexColor(s.overlayHeadBgColor, '#1a2234'),
    overlayLyricTextColor: normalizeHexColor(s.overlayLyricTextColor, '#ffffff'),
    overlayLyricBgColor: normalizeHexColor(s.overlayLyricBgColor, '#1a1f2f'),
    overlayHeadTextRgb: s.overlayHeadTextRgb === true,
    overlayHeadRgbSpeedSec: Number.isFinite(headRgbSpeed)
      ? Math.min(8, Math.max(0.4, headRgbSpeed))
      : 3.2,
  };
}

function broadcastOverlayStyle() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const payload = getOverlayStylePayload();
  try {
    overlayWindow.webContents.send('overlay-style', payload);
  } catch {
    /* ignore */
  }
}

/** ignoreMouseEvents라 DOM 호버가 안 되므로 커서 위치로 오버레이 위 호버 시 창 투명도 조절 */
let overlayHoverOpacityInterval = null;
const OVERLAY_NORMAL_OPACITY = 1;

function stopOverlayHoverOpacityPoll() {
  if (overlayHoverOpacityInterval) {
    clearInterval(overlayHoverOpacityInterval);
    overlayHoverOpacityInterval = null;
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    try {
      overlayWindow.setOpacity(OVERLAY_NORMAL_OPACITY);
    } catch {
      /* ignore */
    }
  }
}

function startOverlayHoverOpacityPoll() {
  stopOverlayHoverOpacityPoll();
  overlayHoverOpacityInterval = setInterval(() => {
    if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) return;
    try {
      const pt = screen.getCursorScreenPoint();
      const b = overlayWindow.getBounds();
      const inside =
        pt.x >= b.x && pt.x < b.x + b.width && pt.y >= b.y && pt.y < b.y + b.height;
      const hoverOp = Number(settingsStore.get().overlayHoverOpacity);
      const hoverClamped = Number.isFinite(hoverOp)
        ? Math.min(1, Math.max(0.25, hoverOp))
        : 0.78;
      const target = inside ? hoverClamped : OVERLAY_NORMAL_OPACITY;
      const cur = overlayWindow.getOpacity();
      if (Math.abs(cur - target) > 0.02) {
        overlayWindow.setOpacity(target);
      }
    } catch {
      /* ignore */
    }
  }, 80);
}

function setupOverlayDisplayListeners() {
  const reapply = () => {
    if (settingsStore.get().showOverlay) applyOverlayGeometry();
  };
  screen.on('display-metrics-changed', reapply);
  screen.on('display-added', reapply);
  screen.on('display-removed', reapply);
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: '창 열기',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: '가사 오버레이',
      type: 'checkbox',
      checked: settingsStore.get().showOverlay,
      click: (item) => {
        settingsStore.save({ showOverlay: item.checked });
        settings = settingsStore.get();
        setOverlayVisible(item.checked);
      },
    },
    { type: 'separator' },
    {
      label: '종료',
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  if (tray) return;
  const appRoot = path.join(__dirname, '..', '..');
  const img = createTrayNativeImage(appRoot);
  if (img.isEmpty()) {
    console.warn('[AlwaysLyrics] 트레이 아이콘을 만들 수 없어 트레이를 건너뜁니다.');
    return;
  }
  tray = new Tray(img);
  tray.setToolTip('AlwaysLyrics');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isVisible()) mainWindow.hide();
      else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

function createWindow() {
  settings = settingsStore.load();
  const saved = loadWindowBounds(windowStatePath());
  const winOpts = {
    width: 720,
    height: 560,
    minWidth: 420,
    minHeight: 380,
    autoHideMenuBar: true,
    backgroundColor: '#10141c',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  if (saved) {
    winOpts.x = saved.x;
    winOpts.y = saved.y;
    winOpts.width = saved.width;
    winOpts.height = saved.height;
  }

  mainWindow = new BrowserWindow(winOpts);

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.on('show', () => broadcastPlaybackTick(tuna.lastUpdateData, true));
  mainWindow.on('restore', () => broadcastPlaybackTick(tuna.lastUpdateData, true));

  if (process.env.ALWAYSLYRICS_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('close', (e) => {
    settings = settingsStore.get();
    if (settings.minimizeToTray && !app.isQuitting && tray) {
      e.preventDefault();
      saveWindowBounds(windowStatePath(), mainWindow);
      mainWindow.hide();
      return;
    }
    saveWindowBounds(windowStatePath(), mainWindow);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

async function initMusixmatch() {
  lyricStore = await import(
    pathToFileURL(path.join(__dirname, 'lyrics', 'musixmatch-provider.mjs')).href
  );

  const cacheFile = path.join(app.getPath('userData'), 'lyrics-cache.json');
  try {
    const raw = fs.readFileSync(cacheFile, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') lyricStore.hydrateLyricsCacheFromDisk(data);
  } catch {
    /* 첫 실행 또는 손상된 파일 */
  }
  lyricStore.setLyricsCachePersistHandler((snapshot) => {
    try {
      const stagingFile = `${cacheFile}.tmp`;
      fs.writeFileSync(stagingFile, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(stagingFile, cacheFile);
    } catch (e) {
      console.error('[AlwaysLyrics] 가사 캐시 저장 실패', e);
    }
  });

  const configFn = () => ({
    ...settingsStore.get(),
    language: settingsStore.get().language || 'ko',
    musixMatchToken: settingsStore.get().musixMatchToken || '',
  });
  const setConfigFn = (partial) => {
    settingsStore.save(partial);
    settings = settingsStore.get();
  };
  musixMatchProvider = new lyricStore.MusixMatchLyricProvider(
    [configFn, setConfigFn],
    console,
    () => settingsStore.get().showKoreanPronunciation,
    () => settingsStore.get().extractOriginalTrack,
    () => settingsStore.get().useTranslationWhenNoKorean
  );
}

function startTunaServer() {
  tuna.removeAllListeners();
  tuna.on('update', onTunaUpdate);
  tuna.on('tick', broadcastPlaybackTick);
  tuna.on('stats', (stats) => {
    broadcastNowPlaying({ meta: { server: 'stats', stats } });
  });
  tuna.on('listening', (port) => {
    broadcastNowPlaying({
      meta: { server: 'listening', port },
    });
  });
  tuna.on('error', (err) => {
    broadcastNowPlaying({
      meta: {
        server: 'error',
        message: err?.message || String(err),
        code: err?.code,
        port: DEFAULT_PORT,
      },
    });
  });
  tuna.start({ port: DEFAULT_PORT, interpolationTime: 100 });
}

app.whenReady().then(async () => {
  settings = settingsStore.load();

  if (process.platform === 'win32' || process.platform === 'linux') {
    Menu.setApplicationMenu(null);
  }

  ipcMain.handle('tuna:get-port', () => DEFAULT_PORT);
  ipcMain.handle('tuna:get-state', () => {
    const snapshot = tuna.getStateSnapshot();
    return {
      ...snapshot,
      lastUpdate: slimNowPlayingPayload(snapshot.lastUpdate),
      lyricProgress: (snapshot.lastUpdate?.data?.progress || 0) + getLyricOffsetMsForCurrentTrack(),
    };
  });
  ipcMain.handle('tuna:copy-endpoint', () => {
    clipboard.writeText(`http://127.0.0.1:${DEFAULT_PORT}/`);
  });
  ipcMain.handle('tuna:renderer-ready', () => {
    broadcastNowPlaying({ meta: { server: 'stats', stats: tuna.getStateSnapshot().stats } });
    if (tuna.listeningOk) {
      broadcastNowPlaying({ meta: { server: 'listening', port: DEFAULT_PORT } });
      if (tuna.lastUpdateData) broadcastNowPlaying(tuna.lastUpdateData);
    } else if (tuna.lastListenError) {
      broadcastNowPlaying({
        meta: {
          server: 'error',
          message: tuna.lastListenError.message,
          code: tuna.lastListenError.code,
          port: DEFAULT_PORT,
        },
      });
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('lyric-status', lastLyricStatusForRenderer);
        if (lastLyricUpdateForRenderer) {
          mainWindow.webContents.send('lyric-update', lastLyricUpdateForRenderer);
        }
      } catch {
        /* ignore */
      }
    }
    broadcastPlaybackTick(tuna.lastUpdateData, true);
    return { ok: true };
  });

  ipcMain.handle('overlay:get-displays', () => listDisplaysForRenderer());

  ipcMain.handle('overlay:get-style', () => getOverlayStylePayload());

  ipcMain.handle('shell:open-external', async (_e, url) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false };
    await shell.openExternal(u);
    return { ok: true };
  });

  ipcMain.handle('settings:get', () => settingsStore.get());
  ipcMain.handle('settings:set', (_e, partial) => {
    const previous = settingsStore.get();
    const changes = Object.fromEntries(
      Object.entries(partial || {}).filter(([key, value]) => previous[key] !== value)
    );
    if (!Object.keys(changes).length) return previous;
    settings = settingsStore.save(changes);
    if ('showOverlay' in changes) setOverlayVisible(settings.showOverlay);
    const overlayGeomKeys = [
      'overlayDisplayId',
      'overlayAnchor',
      'overlayWidth',
      'overlayHeight',
      'overlayMarginTop',
      'overlayMarginLeft',
      'overlayMarginRight',
      'overlayMarginBottom',
    ];
    if (overlayGeomKeys.some((k) => Object.hasOwn(changes, k))) {
      applyOverlayGeometry();
    }
    const overlayStyleKeys = [
      'overlayHeadFontPx',
      'overlayLyricFontPx',
      'overlayHoverOpacity',
      'overlayFillWindowBackground',
      'overlayPanelBgColor',
      'overlayHeadTextColor',
      'overlayHeadBgColor',
      'overlayLyricTextColor',
      'overlayLyricBgColor',
      'overlayHeadTextRgb',
      'overlayHeadRgbSpeedSec',
    ];
    if (overlayStyleKeys.some((k) => Object.hasOwn(changes, k))) {
      broadcastOverlayStyle();
    }
    if (tray && 'showOverlay' in changes) {
      try {
        tray.setContextMenu(buildTrayMenu());
      } catch {
        /* ignore */
      }
    }
    const lyricKeys = [
      'showKoreanPronunciation',
      'extractOriginalTrack',
      'useTranslationWhenNoKorean',
      'language',
      'musixMatchToken',
    ];
    if (lyricKeys.some((k) => Object.hasOwn(changes, k))) {
      if (tuna.lastUpdateData) scheduleLyricFetch(tuna.lastUpdateData, true);
    }
    return settings;
  });

  ipcMain.handle('lyrics-cache:get-stats', async () => {
    await musixmatchInitPromise;
    const count = Object.keys(lyricStore?.getLyricsCacheSnapshot() || {}).length;
    let bytesOnDisk = 0;
    try {
      bytesOnDisk = fs.statSync(path.join(app.getPath('userData'), 'lyrics-cache.json')).size;
    } catch {
      /* 캐시 파일은 첫 저장 시 생성됩니다. */
    }
    return { count, bytesOnDisk };
  });

  ipcMain.handle('lyrics-cache:list', async (_e, opts) => {
    await musixmatchInitPromise;
    const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase();
    const terms = normalize(opts?.q).trim().split(/\s+/u).filter(Boolean);
    const offset = Math.max(0, Math.floor(Number(opts?.offset) || 0));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(opts?.limit) || 30)));
    const config = settingsStore.get();
    const d = tuna.lastUpdateData?.data;
    const currentKey = findTrackLyric(d)?.key;
    const all = Object.entries(lyricStore?.getLyricsCacheSnapshot() || {})
      .filter(([, raw]) => raw?.syncedLyrics)
      .map(([key, raw]) => ({ ...describeLyricEntry(key, raw, config), isCurrent: key === currentKey }));
    const filtered = all.filter((entry) => {
      const text = normalize([
        entry.playbackTitle, entry.playbackArtist, entry.searchTitle, entry.searchArtist,
        entry.matchTitle, entry.matchArtist, entry.matchAlbum, entry.videoId,
      ].join(' '));
      return terms.every((term) => text.includes(term));
    });
    filtered.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) ||
      (a.playbackTitle || a.matchTitle || a.searchTitle).localeCompare(b.playbackTitle || b.matchTitle || b.searchTitle, 'ko') ||
      (a.playbackArtist || a.matchArtist).localeCompare(b.playbackArtist || b.matchArtist, 'ko') ||
      a.key.localeCompare(b.key, 'ko'));
    return { count: all.length, totalFiltered: filtered.length, entries: filtered.slice(offset, offset + limit) };
  });

  ipcMain.handle('lyrics-cache:clear-all', async () => {
    await musixmatchInitPromise;
    lyricStore?.clearLyricsCacheInMemory();
    try {
      fs.unlinkSync(path.join(app.getPath('userData'), 'lyrics-cache.json'));
    } catch {
      /* 없음 */
    }
    settings = settingsStore.save({ lyricCacheTrackMapByKey: {} });
    scheduleLyricFetch(tuna.lastUpdateData, true);
    return { ok: true };
  });

  ipcMain.handle('lyrics-cache:current', async () => {
    await musixmatchInitPromise;
    const d = tuna.lastUpdateData?.data;
    if (!d?.trackKey) return { playing: false };
    const cached = findTrackLyric(d);
    const config = settingsStore.get();
    const queries = lyricStore?.buildTrackQueries(d.title, d.artists[0], config.extractOriginalTrack) || [];
    return {
      playing: true,
      trackId: d.trackKey,
      entry: cached ? describeLyricEntry(cached.key, cached.entry, config) : null,
      suggestedTitle: cached?.entry.searchTitle || queries.find((query) => query.title !== d.title)?.title || d.title,
      preview: cached ? lyricStore.getLyricsCacheEntryPreview(cached.entry) : '',
      offsetMs: getLyricOffsetMsForCurrentTrack(),
      tunaTitle: d.title,
      tunaArtist: d.artists.join(', '),
      duration: d.duration,
    };
  });

  ipcMain.handle('lyrics-cache:preview', async (_e, key) => {
    await musixmatchInitPromise;
    const entry = typeof key === 'string' && lyricStore?.getLyricsCacheEntry(key);
    return entry ? lyricStore.getLyricsCacheEntryPreview(entry) : '';
  });

  ipcMain.handle('lyrics:clear-current-cache', async (_e, trackId) => {
    await musixmatchInitPromise;
    const d = tuna.lastUpdateData?.data;
    if (!d?.trackKey || d.trackKey !== trackId || !lyricStore) return { ok: false };
    const legacy = findLegacyTrackLyric(d, settingsStore.get());
    lyricStore.clearLyricsCacheKey(trackId);
    if (legacy) lyricStore.clearLyricsCacheKey(legacy.key);
    scheduleLyricFetch(tuna.lastUpdateData, true, true);
    return { ok: true };
  });

  ipcMain.handle('lyrics:search-manual', async (_e, payload) => {
    await musixmatchInitPromise;
    const trackId = currentTrackKey(tuna.lastUpdateData?.data);
    if (!trackId || trackId !== payload?.trackId) return { ok: false, error: 'track-changed' };
    if (!musixMatchProvider) return { ok: false, error: 'no-provider' };
    const title = String(payload.title || '').trim();
    const artist = String(payload.artist || '').trim();
    if (!title && !artist) return { ok: false, error: 'empty' };
    const searchId = ++manualSearchId;
    manualCandidate = null;
    try {
      const entry = await musixMatchProvider.findMatch({ title, artist, manual: true });
      if (searchId !== manualSearchId) return { ok: false, error: 'track-changed' };
      if (!entry) return { ok: false };
      manualCandidate = { searchId, trackId, entry };
      return {
        ok: true,
        searchId,
        entry: describeLyricEntry('', entry, settingsStore.get()),
        preview: lyricStore.getLyricsCacheEntryPreview(entry),
      };
    } catch (error) {
      console.error('[AlwaysLyrics] 가사 검색 실패', error?.message || error);
      return { ok: false, error: 'search-failed' };
    }
  });

  ipcMain.handle('lyrics:apply-match', async (_e, payload) => {
    await musixmatchInitPromise;
    const track = tuna.lastUpdateData?.data;
    if (!track?.trackKey || track.trackKey !== payload?.trackId) {
      return { ok: false, error: 'track-changed' };
    }
    if (!musixMatchProvider) return { ok: false, error: 'no-provider' };
    const candidate = manualCandidate;
    const isManual = candidate?.trackId === track.trackKey && candidate.searchId === payload.searchId;
    const fromCache = typeof payload.cacheKey === 'string' && lyricStore.getLyricsCacheEntry(payload.cacheKey);
    if (!isManual && !fromCache?.syncedLyrics) return { ok: false, error: 'match-expired' };
    const requestId = lyricRequestId;
    let raw;
    try {
      raw = isManual ? await musixMatchProvider.addTranslations(candidate.entry) : {
        ...fromCache,
        searchTitle: fromCache.searchTitle ?? payload.cacheKey.split('|')[0],
        searchArtist: fromCache.searchArtist ?? payload.cacheKey.split('|').slice(1).join('|'),
        method: 'cache',
      };
      const result = await musixMatchProvider.buildResultFromRaw(raw);
      if (requestId !== lyricRequestId || (isManual && candidate !== manualCandidate)) {
        return { ok: false, error: 'match-expired' };
      }
      if (!Object.values(result.lyric).some(([line]) => line)) return { ok: false, error: 'match-expired' };
      cancelLyricRequest();
      manualCandidate = null;
      saveTrackLyric(track, raw);
      broadcastLyricUpdate(result);
      broadcastLyricStatus({ state: 'ok' });
      return { ok: true };
    } catch (error) {
      console.error('[AlwaysLyrics] 가사 적용 실패', error?.message || error);
      return { ok: false, error: 'apply-failed' };
    }
  });

  ipcMain.handle('lyrics:set-offset', (_e, payload) => {
    const d = tuna.lastUpdateData?.data;
    if (!d?.trackKey || d.trackKey !== payload?.trackId) return { ok: false };
    const ms = Number(payload.ms);
    const v = Math.min(15000, Math.max(-8000, Math.round(Number.isFinite(ms) ? ms : 0)));
    const next = { ...(settingsStore.get().lyricOffsetsMsByTrackId || {}) };
    if (v === 0 && !next[d.id]) delete next[d.trackKey];
    else next[d.trackKey] = v;
    settings = settingsStore.save({ lyricOffsetsMsByTrackId: next });
    broadcastPlaybackTick(tuna.lastUpdateData, true);
    return { ok: true, offsetMs: v };
  });

  ipcMain.handle('settings:get-open-at-login', () => app.getLoginItemSettings().openAtLogin);
  ipcMain.handle('settings:set-open-at-login', (_e, open) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(open) });
    return app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('overlay:set-visible', (_e, vis) => {
    settingsStore.save({ showOverlay: Boolean(vis) });
    settings = settingsStore.get();
    setOverlayVisible(Boolean(vis));
    if (tray) {
      try {
        tray.setContextMenu(buildTrayMenu());
      } catch {
        /* ignore */
      }
    }
    return settingsStore.get().showOverlay;
  });

  startTunaServer();

  createWindow();

  /** 모니터 변경은 가벼움 — 오버레이 창보다 먼저 등록해 두어도 무방 */
  setupOverlayDisplayListeners();

  /** MusixMatch 모듈은 첫 창을 만든 뒤 초기화합니다. */
  setImmediate(() => {
    musixmatchInitPromise = initMusixmatch().catch((e) => {
      console.error('[AlwaysLyrics] MusixMatch 초기화 실패', e);
    });
  });

  /** 트레이는 메인 창·Chromium이 먼저 안정된 뒤(짧은 지연) */
  setTimeout(() => {
    createTray();
  }, 500);

  /**
   * 투명 오버레이는 두 번째 GPU 컨텍스트·DWM 합성 부담이 커서, 첫 실행 시 커서만 끊기는 증상과 겹치기 쉬움.
   * 메인 창이 먼저 그려진 뒤(2.8s) 생성 — 가사는 그 전에도 메인·IPC로만 동작.
   */
  setTimeout(() => {
    if (settingsStore.get().showOverlay) ensureOverlayWindow();
  }, 2800);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  app.isQuitting = true;
  lyricStore?.flushLyricsCache();
  tuna.close();
  stopOverlayHoverOpacityPoll();
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy();
});

app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return;
  settings = settingsStore.get();
  if (settings.minimizeToTray && tray) {
    return;
  }
  app.quit();
});
