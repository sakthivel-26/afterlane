export const segmentLength = 18;
export const cityLength = 3_006;      // ~3,000 m (167 * 18 m)
export const forestLength = 5_004;    // ~5,000 m (278 * 18 m)
export const bridgeLength = 3_006;    // ~3,000 m (167 * 18 m)
export const desertLength = 10_008;   // ~10,000 m (556 * 18 m)
export const iceLength = 10_008;      // ~10,000 m (556 * 18 m)
export const desertStartDistance = cityLength + forestLength + bridgeLength;
export const desertDuration = 180;
export const junctionSpacing = 5_000;

export function nearestJunction(distance) {
  const station = Math.round(distance / junctionSpacing) * junctionSpacing;
  return station > 0 ? station : Infinity;
}

const cityShops = { kind: 'shops', name: 'City', lit: true, ambient: .88 };
const cityHomes = { kind: 'homes', name: 'City', lit: true, ambient: .82 };
const forest = { kind: 'forest', name: 'Cedar Woods', lit: false, ambient: 0 };
const bridge = { kind: 'bridge', name: 'North Channel Bridge', lit: false, ambient: .02 };
const desert = { kind: 'desert', name: 'Red Basin Desert', lit: false, ambient: 0 };
const ice = { kind: 'ice', name: 'Frostwood', lit: false, ambient: 0 };

const stages = [
  [cityLength, 'city'],
  [cityLength + forestLength, 'forest'],
  [cityLength + forestLength + bridgeLength, 'bridge'],
  [cityLength + forestLength + bridgeLength + desertLength, 'desert'],
  [cityLength + forestLength + bridgeLength + desertLength + iceLength, 'ice'],
  [cityLength + forestLength + bridgeLength + desertLength + iceLength + bridgeLength, 'bridge'],
];
export const routeCycleLength = stages.at(-1)[0];

export function districtAt(distance) {
  const pos = ((distance % routeCycleLength) + routeCycleLength) % routeCycleLength;
  const stage = stages.find(([end]) => pos < end)[1];
  if (stage === 'city') {
    const block = Math.floor(pos / 504) % 2;
    return block === 0 ? cityShops : cityHomes;
  }
  if (stage === 'forest') return forest;
  if (stage === 'bridge') return bridge;
  if (stage === 'desert') return desert;
  return ice;
}

export function districtLight(distance, progress) {
  return (districtAt(distance - 36, progress).ambient + 2 * districtAt(distance, progress).ambient +
    districtAt(distance + 36, progress).ambient) / 4;
}

export function newRouteProgress() {
  return { desertEntrance: desertStartDistance, desertSeconds: 0, desertExit: Infinity };
}

export function advanceRoute() {
  // World biomes now cycle continuously by distance.
}

const smooth = value => {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
};

export function weatherAt(seconds, setting = 'Clear Day') {
  if (setting !== 'Dynamic') {
    if (setting === 'Morning') return { weather: 'Clear', daylight: .84, morningGlow: 1, eveningGlow: 0 };
    if (setting === 'Evening Sunset') return { weather: 'Clear', daylight: .44, morningGlow: 0, eveningGlow: 1 };
    if (setting === 'Clear Day' || setting === 'Clear') return { weather: 'Clear', daylight: 1, morningGlow: 0, eveningGlow: 0 };
    if (setting === 'Clear Night') return { weather: 'Clear', daylight: 0, morningGlow: 0, eveningGlow: 0 };
    if (setting === 'Rainy Night') return { weather: 'Heavy rain', daylight: 0, morningGlow: 0, eveningGlow: 0 };
    if (setting === 'Light rain') return { weather: 'Light rain', daylight: .48, morningGlow: 0, eveningGlow: 0 };
    if (setting === 'Heavy rain') return { weather: 'Heavy rain', daylight: .26, morningGlow: 0, eveningGlow: 0 };
    if (setting === 'Thunderstorm') return { weather: 'Thunderstorm', daylight: .14, morningGlow: 0, eveningGlow: 0 };
    return { weather: setting, daylight: 1, morningGlow: 0, eveningGlow: 0 };
  }
  const time = (seconds + 145) % 360;
  const daylight = smooth((time - 92) / 38) * (1 - smooth((time - 306) / 43));
  const morningGlow = smooth((time - 82) / 20) * (1 - smooth((time - 134) / 30));
  const eveningGlow = smooth((time - 270) / 22) * (1 - smooth((time - 322) / 26));
  const weather = time < 41 || (time >= 183 && time < 226) ? 'Light rain' :
    time >= 287 && time < 316 ? 'Heavy rain' : time >= 316 && time < 337 ? 'Thunderstorm' : 'Clear';
  return { weather, daylight, morningGlow, eveningGlow };
}
