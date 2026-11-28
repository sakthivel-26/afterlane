import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as T from 'three';

import { prepareVehicleModel } from '../client/car.js';
import { hasAsset, loadCachedModel } from '../client/model-cache.js';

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
      const timer = setTimeout(() => rejectUrl(new Error(`Server start timeout: ${stderr}`)), 10000);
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
