import * as T from 'three';
import { roadX, roadPosition } from './road-layout.js';
import { createExhaustFlames, loadVehicleAsset } from './car.js';
import { playerTurn } from './collision.js';
import { trafficVehicle, vehicleBody } from './traffic.js';
import { dimensions, trafficSpecs, vehicles } from './vehicle-specs.js';
import { newRouteProgress } from './route.js';
import { wheelAnimator } from './wheel-motion.js';

const waitingRoute = newRouteProgress();
const SERVER_STORAGE_KEY = 'afterlane-socket-url';
const REGION_STORAGE_KEY = 'afterlane-region';
const DRIVER_NAME_KEY = 'afterlane-driver-name';
const REGIONS = ['India', 'Asia', 'Middle East', 'Europe', 'North America', 'Nearby / LAN', 'Global'];

function safeStorageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function safeStorageSet(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* Ignore storage quota/private mode errors. */ }
}

function detectDefaultRegion() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const lang = (typeof navigator !== 'undefined' ? navigator.language : '') || '';
    if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta' || /-IN$/i.test(lang)) return 'India';
    if (/^Asia\/(Dubai|Riyadh|Qatar|Kuwait|Bahrain|Muscat|Baghdad|Beirut|Jerusalem)/.test(tz)) return 'Middle East';
    if (/^(Asia|Australia|Pacific)\//.test(tz)) return 'Asia';
    if (tz.startsWith('Europe/')) return 'Europe';
    if (tz.startsWith('America/')) return 'North America';
  } catch { /* Fallback below. */ }
  return 'Global';
}

function isLocalHostname(host) {
  return /^(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+|[^.]+\.local)(:\d+)?$/i.test(host);
}

export function normalizeSocketUrl(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return '';
  let normalized = trimmed.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) {
    if (!/^https?:\/\//i.test(normalized)) return null;
  } else {
    const scheme = isLocalHostname(normalized.split('/')[0]) ? 'http://' : 'https://';
    normalized = scheme + normalized;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function advanceSyncedEntity(car, entry, snapNow, dt, now) {
  const entryStation = entry.station ?? entry.distance ?? 0;
  const entryOffset = entry.offset ?? entry.x ?? 0;
  const entrySpeed = entry.speed || 0;
  if (car.snapNow !== snapNow) {
    const snapDt = car.snapNow != null ? T.MathUtils.clamp((snapNow - car.snapNow) / 1000, 0.015, 0.3) : 0.04;
    car.latVel = car.snapNow != null ? T.MathUtils.clamp(((entryOffset - car.snapOffset) / snapDt) * 0.7, -8, 8) : 0;
    car.snapNow = snapNow;
    car.snapReceivedAt = now;
    car.snapStation = entryStation;
    car.snapOffset = entryOffset;
    car.snapSpeed = entrySpeed;
  }
  const sinceSnap = T.MathUtils.clamp((now - car.snapReceivedAt) / 1000, 0, 0.16);
  const predictedStation = car.snapStation + car.snapSpeed * sinceSnap;
  const predictedOffset = T.MathUtils.clamp(car.snapOffset + car.latVel * Math.min(sinceSnap, 0.06), -7.25, 7.25);
  const stationGap = Math.abs(predictedStation - car.station);
  if (stationGap > 18 || Math.abs(predictedOffset - car.offset) > 5.5) {
    car.station = predictedStation;
    car.offset = predictedOffset;
    car.displaySpeed = entrySpeed;
  } else {
    car.displaySpeed = T.MathUtils.damp(car.displaySpeed ?? entrySpeed, entrySpeed, 14, dt);
    const deadReckoned = car.station + car.displaySpeed * dt;
    car.station = T.MathUtils.damp(deadReckoned, predictedStation, 10, dt);
    car.offset = T.MathUtils.damp(car.offset, predictedOffset, 15, dt);
  }
}

export function connectRooms(scene, settings, hooks) {
  const panel = document.querySelector('#panel');
  const content = document.querySelector('#panel-content');
  const title = document.querySelector('#panel-title');
  const hud = document.querySelector('#room-score');
  const remote = new Map();
  const npcs = new Map();
  const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const initialRoomCode = (params.get('room') || '').trim().toUpperCase().slice(0, 6);
  const queryServer = params.has('server') ? normalizeSocketUrl(params.get('server')) : null;
  const queryRegion = (params.get('region') || '').trim().slice(0, 32);

  let state = null, roomCode = '', clockOffset = 0, begun = false, finished = false, lastSent = -Infinity;
  let respawnUntil = 0, selectedVehicle = 0;
  let configPromise = null;
  let config = { defaultServer: '', servers: [] };
  let activeServer = queryServer ?? safeStorageGet(SERVER_STORAGE_KEY) ?? '';
  let selectedRegion = (queryRegion && REGIONS.includes(queryRegion) ? queryRegion : null) || safeStorageGet(REGION_STORAGE_KEY) || detectDefaultRegion();
  let roomMaxPlayers = 4, roomDistance = 5000, roomRegion = selectedRegion, roomPublic = false;
  let mySpawn = { distance: 0, x: 1.84 };
  let socket = null;
  let socketTargetUrl = null;

  if (queryServer !== null) safeStorageSet(SERVER_STORAGE_KEY, queryServer);

  const make = (tag, text, properties) => Object.assign(document.createElement(tag), { textContent: text }, properties);
  const button = (label, action) => {
    const element = make('button', label, { type: 'button' });
    element.addEventListener('click', action);
    return element;
  };
  const labelRow = (text, input) => {
    const row = make('label', text, { className: 'setting' });
    row.append(input);
    return row;
  };
  const serverLabel = url => {
    if (!url) return typeof location !== 'undefined' ? location.host : 'same-host';
    try { return new URL(url).host; } catch { return url; }
  };
  const isMixedContent = url => Boolean(
    url && typeof location !== 'undefined' && location.protocol === 'https:' && /^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url),
  );

  const clear = () => {
    state = null;
    roomCode = '';
    begun = finished = false;
    respawnUntil = 0;
    for (const vehicle of [...remote.values(), ...npcs.values()]) remove(vehicle);
    remote.clear();
    npcs.clear();
    hud.hidden = true;
  };

  function bindSocketEvents(sock) {
    sock.on('room-state', snapshot => {
      if (snapshot.code !== roomCode) return;
      const previousHost = state?.host;
      const previousCount = state?.players?.length ?? 0;
      const previousStarted = Boolean(state?.started);
      state = snapshot;
      clockOffset = Date.now() - state.now;
      if (snapshot.maxPlayers) roomMaxPlayers = snapshot.maxPlayers;
      if (snapshot.raceDistance) roomDistance = snapshot.raceDistance;
      if (snapshot.region) roomRegion = snapshot.region;
      if (typeof snapshot.isPublic === 'boolean') roomPublic = snapshot.isPublic;
      const me = state.players.find(p => p.id === sock.id);
      if (!begun && me && (me.distance !== mySpawn.distance || me.x !== mySpawn.x)) {
        mySpawn = { distance: me.distance, x: me.x };
        hooks.correct({ distance: mySpawn.distance, x: mySpawn.x, speed: 0 });
      }
      if (panel.open && title.textContent === 'Room ' + roomCode && (previousHost !== state.host || previousCount !== state.players.length || previousStarted !== Boolean(state.started) || (state.started && !begun))) {
        roomScreen();
      }
      const countTag = `${state.players.length}/${state.maxPlayers || roomMaxPlayers}`;
      const header = state.winner ? 'Winner · ' + (state.players.find(p => p.id === state.winner)?.name || 'Driver') :
        !state.started ? `Room ${roomCode} (${countTag}) · Waiting for host` : state.now < state.started ?
          'Starting in ' + Math.ceil((state.started - state.now) / 1000) :
          state.mode === 'Score Attack' ? Math.max(0, Math.ceil(180 - state.elapsed)) + ' s remaining' : `Distance Race · ${roomDistance} m`;
      hud.replaceChildren(make('strong', header), ...state.players.map(p => make('div', p.name + ' · ' + Math.max(0, Math.floor(p.distance)) + ' m · ' + p.score + ' pts')));
      hud.hidden = false;
      if (!begun && state.started && state.now >= state.started) {
        begun = true;
        if (panel.open) panel.close();
        hooks.start(mySpawn);
      }
      if (!finished && state.winner) {
        finished = true;
        hooks.finish(header);
      }
    });
    sock.on('correct-drive', hooks.correct);
    sock.on('room-crash', position => {
      respawnUntil = position.until;
      hooks.correct(position);
    });
    sock.on('disconnect', () => {
      if (!roomCode) return;
      clear();
      hooks.leave();
    });
  }

  function ensureSocket(targetUrl = activeServer) {
    if (typeof window.io !== 'function') return null;
    const cleanUrl = normalizeSocketUrl(targetUrl);
    if (cleanUrl === null) return null;
    if (socket && socketTargetUrl === cleanUrl) return socket;
    if (socket) {
      socket.removeAllListeners();
      socket.disconnect();
    }
    socketTargetUrl = cleanUrl;
    const opts = { autoConnect: false, transports: ['websocket', 'polling'] };
    socket = cleanUrl ? window.io(cleanUrl, opts) : window.io(opts);
    bindSocketEvents(socket);
    return socket;
  }

  async function ensureConfig() {
    if (configPromise) return configPromise;
    configPromise = fetch('/multiplayer-config.json', { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!data || typeof data !== 'object') {
          configPromise = null;
          return;
        }
        const defaultServer = normalizeSocketUrl(data.defaultServer) ?? '';
        const servers = Array.isArray(data.servers)
          ? data.servers
              .map(item => ({ id: String(item.id || ''), label: String(item.label || ''), url: normalizeSocketUrl(item.url) }))
              .filter(item => item.url !== null)
          : [];
        config = { defaultServer, servers };
        if (queryServer === null && safeStorageGet(SERVER_STORAGE_KEY) === null) {
          activeServer = defaultServer;
        }
      })
      .catch(() => {
        configPromise = null;
      });
    return configPromise;
  }

  async function testServerHealth(targetUrl, statusEl) {
    if (navigator.onLine === false) {
      statusEl.textContent = 'You are offline. Connect to Wi-Fi or internet to test multiplayer.';
      return;
    }
    if (isMixedContent(targetUrl)) {
      statusEl.textContent = `Blocked by browser security: ${targetUrl} is http:// while this game runs on https://. Use an https:// socket server or open the http:// host directly for LAN.`;
      return;
    }
    const base = targetUrl || (typeof location !== 'undefined' ? location.origin : '');
    statusEl.textContent = `Checking ${serverLabel(targetUrl)} (free servers can take 20–40s to wake)…`;
    const started = performance.now();
    try {
      const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(15000)
        : undefined;
      const res = await fetch(`${base}/healthz`, { cache: 'no-store', signal: timeoutSignal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      statusEl.textContent = `Server ready: ${serverLabel(targetUrl)} · ${Math.round(performance.now() - started)} ms`;
    } catch {
      statusEl.textContent = `Could not reach ${serverLabel(targetUrl)}/healthz. Wait a moment if it is starting, or switch servers.`;
    }
  }

  async function joinScreen() {
    title.textContent = 'Multiplayer';
    if (typeof window.io !== 'function') {
      content.replaceChildren(make('p', 'Offline mode is active. Connect to Wi-Fi or the internet and reload to use Online Multiplayer.', { className: 'wallet' }));
      return;
    }
    await ensureConfig();
    if (roomCode) return roomScreen();

    const initialDriverName = hooks.getDriverName?.() || safeStorageGet(DRIVER_NAME_KEY) || '';
    const name = make('input', '', { placeholder: 'Driver name', maxLength: 20, value: initialDriverName });
    const code = make('input', '', { placeholder: 'Room code', maxLength: 6, value: initialRoomCode });
    const color = make('input', '', { type: 'color', value: vehicles[settings.selected].color });
    const distanceSelect = make('select', '');
    distanceSelect.append(
      make('option', '1,000 m (1 km)', { value: '1000' }),
      make('option', '1,500 m (1.5 km)', { value: '1500' }),
      make('option', '2,000 m (2 km)', { value: '2000' }),
      make('option', '3,000 m (3 km)', { value: '3000' }),
      make('option', '5,000 m (5 km)', { value: '5000' }),
      make('option', '10,000 m (10 km)', { value: '10000' }),
      make('option', 'Custom meters…', { value: 'custom' }),
    );
    distanceSelect.value = '5000';
    const customDistanceInput = make('input', '', { type: 'number', min: 500, max: 20000, step: 100, value: '2500', placeholder: '500 - 20000 m' });
    const customDistanceRow = labelRow('Custom distance (m)', customDistanceInput);
    customDistanceRow.hidden = true;
    distanceSelect.addEventListener('change', () => {
      customDistanceRow.hidden = distanceSelect.value !== 'custom';
    });
    const selectedRaceDistance = () => {
      const raw = distanceSelect.value === 'custom' ? Number(customDistanceInput.value) : Number(distanceSelect.value);
      return Number.isFinite(raw) ? T.MathUtils.clamp(Math.round(raw), 500, 20000) : 5000;
    };

    const regionSelect = make('select', '');
    for (const r of REGIONS) regionSelect.append(make('option', r, { value: r }));
    regionSelect.value = REGIONS.includes(selectedRegion) ? selectedRegion : 'Global';

    const sizeSelect = make('select', '');
    sizeSelect.append(
      make('option', '4 drivers (Friends)', { value: '4' }),
      make('option', '6 drivers', { value: '6' }),
      make('option', '8 drivers (Max)', { value: '8' }),
    );
    sizeSelect.value = '4';

    const serverSelect = make('select', '');
    const customInput = make('input', '', { placeholder: 'https://your-socket-server.example.com', value: activeServer });
    const presetUrls = config.servers.map(s => s.url);
    for (const s of config.servers) {
      serverSelect.append(make('option', `${s.label} (${serverLabel(s.url)})`, { value: s.url }));
    }
    serverSelect.append(make('option', 'Custom server URL…', { value: '__custom__' }));
    const isPreset = presetUrls.includes(activeServer);
    serverSelect.value = isPreset ? activeServer : '__custom__';

    const allowSameOrigin = presetUrls.includes('');
    const currentTargetServer = () => {
      if (serverSelect.value !== '__custom__') return serverSelect.value;
      const normalized = normalizeSocketUrl(customInput.value);
      if (normalized === '' && !allowSameOrigin) return null;
      return normalized;
    };

    const customWrap = make('div', '', { className: 'room-server-row' });
    const testBtn = button('Check', () => {
      const target = currentTargetServer();
      if (target === null) {
        status.textContent = 'Enter a valid http:// or https:// server URL.';
        return;
      }
      activeServer = target;
      safeStorageSet(SERVER_STORAGE_KEY, activeServer);
      void testServerHealth(activeServer, status);
    });
    customWrap.append(customInput, testBtn);
    const customRow = labelRow('Socket server URL', customWrap);
    customRow.hidden = isPreset && serverSelect.value !== '__custom__';

    const publicToggle = make('input', '', { type: 'checkbox', checked: true });
    const publicLabel = make('label', '', { className: 'room-check' });
    publicLabel.append(publicToggle, make('span', 'Show in region lobby (let nearby/country players see and join)'));

    const status = make('p', '', { className: 'wallet' });
    const serverNote = make('p', '', { className: 'room-meta' });
    const lobbySection = make('div', '', { className: 'room-lobby' });
    const lobbyList = make('div', '', {});

    function updateServerNote() {
      const target = currentTargetServer();
      if (target === null) {
        serverNote.textContent = 'Invalid Socket server URL.';
        return;
      }
      if (isMixedContent(target)) {
        serverNote.textContent = `Blocked http:// URL on https:// page. Use https:// for remote/tunnel hosts, or open ${target} directly on LAN.`;
      } else {
        serverNote.textContent = `Region: ${regionSelect.value} · Socket server: ${serverLabel(target)}`;
      }
    }

    function applyServerChoice() {
      const isCustom = serverSelect.value === '__custom__';
      customRow.hidden = !isCustom;
      (isCustom ? customWrap : quickCheckRow).append(testBtn);
      const target = currentTargetServer();
      if (target !== null) {
        activeServer = target;
        safeStorageSet(SERVER_STORAGE_KEY, activeServer);
      }
      updateServerNote();
    }

    serverSelect.addEventListener('change', () => {
      if (serverSelect.value !== '__custom__') customInput.value = serverSelect.value;
      applyServerChoice();
    });
    customInput.addEventListener('input', applyServerChoice);
    regionSelect.addEventListener('change', () => {
      selectedRegion = regionSelect.value;
      safeStorageSet(REGION_STORAGE_KEY, selectedRegion);
      updateServerNote();
    });

    function join(requestedCode) {
      if (navigator.onLine === false) {
        status.textContent = 'You are offline. Free Play and Missions work offline; connect to Wi-Fi or internet for Multiplayer.';
        return;
      }
      const targetUrl = currentTargetServer();
      if (targetUrl === null) {
        status.textContent = 'Enter a valid Socket server URL (https://…).';
        return;
      }
      if (isMixedContent(targetUrl)) {
        status.textContent = 'Browsers block http:// servers from an https:// site. Use an https:// tunnel/Render host or open the LAN http:// address directly.';
        return;
      }
      activeServer = targetUrl;
      safeStorageSet(SERVER_STORAGE_KEY, activeServer);
      const sock = ensureSocket(activeServer);
      if (!sock) {
        status.textContent = 'Multiplayer client is not available offline.';
        return;
      }

      selectedVehicle = settings.selected;
      selectedRegion = regionSelect.value;
      safeStorageSet(REGION_STORAGE_KEY, selectedRegion);
      const cleanDriverName = name.value.trim().slice(0, 20);
      if (cleanDriverName) {
        safeStorageSet(DRIVER_NAME_KEY, cleanDriverName);
        hooks.setDriverName?.(cleanDriverName);
      }
      const maxPlayers = Number(sizeSelect.value) || 4;
      const raceDistance = selectedRaceDistance();
      const hostDisp = serverLabel(activeServer);
      status.textContent = sock.connected ? 'Joining room…' : `Connecting to ${hostDisp} (free hosts may take 20–40s to wake)…`;
      const waitMs = sock.connected ? 8000 : 25000;
      if (!sock.connected) sock.connect();
      sock.timeout(waitMs).emit('join-room', {
        name: name.value,
        code: requestedCode,
        mode: 'distance',
        raceDistance,
        color: color.value,
        vehicle: settings.selected,
        maxPlayers,
        region: selectedRegion,
        isPublic: publicToggle.checked,
      }, (error, result) => {
        if (error || result?.error) {
          status.textContent = result?.error
            ? `${result.error} (${hostDisp})`
            : `Could not reach ${hostDisp}. Check the server or click Check.`;
          return;
        }
        roomCode = result.code;
        roomMaxPlayers = result.maxPlayers || maxPlayers;
        roomDistance = result.raceDistance || raceDistance;
        roomRegion = result.region || selectedRegion;
        roomPublic = Boolean(result.isPublic);
        mySpawn = result.spawn ?? { distance: 0, x: 1.84 };
        hooks.correct({ distance: mySpawn.distance, x: mySpawn.x, speed: 0 });
        roomScreen();
      });
    }

    function refreshLobby() {
      if (navigator.onLine === false) {
        lobbyList.replaceChildren(make('p', 'Connect to internet to browse regional rooms.', { className: 'room-meta' }));
        return;
      }
      const targetUrl = currentTargetServer();
      if (targetUrl === null || isMixedContent(targetUrl)) {
        lobbyList.replaceChildren(make('p', 'Select a valid reachable server first.', { className: 'room-meta' }));
        return;
      }
      activeServer = targetUrl;
      const sock = ensureSocket(activeServer);
      if (!sock) return;
      lobbyList.replaceChildren(make('p', `Checking public rooms in ${regionSelect.value}…`, { className: 'room-meta' }));
      if (!sock.connected) sock.connect();
      const renderRooms = (rooms, noteText = '') => {
        const items = rooms.map(r => {
          const item = make('div', '', { className: 'room-lobby-item' });
          const info = make('div', '');
          info.append(make('strong', `${r.code} · ${r.hostName}`), make('small', `${r.mode} · ${r.players}/${r.maxPlayers} drivers · ${r.region}`));
          item.append(info, button('Join', () => join(r.code)));
          return item;
        });
        if (noteText) items.unshift(make('p', noteText, { className: 'room-meta' }));
        lobbyList.replaceChildren(...items);
      };
      sock.timeout(12000).emit('list-rooms', { region: regionSelect.value }, (error, res) => {
        if (error || !Array.isArray(res?.rooms)) {
          lobbyList.replaceChildren(make('p', `Could not load rooms from ${serverLabel(activeServer)}.`, { className: 'room-meta' }));
          return;
        }
        if (res.rooms.length) {
          renderRooms(res.rooms);
          return;
        }
        if (regionSelect.value === 'Global') {
          lobbyList.replaceChildren(make('p', 'No public rooms waiting yet. Create one above!', { className: 'room-meta' }));
          return;
        }
        sock.timeout(12000).emit('list-rooms', { region: 'All' }, (fallbackErr, allRes) => {
          if (fallbackErr || !Array.isArray(allRes?.rooms) || !allRes.rooms.length) {
            lobbyList.replaceChildren(make('p', `No public rooms waiting in ${regionSelect.value} yet. Create one above!`, { className: 'room-meta' }));
            return;
          }
          renderRooms(allRes.rooms, `No rooms in ${regionSelect.value} · Showing open rooms in other regions:`);
        });
      });
    }

    const actions = make('div', '', { className: 'room-actions' });
    actions.append(
      button('Create room', () => join('')),
      button('Join room', () => {
        if (code.value.trim()) join(code.value);
        else status.textContent = 'Enter a room code.';
      }),
    );

    const lobbyHead = make('div', '', { className: 'room-lobby-head' });
    lobbyHead.append(make('strong', 'Open rooms in region'), button('Find rooms', refreshLobby));
    lobbyList.append(make('p', 'Tap "Find rooms" to browse public rooms for your selected region.', { className: 'room-meta' }));
    lobbySection.append(lobbyHead, lobbyList);

    const quickCheckRow = make('div', '', { className: 'room-server-row' });
    quickCheckRow.append(serverSelect);
    if (isPreset) quickCheckRow.append(testBtn);

    updateServerNote();
    content.replaceChildren(
      labelRow('Driver name', name),
      labelRow('Paint', color),
      labelRow('Region / Country', regionSelect),
      labelRow('Socket server', quickCheckRow),
      customRow,
      labelRow('Race distance', distanceSelect),
      customDistanceRow,
      labelRow('Room size', sizeSelect),
      publicLabel,
      labelRow('Join code', code),
      actions,
      serverNote,
      status,
      lobbySection,
    );
  }

  function roomScreen() {
    title.textContent = 'Room ' + roomCode;
    const actions = make('div', '', { className: 'room-actions' });
    if (state?.host === socket?.id && !state.started) actions.append(button('Start race', () => socket?.emit('start-room')));
    const copyBtn = button('Copy invite link', () => {
      const share = new URL(location.href);
      share.search = '';
      share.hash = '';
      share.searchParams.set('room', roomCode);
      if (activeServer && activeServer !== config.defaultServer) {
        share.searchParams.set('server', activeServer);
      }
      if (roomRegion && roomRegion !== 'Global') {
        share.searchParams.set('region', roomRegion);
      }
      const invite = share.toString();
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        navigator.clipboard.writeText(invite).then(() => {
          copyBtn.textContent = 'Invite link copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy invite link'; }, 1800);
        }).catch(() => {
          copyBtn.textContent = invite;
        });
      } else {
        copyBtn.textContent = invite;
      }
    });
    actions.append(copyBtn);
    actions.append(button('Leave room', () => {
      socket?.emit('leave-room');
      clear();
      hooks.leave();
      joinScreen();
    }));

    const driverCount = state?.players?.length ?? 1;
    const visibilityLabel = roomPublic ? 'Public in region' : 'Private code / link';
    const countdownText = state?.started && !begun
      ? ` · Starting in ${Math.max(1, Math.ceil((state.started - state.now) / 1000))}…`
      : '';
    const summary = make('p', `${state?.mode || `Distance Race · ${roomDistance} m`} · ${roomRegion} · ${driverCount}/${roomMaxPlayers} drivers · ${visibilityLabel}${countdownText}`);
    const roster = make('div', '', { className: 'room-lobby' });
    if (state?.players?.length) {
      roster.replaceChildren(
        make('strong', 'Drivers in lobby', { className: 'room-lobby-head' }),
        ...state.players.map((p, idx) => make('div', `${idx + 1}. ${p.name}${p.id === state.host ? ' (Host)' : ''}`, { className: 'room-meta' })),
      );
    }
    const hostHint = make('p', `Share code ${roomCode} · Server: ${serverLabel(activeServer)}`, { className: 'wallet' });
    content.replaceChildren(summary, actions, roster, hostHint);
  }

  document.querySelector('#multiplayer').addEventListener('click', () => {
    panel.dataset.section = 'multiplayer';
    hooks.pause();
    if (roomCode) roomScreen(); else void joinScreen();
    panel.showModal();
  });

  function remove(car) {
    scene.remove(car.body);
    car.exhaust?.dispose();
    if (car.nameTag) {
      car.nameTag.material.map?.dispose();
      car.nameTag.material.dispose();
    }
    const geometries = new Set();
    car.body.traverse(node => {
      if (node.isMesh && !node.userData.sharedVehicleGeometry && node.userData.sharedVehicleGeometry !== false) geometries.add(node.geometry);
    });
    for (const geometry of geometries) geometry.dispose();
    car.body.userData.paint.dispose();
    car.body.userData.tailLight.dispose();
  }

  function createNameTagSprite(rawName) {
    const label = String(rawName || 'Driver').trim().slice(0, 16) || 'Driver';
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 56;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgba(11, 16, 22, 0.78)';
    ctx.beginPath();
    ctx.roundRect(12, 8, 232, 40, 14);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 193, 118, 0.6)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.font = 'bold 23px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f5f2ea';
    ctx.fillText(label, 128, 29, 212);
    const texture = new T.CanvasTexture(canvas);
    texture.colorSpace = T.SRGBColorSpace;
    const material = new T.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, sizeAttenuation: true });
    const sprite = new T.Sprite(material);
    sprite.scale.set(1.18, .26, 1);
    sprite.userData.noBatch = true;
    return sprite;
  }

  function sync(map, entries, distance, dt, create, snapNow = 0, now = performance.now()) {
    const ids = new Set(entries.map(entry => entry.id));
    for (const [id, car] of map) if (!ids.has(id)) { remove(car); map.delete(id); }
    for (const entry of entries) {
      const station = entry.station ?? entry.distance;
      const offset = entry.offset ?? entry.x;
      if (!map.has(entry.id)) {
        map.set(entry.id, {
          ...create(entry),
          station,
          offset,
          displaySpeed: entry.speed || 0,
          prevSpeed: entry.speed || 0,
          visualTurn: entry.turn ?? playerTurn(entry.steering ?? 0, entry.speed || 0),
          latVel: 0,
          snapNow: null,
          snapReceivedAt: now,
          snapStation: station,
          snapOffset: offset,
          snapSpeed: entry.speed || 0,
          flameLevel: 0,
        });
      }
      const car = map.get(entry.id);
      const previousStation = car.station, previousOffset = car.offset;
      advanceSyncedEntity(car, entry, snapNow, dt, now);
      car.headlights = entry.headlights !== false;
      const position = roadPosition(car.station, car.offset);
      car.body.position.set(position.x - roadX(distance), 0, position.z + distance);
      const travel = car.station - previousStation;
      const steer = entry.steering ?? T.MathUtils.clamp((car.offset - previousOffset) * 3 / Math.max(.05, Math.abs(travel)), -1, 1);
      const targetTurn = entry.turn ?? playerTurn(steer, car.displaySpeed);
      car.visualTurn = T.MathUtils.damp(car.visualTurn ?? targetTurn, targetTurn, 16, dt);
      car.body.rotation.y = position.heading + car.visualTurn;
      car.updateModel?.(Math.abs(car.station - distance));
      car.flashSignal?.(entry.signal, entry.signalAge ?? 0);
      car.animateWheels(Math.abs(travel) < 4 ? travel : 0, steer);
      if (car.exhaust) {
        const curSpeed = entry.speed || 0;
        const accel = dt > 0 ? (curSpeed - car.prevSpeed) / dt : 0;
        car.prevSpeed = curSpeed;
        if (entry.backfire || (accel > 5.5 && curSpeed > 8)) {
          car.flameLevel = Math.max(car.flameLevel, entry.backfire ? 1 : .82);
        }
        car.flameLevel = Math.max(0, car.flameLevel - dt * 4.5);
        car.exhaust.update(car.flameLevel, car.exhaustSpec.halfW, car.exhaustSpec.halfL, .24, now, dt);
      }
    }
  }

  function createRemoteVehicle(p) {
    const vehicle = vehicles[p.vehicle] ?? vehicles[0];
    const dims = dimensions(vehicle.type, vehicle.style);
    const car = vehicleBody(scene, vehicle.type, p.color, vehicle.style);
    const exhaust = vehicle.electric ? null : createExhaustFlames(car.body);
    const nameTag = createNameTagSprite(p.name);
    nameTag.position.set(0, (dims.height || 1.45) + .36, 0);
    car.body.add(nameTag);
    const fallbackParts = car.body.children.filter(node =>
      node.name !== 'Contact shade' && node !== nameTag && node !== exhaust?.group,
    );
    const rollFallback = car.animateWheels;
    let rollDetailed = null;
    car.animateWheels = (travel, steer) => {
      rollFallback(travel, steer);
      rollDetailed?.(travel, steer);
    };
    void loadVehicleAsset(vehicle).then(asset => {
      if (!asset || !car.body.parent) return;
      const detailed = asset.clone(true);
      detailed.traverse(node => {
        if (node.isMesh) {
          node.castShadow = true;
          node.userData.sharedVehicleGeometry = true;
        }
      });
      for (const part of fallbackParts) part.visible = false;
      car.body.add(detailed);
      rollDetailed = wheelAnimator(detailed);
    });
    return {
      ...car,
      exhaust,
      exhaustSpec: { halfW: dims.width * .28, halfL: dims.length * .50 },
      nameTag,
    };
  }

  return {
    get active() { return Boolean(roomCode); },
    get canDrive() { return begun && !finished && Date.now() - clockOffset >= respawnUntil; },
    leave() {
      if (!roomCode) return;
      socket?.emit('leave-room');
      clear();
      hooks.leave();
    },
    get elapsed() { return state?.elapsed ?? 0; },
    get route() { return state?.route ?? waitingRoute; },
    get score() { return state?.players.find(player => player.id === socket?.id)?.score || 0; },
    get vehicle() { return selectedVehicle; },
    send(now, drive) {
      if (!socket || !this.canDrive || now - lastSent < 20) return;
      lastSent = now;
      socket.volatile.emit('drive', drive);
    },
    render(distance, dt) {
      if (!state || !socket) return;
      const now = performance.now();
      const snapNow = state.now ?? 0;
      sync(remote, state.players.filter(p => p.id !== socket.id), distance, dt, createRemoteVehicle, snapNow, now);
      sync(npcs, state.npcs, distance, dt, p => trafficVehicle(scene, ...trafficSpecs[p.type]), snapNow, now);
    },
    visitVisible(visit) {
      for (const car of remote.values()) visit(car);
      for (const car of npcs.values()) visit(car);
    },
  };
}
