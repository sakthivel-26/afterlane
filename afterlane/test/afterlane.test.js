import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { io as createSocketClient } from 'socket.io-client';
import * as T from 'three';

import { createExhaustFlames, prepareVehicleModel } from '../client/car.js';
import { hasAsset, loadCachedModel } from '../client/model-cache.js';
import { buildTraffic } from '../client/traffic.js';
import { advanceSyncedEntity, normalizeSocketUrl } from '../client/rooms.js';
import { buildVercelOutput } from '../scripts/build-vercel.js';
import { districtAt, routeCycleLength, weatherAt } from '../client/route.js';
import { createChaseWobbleState, stepChaseWobble } from '../client/chase-camera.js';
import { buildSuspension } from '../client/suspension.js';
import { buildFirebaseConfig } from '../server/site-manifest.js';
import { accountProfileKey, GUEST_PROFILE_KEY, hasMeaningfulProgress, mergeAccountProfiles } from '../client/profile-sync.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function countWindingAgreement(geometry) {
  const pos = geometry.attributes.position;
  const norm = geometry.attributes.normal;
  const idx = geometry.index;
  const tris = Math.floor((idx ? idx.count : pos.count) / 3);
  const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3();
  const na = new T.Vector3(), e1 = new T.Vector3(), e2 = new T.Vector3(), fn = new T.Vector3();
  let agree = 0, oppose = 0;
  for (let t = 0; t < tris; t++) {
    const i0 = idx ? idx.getX(t * 3) : t * 3;
    const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    c.fromBufferAttribute(pos, i2);
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    fn.crossVectors(e1, e2);
    na.fromBufferAttribute(norm, i0);
    if (fn.dot(na) >= 0) agree++;
    else oppose++;
  }
  return { agree, oppose, tris };
}

function invertIndexedGeometry(geometry) {
  const arr = geometry.index.array;
  for (let i = 0; i < arr.length; i += 3) {
    const tmp = arr[i + 1];
    arr[i + 1] = arr[i + 2];
    arr[i + 2] = tmp;
  }
  geometry.index.needsUpdate = true;
}

function invertNonIndexedGeometry(geometry) {
  const count = geometry.attributes.position.count;
  for (const attr of Object.values(geometry.attributes)) {
    const arr = attr.array;
    const stride = attr.itemSize;
    for (let t = 0; t < count; t += 3) {
      const b1 = (t + 1) * stride;
      const b2 = (t + 2) * stride;
      for (let k = 0; k < stride; k++) {
        const tmp = arr[b1 + k];
        arr[b1 + k] = arr[b2 + k];
        arr[b2 + k] = tmp;
      }
    }
    attr.needsUpdate = true;
  }
}

test('prepareVehicleModel repairs inverted indexed and non-indexed winding without flipping valid meshes', () => {
  const mat = new T.MeshStandardMaterial({ color: 0x2f8f5b });
  const indexedGeom = new T.BoxGeometry(1.8, 1.4, 4.5);
  invertIndexedGeometry(indexedGeom);

  const nonIndexedGeom = new T.BoxGeometry(0.7, 0.7, 0.3).toNonIndexed();
  invertNonIndexedGeometry(nonIndexedGeom);

  const validGeom = new T.BoxGeometry(1.0, 0.4, 2.0);

  const beforeBadIndexed = countWindingAgreement(indexedGeom);
  const beforeBadNonIndexed = countWindingAgreement(nonIndexedGeom);
  assert.equal(beforeBadIndexed.agree, 0);
  assert.equal(beforeBadIndexed.oppose, beforeBadIndexed.tris);
  assert.equal(beforeBadNonIndexed.agree, 0);
  assert.equal(beforeBadNonIndexed.oppose, beforeBadNonIndexed.tris);

  const root = new T.Group();
  const bodyMesh = new T.Mesh(indexedGeom, mat);
  const wheelMesh = new T.Mesh(nonIndexedGeom, mat);
  const validMesh = new T.Mesh(validGeom, mat);
  root.add(bodyMesh, wheelMesh, validMesh);

  const rigged = prepareVehicleModel(root, { type: 'Sedan', style: 'LP Scoop Sedan' });
  assert.ok(rigged);

  const afterIndexed = countWindingAgreement(indexedGeom);
  const afterNonIndexed = countWindingAgreement(nonIndexedGeom);
  const afterValid = countWindingAgreement(validGeom);

  assert.equal(afterIndexed.oppose, 0);
  assert.equal(afterIndexed.agree, afterIndexed.tris);
  assert.equal(afterNonIndexed.oppose, 0);
  assert.equal(afterNonIndexed.agree, afterNonIndexed.tris);
  assert.equal(afterValid.oppose, 0);
  assert.equal(afterValid.agree, afterValid.tris);
});

test('prepareVehicleModel dequantizes Int16 positions before batching static GLB meshes', () => {
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} });
  try {
    const sharedMat = new T.MeshStandardMaterial({ color: 0xffffff });
    const makeQuantizedBox = offsetZ => {
      const geom = new T.BoxGeometry(1.6, 1.0, 4.0);
      const pos = geom.attributes.position;
      const quantized = new Int16Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        quantized[i * 3] = Math.round(pos.getX(i) * 100);
        quantized[i * 3 + 1] = Math.round((pos.getY(i) + 0.5) * 100);
        quantized[i * 3 + 2] = Math.round((pos.getZ(i) + offsetZ) * 100);
      }
      geom.setAttribute('position', new T.BufferAttribute(quantized, 3));
      const mesh = new T.Mesh(geom, sharedMat);
      mesh.scale.setScalar(0.01);
      return mesh;
    };

    const root = new T.Group();
    root.add(makeQuantizedBox(-0.2), makeQuantizedBox(0.2));
    const rigged = prepareVehicleModel(root, { type: 'Sports car', style: 'BMW M4', asset: 'demo-quantized' });
    assert.ok(rigged);
    const box = new T.Box3().setFromObject(rigged);
    const size = box.getSize(new T.Vector3());
    assert.ok(size.z > 4.3, `expected scaled length > 4.3m, got ${size.z}`);
    assert.ok(box.min.y >= -0.05 && box.min.y <= 0.05, `expected minY near 0, got ${box.min.y}`);
  } finally {
    if (origDocDesc) Object.defineProperty(globalThis, 'document', origDocDesc);
    else delete globalThis.document;
  }
});

test('model-cache enforces online version match even without revision and falls back to cache offline', async () => {
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;

  const store = new Map();
  const makeResponse = (bytes, version) => ({
    ok: true,
    headers: new Headers(version ? { 'X-Afterlane-Model-Version': version } : {}),
    arrayBuffer: async () => bytes,
    clone() { return makeResponse(bytes, version); },
  });

  store.set('/models/demo.glb', makeResponse(new TextEncoder().encode('stale').buffer, 'v1'));

  const fakeCache = {
    match: async key => store.get(key) ?? undefined,
    put: async (key, val) => { store.set(key, val); },
    delete: async key => store.delete(key),
  };

  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      open: async () => fakeCache,
      match: async key => fakeCache.match(key),
    },
  });

  const parsedVersions = [];
  const fakeLoader = {
    parseAsync: async bytes => {
      const text = new TextDecoder().decode(bytes);
      parsedVersions.push(text);
      return { text };
    },
    loadAsync: async () => { throw new Error('unexpected network load'); },
  };

  try {
    // 1. Online with updated server hash (v2 != v1) and NO revision must reject stale v1 cache and fetch fresh v2.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
    let fetchCalls = 0;
    globalThis.fetch = async url => {
      fetchCalls++;
      if (url === '/model-versions.json') {
        return { ok: true, json: async () => ({ '/models/demo.glb': 'v2' }) };
      }
      return makeResponse(new TextEncoder().encode('fresh').buffer, 'v2');
    };

    const onlineRes = await loadCachedModel(fakeLoader, '/models/demo.glb');
    assert.equal(onlineRes.text, 'fresh');
    assert.equal(fetchCalls, 2);

    // 2. Offline with mismatched revision ('2' vs cached 'v2') still uses the locally cached model without fetching.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
    globalThis.fetch = async () => { throw new Error('network should not be called offline'); };

    const offlineRes = await loadCachedModel(fakeLoader, '/models/demo.glb', '2');
    assert.equal(offlineRes.text, 'fresh');
    assert.equal(await hasAsset('/models/demo.glb'), true);
    assert.equal(await hasAsset('/audio/missing.wav'), false);
    assert.deepEqual(parsedVersions, ['fresh', 'fresh']);
  } finally {
    if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
    else delete globalThis.navigator;
    globalThis.fetch = origFetch;
    if (origCaches === undefined) delete globalThis.caches;
    else Object.defineProperty(globalThis, 'caches', { configurable: true, value: origCaches });
  }
});

test('server serves offline-assets manifest with Three dependencies, download page, apk info, and sw no-cache', async () => {
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: rootDir,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const baseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let stderr = '';
      const timer = setTimeout(() => rejectUrl(new Error(`Server start timeout: ${stderr}`)), 20000);
      proc.stdout.on('data', chunk => {
        const m = chunk.toString().match(/http:\/\/[^\s]+/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[0]);
        }
      });
      proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
      proc.on('exit', code => {
        clearTimeout(timer);
        rejectUrl(new Error(`Server exited early (${code}): ${stderr}`));
      });
    });

    const manifestRes = await fetch(`${baseUrl}/offline-assets.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.ok(manifest.includes('/three/build/three.module.js'));
    assert.ok(manifest.includes('/three/build/three.core.js'));
    assert.ok(manifest.includes('/three/examples/jsm/shaders/OutputShader.js'));
    assert.equal(manifest.includes('/download.html'), false);
    assert.equal(manifest.includes('/sw.js'), false);

    const downloadRes = await fetch(`${baseUrl}/download`);
    assert.equal(downloadRes.status, 200);
    const html = await downloadRes.text();
    assert.match(html, /Download Afterlane/);

    const apkInfoRes = await fetch(`${baseUrl}/apk-info.json`);
    assert.equal(apkInfoRes.status, 200);
    const apkInfo = await apkInfoRes.json();
    assert.ok(typeof apkInfo.size === 'number' && apkInfo.size > 0);

    const swRes = await fetch(`${baseUrl}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('cache-control'), 'no-cache');
  } finally {
    proc.kill();
    await new Promise(r => proc.once('exit', r));
  }
});

test('buildTraffic supports up to 40 active non-overlapping vehicles inside visible range', () => {
  const scene = new T.Scene();
  const traffic = buildTraffic(scene);
  const playerFp = {
    points: [[-0.9, -2.2], [0.9, -2.2], [0.9, 2.2], [-0.9, 2.2]],
    radius: 2.5,
  };
  traffic.reset(100);
  traffic.update(0.05, 100, 1.84, 40, false, 20, playerFp, 0, { distance: 99, x: 1.84 }, () => {}, () => {}, 'Low', 1);

  const active = traffic.getActive();
  assert.equal(active.length, 40);
  for (const car of active) {
    assert.ok(car.station >= 64 && car.station <= 448, `station ${car.station} out of dense highway window`);
    if (car.station >= 76 && car.station <= 142) {
      assert.notEqual(car.lane, 2, 'reset must keep starter lane clear near player');
    }
  }

  // Advance player distance to trigger respawns and verify every vehicle stays inside the visible recycle window.
  for (let step = 1; step <= 20; step++) {
    const d = 100 + step * 15;
    traffic.update(0.1, d, 1.84, 40, false, 45, playerFp, 0, { distance: d - 4.5, x: 1.84 }, () => {}, () => {}, 'Low', 1);
  }
  for (const car of traffic.getActive()) {
    assert.ok(car.station >= 364 && car.station <= 748, `recycled station ${car.station} escaped highway window at distance 400`);
  }
});

test('normalizeSocketUrl handles empty values, protocols, domains, and local LAN addresses', () => {
  assert.equal(normalizeSocketUrl(''), '');
  assert.equal(normalizeSocketUrl('wss://afterlane.onrender.com/'), 'https://afterlane.onrender.com');
  assert.equal(normalizeSocketUrl('afterlane.onrender.com/path'), 'https://afterlane.onrender.com');
  assert.equal(normalizeSocketUrl('192.168.1.25:3000'), 'http://192.168.1.25:3000');
  assert.equal(normalizeSocketUrl('ftp://invalid.example.com'), null);
});

test('buildVercelOutput generates static frontend, Three deps, Socket.IO client, and multiplayer config', async () => {
  const outDir = await mkdtemp(resolve(tmpdir(), 'afterlane-vercel-dist-'));
  try {
    const result = await buildVercelOutput({
      outDir,
      env: { MULTIPLAYER_URL: 'https://socket-in.example.com/' },
    });

    for (const rel of [
      'index.html',
      'download.html',
      'sw.js',
      'socket.io/socket.io.js',
      '.well-known/assetlinks.json',
      'three/build/three.module.js',
      'offline-assets.json',
      'model-versions.json',
      'apk-info.json',
      'multiplayer-config.json',
      'healthz.txt',
    ]) {
      await access(resolve(outDir, rel));
    }

    const mpConfig = JSON.parse(await readFile(resolve(outDir, 'multiplayer-config.json'), 'utf8'));
    assert.equal(mpConfig.defaultServer, 'https://socket-in.example.com');
    assert.ok(mpConfig.servers.some(s => s.url === 'https://socket-in.example.com'));
    assert.equal(result.multiplayerConfig.defaultServer, 'https://socket-in.example.com');
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('multiplayer rooms enforce 4-player maxPlayers cap, regional lobby filtering, and CORS config', async () => {
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: rootDir,
    env: { ...process.env, PORT: '0', MULTIPLAYER_URL: 'https://edge-socket.example.com' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const clients = [];
  try {
    const baseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let stderr = '';
      const timer = setTimeout(() => rejectUrl(new Error(`Server start timeout: ${stderr}`)), 20000);
      proc.stdout.on('data', chunk => {
        const m = chunk.toString().match(/http:\/\/[^\s]+/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[0]);
        }
      });
      proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
      proc.on('exit', code => {
        clearTimeout(timer);
        rejectUrl(new Error(`Server exited early (${code}): ${stderr}`));
      });
    });

    const configRes = await fetch(`${baseUrl}/multiplayer-config.json`);
    assert.equal(configRes.status, 200);
    const fbRes = await fetch(`${baseUrl}/firebase-config.json`);
    assert.equal(fbRes.status, 200);
    const fbCfg = await fbRes.json();
    assert.equal(typeof fbCfg.configured, 'boolean');
    assert.equal(configRes.headers.get('access-control-allow-origin'), '*');
    const cfg = await configRes.json();
    assert.equal(cfg.defaultServer, 'https://edge-socket.example.com');

    const connectClient = () => new Promise((resolveClient, rejectClient) => {
      const sock = createSocketClient(baseUrl, { forceNew: true, transports: ['websocket'] });
      clients.push(sock);
      sock.once('connect', () => resolveClient(sock));
      sock.once('connect_error', rejectClient);
    });
    const emitAck = (sock, event, payload) => new Promise(resolveAck => {
      sock.emit(event, payload, resolveAck);
    });

    const host = await connectClient();
    const created = await emitAck(host, 'join-room', {
      name: 'Arjun',
      mode: 'distance',
      raceDistance: 1500,
      maxPlayers: 4,
      region: 'India',
      isPublic: true,
    });
    assert.equal(created.maxPlayers, 4);
    assert.equal(created.raceDistance, 1500);
    assert.equal(created.region, 'India');
    assert.equal(created.isPublic, true);
    assert.ok(created.spawn && typeof created.spawn.x === 'number');

    const spawns = new Set([`${created.spawn.distance}:${created.spawn.x}`]);

    const browser = await connectClient();
    const indiaRooms = await emitAck(browser, 'list-rooms', { region: 'India' });
    assert.equal(indiaRooms.rooms.length, 1);
    assert.equal(indiaRooms.rooms[0].code, created.code);
    assert.equal(indiaRooms.rooms[0].raceDistance, 1500);

    const europeRooms = await emitAck(browser, 'list-rooms', { region: 'Europe' });
    assert.equal(europeRooms.rooms.length, 0);

    // Fill slots 2, 3, and 4 cleanly with distinct grid positions, then verify 5th player is rejected.
    for (const driverName of ['Vikram', 'Karthik', 'Meera']) {
      const peer = await connectClient();
      const joined = await emitAck(peer, 'join-room', { name: driverName, code: created.code });
      assert.equal(joined.code, created.code);
      spawns.add(`${joined.spawn.distance}:${joined.spawn.x}`);
    }
    assert.equal(spawns.size, 4);

    const fifth = await connectClient();
    const rejected = await emitAck(fifth, 'join-room', { name: 'Extra', code: created.code });
    assert.match(rejected.error, /Room is full \(4\/4\)/);
  } finally {
    for (const c of clients) c.disconnect();
    proc.kill();
    await new Promise(r => proc.once('exit', r));
  }
});

test('route cycles through 3km lit City, 5km dark Forest, 3km Bridge, 10km Desert, 10km Ice, and 3km Bridge', () => {
  assert.equal(districtAt(100).name, 'City');
  assert.equal(districtAt(100).lit, true);
  assert.equal(districtAt(3500).kind, 'forest');
  assert.equal(districtAt(3500).lit, false);
  assert.equal(districtAt(3500).ambient, 0);
  assert.equal(districtAt(8500).kind, 'bridge');
  assert.equal(districtAt(12000).kind, 'desert');
  assert.equal(districtAt(12000).ambient, 0);
  assert.equal(districtAt(22000).kind, 'ice');
  assert.equal(districtAt(22000).ambient, 0);
  assert.equal(districtAt(31500).kind, 'bridge');
  assert.equal(districtAt(routeCycleLength + 100).name, 'City');
  assert.equal(districtAt(routeCycleLength + 100).lit, true);
});

test('buildFirebaseConfig parses JSON or individual env vars and keeps Guest/Account saves isolated', () => {
  assert.equal(buildFirebaseConfig({}).configured, true);
  assert.equal(buildFirebaseConfig({}).config.projectId, 'afterlane-6a533');
  assert.deepEqual(buildFirebaseConfig({ FIREBASE_DISABLED: '1' }), { configured: false, config: null });
  const parsed = buildFirebaseConfig({
    FIREBASE_CONFIG_JSON: JSON.stringify({
      apiKey: 'AIzaTestKey',
      authDomain: 'afterlane-app.firebaseapp.com',
      projectId: 'afterlane-app',
      storageBucket: 'afterlane-app.appspot.com',
      messagingSenderId: '123456',
      appId: '1:123456:web:abc',
    }),
  });
  assert.equal(parsed.configured, true);
  assert.equal(parsed.config.projectId, 'afterlane-app');

  assert.equal(GUEST_PROFILE_KEY, 'afterlane-profile-v2');
  assert.equal(accountProfileKey('user-42'), 'afterlane-account-user-42-v2');
  assert.notEqual(accountProfileKey('user-42'), GUEST_PROFILE_KEY);

  const cloudProgress = { balance: 2400, owned: [11, 2], missionUnlocked: 4, updatedAt: 5000 };
  const wipedLocal = { balance: 0, owned: [11], missionUnlocked: 1, updatedAt: 9999 };
  const recovered = mergeAccountProfiles(cloudProgress, wipedLocal);
  assert.equal(recovered.shouldPush, false);
  assert.equal(recovered.profile.balance, 2400);

  const newerLocal = { balance: 3200, owned: [11, 2, 0], missionUnlocked: 5, updatedAt: 8000 };
  const pushed = mergeAccountProfiles(cloudProgress, newerLocal);
  assert.equal(pushed.shouldPush, true);
  assert.equal(pushed.profile.balance, 3200);
  assert.equal(hasMeaningfulProgress(wipedLocal), false);
});

test('weatherAt exposes Morning yellowish sky, Evening Sunset red sky, and multi-phase Dynamic cycles', () => {
  const morning = weatherAt(0, 'Morning');
  assert.equal(morning.weather, 'Clear');
  assert.equal(morning.morningGlow, 1);
  assert.equal(morning.eveningGlow, 0);

  const evening = weatherAt(0, 'Evening Sunset');
  assert.equal(evening.weather, 'Clear');
  assert.equal(evening.eveningGlow, 1);
  assert.equal(evening.morningGlow, 0);

  const night = weatherAt(0, 'Clear Night');
  assert.equal(night.daylight, 0);

  let sawMorning = false;
  let sawEvening = false;
  for (let s = 0; s < 360; s += 5) {
    const dyn = weatherAt(s, 'Dynamic');
    if (dyn.morningGlow > 0.5) sawMorning = true;
    if (dyn.eveningGlow > 0.5) sawEvening = true;
  }
  assert.equal(sawMorning, true);
  assert.equal(sawEvening, true);
});

test('advanceSyncedEntity predicts remote vehicle motion monotonically between snapshots without jitter', () => {
  const car = {
    station: 100,
    offset: 1.84,
    displaySpeed: 30,
    latVel: 0,
    snapNow: 1000,
    snapReceivedAt: 1000,
    snapStation: 100,
    snapOffset: 1.84,
    snapSpeed: 30,
  };
  const entry = { station: 100, offset: 1.84, speed: 30 };
  // Step 3 consecutive 16ms frames before the next server packet arrives (no backward snap!).
  let prev = car.station;
  for (let f = 1; f <= 3; f++) {
    const t = 1000 + f * 16;
    advanceSyncedEntity(car, entry, 1000, 0.016, t);
    assert.ok(car.station > prev, `expected forward motion on frame ${f}, got ${car.station} <= ${prev}`);
    prev = car.station;
  }
  assert.ok(Math.abs(car.station - (100 + 30 * 0.048)) < 0.05);

  // Sudden large jump (>18m) snaps cleanly for crash/respawn reset.
  advanceSyncedEntity(car, { station: 20, offset: -1.84, speed: 0 }, 2000, 0.016, 1064);
  assert.equal(car.station, 20);
  assert.equal(car.offset, -1.84);
});

test('cabin suspension getters and chase camera wobble respond dynamically to steering and acceleration', () => {
  const susp = buildSuspension();
  const body = { rotation: new T.Euler(), position: new T.Vector3() };
  for (let i = 0; i < 12; i++) {
    susp.update(body, 0.016, 8, 0.85, 32, { width: 1.9, length: 4.3 }, false, true);
  }
  assert.ok(susp.pitch > 0.01, `expected positive squat pitch under acceleration, got ${susp.pitch}`);
  assert.ok(susp.roll > 0.01, `expected positive roll while steering at speed, got ${susp.roll}`);

  const wobbleState = createChaseWobbleState();
  const out = { sway: 0, lift: 0, roll: 0, pitch: 0 };
  for (let i = 0; i < 12; i++) {
    stepChaseWobble(wobbleState, 1000 + i * 16, 42, 0.9, 9, true, 0.016, out);
  }
  assert.ok(out.sway > 0.05, `expected outward chase sway while steering, got ${out.sway}`);
  assert.ok(out.roll < -0.005, `expected camera banking roll tilt, got ${out.roll}`);
});

test('createExhaustFlames emits glowing spark splash particles at redline and decays cleanly', () => {
  const parent = new T.Group();
  const exhaust = createExhaustFlames(parent);
  assert.equal(exhaust.group.visible, false);
  for (let f = 0; f < 5; f++) {
    exhaust.update(0.95, 0.52, 2.1, 0.24, 1000 + f * 16, 0.016);
  }
  const sparksMesh = exhaust.group.children.find(c => c.isInstancedMesh);
  assert.ok(sparksMesh, 'expected InstancedMesh spark pool inside exhaust flame group');
  assert.ok(sparksMesh.count > 0, `expected spark particles spawned at high intensity, got ${sparksMesh.count}`);
  assert.equal(exhaust.group.visible, true);

  for (let f = 0; f < 40; f++) {
    exhaust.update(0, 0.52, 2.1, 0.24, 1100 + f * 20, 0.02);
  }
  assert.equal(sparksMesh.count, 0);
  assert.equal(exhaust.group.visible, false);
  exhaust.dispose();
});
