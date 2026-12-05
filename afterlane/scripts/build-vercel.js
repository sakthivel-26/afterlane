import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModelAssets } from '../server/model-assets.js';
import { buildFirebaseConfig, buildMultiplayerConfig, buildOfflineManifest, collectThreeDeps } from '../server/site-manifest.js';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const clientDir = resolve(rootDir, 'client');
const vendorDir = resolve(rootDir, 'node_modules/three');
const distDir = resolve(rootDir, 'dist');

export async function buildVercelOutput({ outDir = distDir, env = process.env } = {}) {
  await rm(outDir, { recursive: true, force: true });
  await cp(clientDir, outDir, { recursive: true });

  // Copy Vercel Analytics module
  const analyticsSrc = resolve(rootDir, 'node_modules/@vercel/analytics/dist/index.mjs');
  const analyticsDest = resolve(outDir, '@vercel/analytics/index.mjs');
  await mkdir(dirname(analyticsDest), { recursive: true });
  await cp(analyticsSrc, analyticsDest);

  const offlineAssets = await buildOfflineManifest(clientDir, vendorDir);
  // Add Vercel Analytics to offline assets
  offlineAssets.push('/@vercel/analytics/index.mjs');
  const clientJsPaths = offlineAssets
    .filter(p => p.startsWith('/') && !p.startsWith('/three/') && !p.startsWith('/socket.io/') && !p.startsWith('/@vercel/') && p.endsWith('.js'))
    .map(p => p.slice(1));
  const threeDeps = await collectThreeDeps(clientDir, vendorDir, clientJsPaths);

  for (const webPath of threeDeps) {
    const rel = webPath.slice('/three/'.length);
    const src = resolve(vendorDir, rel);
    const dest = resolve(outDir, 'three', rel);
    await mkdir(dirname(dest), { recursive: true });
    await cp(src, dest);
  }

  const socketClientSrc = resolve(rootDir, 'node_modules/socket.io-client/dist/socket.io.min.js');
  const socketClientDest = resolve(outDir, 'socket.io/socket.io.js');
  await mkdir(dirname(socketClientDest), { recursive: true });
  await cp(socketClientSrc, socketClientDest);

  const { versions } = await loadModelAssets();
  const apkStat = await stat(resolve(clientDir, 'afterlane.apk')).catch(() => null);
  const multiplayerConfig = buildMultiplayerConfig(env, { isStatic: true });
  const firebaseConfig = buildFirebaseConfig(env);

  await Promise.all([
    writeFile(resolve(outDir, 'model-versions.json'), JSON.stringify(versions)),
    writeFile(resolve(outDir, 'offline-assets.json'), JSON.stringify(offlineAssets)),
    writeFile(resolve(outDir, 'apk-info.json'), JSON.stringify({ size: apkStat?.size ?? 0 })),
    writeFile(resolve(outDir, 'multiplayer-config.json'), JSON.stringify(multiplayerConfig)),
    writeFile(resolve(outDir, 'firebase-config.json'), JSON.stringify(firebaseConfig)),
    writeFile(resolve(outDir, 'healthz.txt'), 'ok'),
  ]);

  return { outDir, offlineAssets, threeDeps, multiplayerConfig };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildVercelOutput();
  console.log(`Built Vercel static output at ${result.outDir} (${result.offlineAssets.length} offline assets, default multiplayer: ${result.multiplayerConfig.defaultServer || 'none'}).`);
}
