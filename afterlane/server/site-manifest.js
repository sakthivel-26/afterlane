import { readFile, readdir } from 'node:fs/promises';
import { posix, resolve, sep } from 'node:path';

const IMPORT_RE = /\b(?:import|from)\s*['"]([^'"]+)['"]/g;
const DEFAULT_STATIC_SOCKET_URL = 'https://afterlane.onrender.com';

export function normalizeServerUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

/** Collect every Three.js module imported directly or transitively by client scripts. */
export async function collectThreeDeps(clientDir, vendorDir, clientJsPaths) {
  const visited = new Set();
  const queue = [];
  const enqueueThree = webPath => {
    const clean = posix.normalize(webPath);
    if (clean.startsWith('/three/') && !visited.has(clean)) {
      visited.add(clean);
      queue.push(clean);
    }
  };

  for (const rel of clientJsPaths) {
    const code = await readFile(resolve(clientDir, rel), 'utf8').catch(() => '');
    for (const match of code.matchAll(IMPORT_RE)) {
      const spec = match[1];
      if (spec === 'three') enqueueThree('/three/build/three.module.js');
      else if (spec.startsWith('three/addons/')) enqueueThree('/three/examples/jsm/' + spec.slice('three/addons/'.length));
    }
  }

  const vendorRoot = resolve(vendorDir);
  while (queue.length) {
    const webPath = queue.shift();
    const diskPath = resolve(vendorRoot, '.' + webPath.slice(6));
    if (!diskPath.startsWith(vendorRoot + sep)) continue;
    const code = await readFile(diskPath, 'utf8').catch(() => '');
    const baseDir = posix.dirname(webPath);
    for (const match of code.matchAll(IMPORT_RE)) {
      const spec = match[1];
      if (spec.startsWith('.')) enqueueThree(posix.join(baseDir, spec));
    }
  }
  return [...visited];
}

/** Build the offline precache list for the client PWA Service Worker. */
export async function buildOfflineManifest(clientDir, vendorDir) {
  const assets = new Set(['/', '/socket.io/socket.io.js']);
  const clientFiles = await readdir(clientDir, { withFileTypes: true }).catch(() => []);
  const jsFiles = [];
  for (const entry of clientFiles) {
    if (!entry.isFile()) continue;
    if (entry.name === 'sw.js' || entry.name === 'download.html' || entry.name.endsWith('.apk')) continue;
    if (/\.(html|js|css|png|webmanifest)$/i.test(entry.name)) {
      assets.add('/' + entry.name);
      if (entry.name.endsWith('.js')) jsFiles.push(entry.name);
    }
  }
  const threeDeps = await collectThreeDeps(clientDir, vendorDir, jsFiles);
  for (const dep of threeDeps) assets.add(dep);
  const surfaces = await readdir(resolve(clientDir, 'surfaces'), { withFileTypes: true }).catch(() => []);
  for (const entry of surfaces) {
    if (entry.isFile()) assets.add('/surfaces/' + entry.name);
  }
  return [...assets];
}

/** Build public multiplayer server configuration from environment variables. */
export function buildMultiplayerConfig(env = process.env, { isStatic = false } = {}) {
  const configuredDefault = normalizeServerUrl(env.MULTIPLAYER_URL || env.SOCKET_URL || '');
  const defaultServer = configuredDefault || (isStatic ? DEFAULT_STATIC_SOCKET_URL : '');

  const servers = [];
  const seen = new Set();
  const addServer = (id, label, url) => {
    const clean = normalizeServerUrl(url);
    if (seen.has(clean)) return;
    seen.add(clean);
    servers.push({ id, label, url: clean });
  };

  if (!isStatic && !configuredDefault) {
    addServer('same-origin', 'This server (same host / LAN)', '');
  }

  const rawList = env.MULTIPLAYER_SERVERS_JSON || env.MULTIPLAYER_REGIONS_JSON;
  if (rawList) {
    try {
      const parsed = JSON.parse(rawList);
      if (Array.isArray(parsed)) {
        for (const [idx, item] of parsed.entries()) {
          if (!item || typeof item !== 'object' || typeof item.url !== 'string') continue;
          const clean = normalizeServerUrl(item.url);
          if (!/^https?:\/\//i.test(clean)) continue;
          addServer(String(item.id || `region-${idx + 1}`), String(item.label || clean), clean);
        }
      }
    } catch { /* Ignore malformed custom server list env var. */ }
  }

  if (defaultServer) {
    const label = configuredDefault ? 'Configured Multiplayer Server' : 'Global Server (Render)';
    addServer('default', label, defaultServer);
  }

  return { defaultServer, servers };
}

const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAAqLRuhEgkeDY3WPOTOBhC3Q6UYIMNvF4',
  authDomain: 'afterlane-6a533.firebaseapp.com',
  projectId: 'afterlane-6a533',
  storageBucket: 'afterlane-6a533.firebasestorage.app',
  messagingSenderId: '615777235645',
  appId: '1:615777235645:web:b2c00a3cb00bf904dc3dd4',
  measurementId: 'G-CZVQXCPYJF',
};

/** Build public Firebase Web SDK configuration from environment variables or default registered Web app. */
export function buildFirebaseConfig(env = process.env) {
  let raw = null;
  if (env.FIREBASE_CONFIG_JSON) {
    try {
      const parsed = JSON.parse(env.FIREBASE_CONFIG_JSON);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    } catch { /* Ignore malformed FIREBASE_CONFIG_JSON. */ }
  }
  const hasExplicit = Boolean(
    raw || env.FIREBASE_API_KEY || env.FIREBASE_AUTH_DOMAIN || env.FIREBASE_PROJECT_ID || env.FIREBASE_APP_ID,
  );
  if (env.FIREBASE_DISABLED === '1') return { configured: false, config: null };
  const base = hasExplicit ? {} : DEFAULT_FIREBASE_CONFIG;
  const config = {
    apiKey: String(raw?.apiKey || env.FIREBASE_API_KEY || base.apiKey || '').trim(),
    authDomain: String(raw?.authDomain || env.FIREBASE_AUTH_DOMAIN || base.authDomain || '').trim(),
    projectId: String(raw?.projectId || env.FIREBASE_PROJECT_ID || base.projectId || '').trim(),
    storageBucket: String(raw?.storageBucket || env.FIREBASE_STORAGE_BUCKET || base.storageBucket || '').trim(),
    messagingSenderId: String(raw?.messagingSenderId || env.FIREBASE_MESSAGING_SENDER_ID || base.messagingSenderId || '').trim(),
    appId: String(raw?.appId || env.FIREBASE_APP_ID || base.appId || '').trim(),
    ...(raw?.measurementId || env.FIREBASE_MEASUREMENT_ID || base.measurementId
      ? { measurementId: String(raw?.measurementId || env.FIREBASE_MEASUREMENT_ID || base.measurementId).trim() }
      : {}),
  };
  const configured = Boolean(config.apiKey && config.authDomain && config.projectId && config.appId);
  return {
    configured,
    config: configured ? config : null,
  };
}
