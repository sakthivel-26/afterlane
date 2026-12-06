import * as T from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildCar, createExhaustFlames, drawGauges, group, loadDriverHand, loadVehicleAsset } from './car.js';
import { buildRoad, buildSky, loadJunctionAsset, roadLimit, roadX, roadYaw } from './road.js';
import { buildTraffic, vehicleBody } from './traffic.js';
import { dimensions, vehicles } from './vehicle-specs.js';
import { buildRain, buildOptions, hydrateMobileStorage, isAndroidApp, isMobileDevice } from './options.js';
import { connectRooms } from './rooms.js';
import { drivingAudio } from './audio.js';
import { drivingEffects } from './effects.js';
import { advanceDrive, advanceSteering } from './drivetrain.js';
import { bladeAngle } from './glass.js';
import { advanceRoute, districtAt, newRouteProgress, weatherAt } from './route.js';
import { buildSnow } from './snow.js';
import { trafficLighting } from './traffic-lights.js';
import { countryBirds } from './birds.js';
import { bindChaseOrbit, chasePose, createChaseWobbleState, stepChaseWobble } from './chase-camera.js';
import { buildSuspension } from './suspension.js';
import { wheelAnimator } from './wheel-motion.js';
import { loadPlantKit } from './plants.js';
import { accountProfileKey, AUTH_MODE_KEY, createCloudAuth, formatAuthError, GUEST_PROFILE_KEY, LAST_UID_KEY, LOGIN_GATE_KEY } from './profile-sync.js';
import { bindTouchGear, bindTouchWheel } from './touch-controls.js';
import { readSoloRun } from './solo-run.js';
import { buildMissionMap, missions } from './missions.js';
import { animateLightbar, createLightbar, createMissionActors } from './mission-actors.js';
import { advanceFlight, createFlight, createLiftJets, flightRollAngle, startFlightRoll, toggleFlight, trafficClearance } from './flight.js';
import { createDebugOverlay, debugToggles, dprOverride } from './debug.js';

const viewport = document.querySelector('#viewport');
const intro = document.querySelector('#intro');
const start = document.querySelector('#start');
const playMissions = document.querySelector('#play-missions');
const openMultiplayerBtn = document.querySelector('#open-multiplayer');
const openSettingsBtn = document.querySelector('#open-settings');
const modeStatus = document.querySelector('#mode-status');
const hudCamera = document.querySelector('#hud-camera');
const hudCameraLabel = document.querySelector('#hud-camera-label');
const view = document.querySelector('#view');
const error = document.querySelector('#error');
const menu = document.querySelector('#top-menu');
const garagePanel = document.querySelector('#garage-panel');
const loadingScreen = document.querySelector('#loading-screen');
const loadingBarFill = document.querySelector('#loading-bar-fill');
const loadingProgress = document.querySelector('.loading-progress');
const loadingStatus = document.querySelector('#loading-status');

function setLoading(percent, message) {
  if (loadingBarFill) loadingBarFill.style.width = `${percent}%`;
  if (loadingProgress) loadingProgress.setAttribute('aria-valuenow', String(Math.round(percent)));
  if (loadingStatus && message) loadingStatus.textContent = message;
}

function initialVehicleIndex() {
  try {
    const isAccount = localStorage.getItem(AUTH_MODE_KEY) === 'firebase';
    const uid = isAccount ? localStorage.getItem(LAST_UID_KEY) : '';
    const storageKey = uid ? accountProfileKey(uid) : GUEST_PROFILE_KEY;
    const saved = JSON.parse(localStorage.getItem(storageKey)) ?? (uid ? JSON.parse(localStorage.getItem(GUEST_PROFILE_KEY)) : null);
    const unlockedM4 = Boolean(saved?.missionCompleted?.[5]);
    if (Number.isInteger(saved?.selected) && vehicles[saved.selected] && (saved.selected !== 0 || unlockedM4 || saved.bmwM4Bought)) {
      return saved.selected;
    }
  } catch { /* Use default starter car. */ }
  return 11; // Classic Mini
}

let swReady = false;
function refreshModeStatus() {
  if (!modeStatus) return;
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!online) {
    modeStatus.textContent = swReady
      ? 'Offline mode · Missions & Free Play ready'
      : 'Offline mode · Solo drive available';
    return;
  }
  modeStatus.textContent = swReady
    ? 'Offline ready (1st) · Online Multiplayer available'
    : 'Solo works offline · Online Multiplayer ready';
}
let driveActive = false;
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloadedForSw = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloadedForSw && !driveActive) {
      reloadedForSw = true;
      location.reload();
    }
  });
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(reg => {
    swReady = Boolean(reg.active || reg.waiting || reg.installing);
    refreshModeStatus();
    void reg.update().catch(() => {});
    return navigator.serviceWorker.ready;
  }).then(() => {
    swReady = true;
    refreshModeStatus();
  }).catch(() => {});
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', refreshModeStatus);
  window.addEventListener('offline', refreshModeStatus);
}
refreshModeStatus();

let renderer;
try {
  setLoading(12, 'Initializing graphics engine…');
  await hydrateMobileStorage();
  renderer = new T.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
  renderer.info.autoReset = false;
  renderer.shadowMap.enabled = false;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  const initialIndex = initialVehicleIndex();
  let loadedSteps = 0;
  const stepLoad = (label, promise) => promise.then(result => {
    loadedSteps++;
    setLoading(15 + loadedSteps * 15, label);
    return result;
  });
  const [plants, driverHand, junctionAsset, initialCarAsset] = await Promise.all([
    stepLoad('Loading roadside foliage…', loadPlantKit()),
    stepLoad('Loading driver controls…', loadDriverHand()),
    stepLoad('Loading highway junctions…', loadJunctionAsset()),
    stepLoad('Loading equipped vehicle…', loadVehicleAsset(vehicles[initialIndex])),
  ]);
  setLoading(80, 'Building highway & traffic…');
  await new Promise(resolve => requestAnimationFrame(resolve));
  start.textContent = 'Free Play';
  run(renderer, plants, driverHand, junctionAsset, initialIndex, initialCarAsset);
  setLoading(100, 'Ready to drive');
  start.disabled = false;
  if (playMissions) playMissions.disabled = false;
  loadingScreen?.classList.add('is-hidden');
  if (typeof navigator !== 'undefined' && navigator.onLine !== false) {
    fetch('/multiplayer-config.json', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(cfg => {
        const wakeUrl = cfg?.defaultServer;
        if (wakeUrl) void fetch(`${wakeUrl}/healthz`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
      })
      .catch(() => {});
  }
} catch (cause) {
  loadingScreen?.classList.add('is-hidden');
  error.textContent = renderer
    ? 'Afterlane hit an error while loading the driving scene.'
    : 'The driving view requires a browser with WebGL 2 and graphics acceleration enabled.';
  renderer?.dispose();
  renderer?.domElement.remove();
  error.hidden = false;
  start.disabled = true;
  console.error(cause);
}

function run(renderer, plants, driverHand, junctionAsset, initialIndex = 0, initialCarAsset = null) {
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.outputColorSpace = T.SRGBColorSpace;
  viewport.append(renderer.domElement);

  const scene = new T.Scene();
  const studioEnv = new RoomEnvironment();
  const pmrem = new T.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(studioEnv,.08).texture;
  scene.environmentIntensity = .42;
  studioEnv.dispose();
  pmrem.dispose();
  const forestFog = new T.Color(0x020306), townFog = new T.Color(0x0b121b);
  const dayFog = new T.Color(0xc2dcf2), snowFog = new T.Color(0xb1bfcd);
  const morningFog = new T.Color(0xf0ce7c), eveningFog = new T.Color(0xc44b39);
  const nightSky = new T.Color(0x0e1626), sunSky = new T.Color(0xdcf0ff);
  const morningSkyTint = new T.Color(0xfff0b2), eveningSkyTint = new T.Color(0xf2795e);
  const nightGround = new T.Color(0x09080b), sunGround = new T.Color(0xc6a982);
  const nightKeyColor = new T.Color(0x45587c), sunColor = new T.Color(0xfff1cc);
  const morningSunColor = new T.Color(0xffe178), eveningSunColor = new T.Color(0xff724c);
  const skyFogBlend = new T.Color(), skyAmbBlend = new T.Color(), keyTargetColor = new T.Color();
  scene.fog = new T.FogExp2(dayFog, isAndroidApp ? .006 : .004);
  const ambient = new T.HemisphereLight(0xc6d7fc, 0x79624b, .9);
  scene.add(ambient);
  const moon = new T.DirectionalLight(0xadc3ec, .55);
  moon.position.set(-6,9,-5);
  scene.add(moon);
  const key = new T.DirectionalLight(0xfff1cc, .40);
  key.position.set(-14,24,-18);
  key.castShadow = true;
  key.shadow.mapSize.set(512, 512);
  key.shadow.camera.left = -18;
  key.shadow.camera.right = 18;
  key.shadow.camera.top = 34;
  key.shadow.camera.bottom = -14;
  key.shadow.camera.near = 4;
  key.shadow.camera.far = 72;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.025;
  scene.add(key);
  scene.add(key.target);
  const updateSky = buildSky(scene);
  const updateRoad = buildRoad(scene,plants,junctionAsset);
  const animateBirds = countryBirds(scene);

  const rig = group(scene);
  const car = buildCar(rig, driverHand, isMobileDevice ? 256 : 512, isMobileDevice ? 128 : 256);
  const liftJets = createLiftJets();
  car.exterior.add(liftJets);
  const actors = createMissionActors(scene);
  const playerLightbar = createLightbar();
  playerLightbar.visible = false;
  car.exterior.add(playerLightbar);
  const suspension = buildSuspension();
  const audio = drivingAudio();
  const camera = new T.PerspectiveCamera(68, 1, .035, isMobileDevice ? 300 : 380);
  const compiledTemplates = new WeakSet();
  const uploadedTextures = new WeakSet();
  const prepareTrafficShader = async template => {
    if (compiledTemplates.has(template)) return;
    compiledTemplates.add(template);
    if (typeof renderer.initTexture === 'function') {
      template.traverse(node => {
        if (!node.isMesh) return;
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const mat of mats) {
          if (!mat) continue;
          for (const key of ['map', 'roughnessMap', 'metalnessMap', 'normalMap', 'emissiveMap']) {
            const tex = mat[key];
            if (tex && !uploadedTextures.has(tex)) {
              uploadedTextures.add(tex);
              try { renderer.initTexture(tex); } catch {}
            }
          }
        }
      });
    }
    if (typeof renderer.compileAsync === 'function') {
      const probe = template.clone(true);
      probe.position.set(0, -10, -24);
      scene.add(probe);
      try { await renderer.compileAsync(probe, camera, scene); }
      finally { scene.remove(probe); }
    }
  };
  const traffic = buildTraffic(scene, prepareTrafficShader);
  const rain = buildRain(rig);
  const snow = buildSnow(rig);
  function tagPlayerShadows(object) {
    object?.traverse(node => {
      if (node.isMesh && node.name !== 'Contact shade') {
        node.castShadow = !node.material?.transparent;
        node.receiveShadow = !node.material?.transparent;
      }
    });
  }
  const customCars = vehicles.map(spec => {
    if (!spec) return null;
    const built = vehicleBody(car.exterior,spec.type,spec.color,spec.style);
    tagPlayerShadows(built.body);
    return built;
  });
  const playerSizes = vehicles.map(spec => spec && dimensions(spec.type,spec.style));
  const exteriorModels = [...customCars];
  const requestedModels = new Set();
  function attachVehicleAsset(index, asset) {
    if (!asset) return;
    const model = asset.clone(true);
    tagPlayerShadows(model);
    customCars[index].body.visible = false;
    const sprung = model.getObjectByName('Sprung exterior') ?? model;
    exteriorModels[index] = {body:model,sprung,animateWheels:wheelAnimator(model),footprint:model.userData.footprint};
    model.visible = false;
    car.exterior.add(model);
  }
  if (initialCarAsset) {
    requestedModels.add(initialIndex);
    attachVehicleAsset(initialIndex, initialCarAsset);
  }
  function requestModel(index) {
    if (requestedModels.has(index)) return;
    requestedModels.add(index);
    loadVehicleAsset(vehicles[index]).then(asset=>attachVehicleAsset(index, asset));
  }
  const touch = document.querySelector('#touch-drive');
  const flightControls = document.querySelector('#flight-controls');
  const flightButton = document.querySelector('#flight-toggle');
  const flightStatus = document.querySelector('#flight-status');
  const roadSpeed = document.querySelector('#road-speed');
  const drivePoints = document.querySelector('#drive-points');
  const flightCharge = document.querySelector('#flight-charge');
  const flightPercent = document.querySelector('#flight-percent');
  const verticalButtons = flightControls.querySelectorAll('[data-drive]');
  const touchTransmission = document.querySelector('#touch-transmission');
  const handbrakeButtons = document.querySelectorAll('[data-drive="Space"]');
  const touchSmoke = document.querySelector('#touch-smoke');
  const touchHeadlights = document.querySelector('#touch-headlights');
  const touchWipers = document.querySelector('#touch-wipers');
  const touchCabinLight = document.querySelector('#touch-cabin-light');
  const touchWheelElement = document.querySelector('#touch-wheel');
  const touchArrows = document.querySelector('#touch-arrows');
  const touchWheel = bindTouchWheel(touchWheelElement);
  const lamps = group(rig);
  const beams = [];
  for (const side of [-1, 1]) {
    const beam = new T.SpotLight(0xffe1ba, isAndroidApp ? 680 : 980, isAndroidApp ? 115 : 155, .44, .72, 1.02);
    beam.position.set(side*.67,.83,-2.22);
    beam.target.position.set(side*.85, .05, -29);
    lamps.add(beam, beam.target);
    beams.push(beam);
  }

  // Additive glow sprites on player headlights & taillights for High tier (no composer overhead).
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = glowCanvas.height = 64;
  const gctx = glowCanvas.getContext('2d');
  const ggrad = gctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  ggrad.addColorStop(0, 'rgba(255,255,255,1)');
  ggrad.addColorStop(0.35, 'rgba(255,255,255,0.55)');
  ggrad.addColorStop(1, 'rgba(255,255,255,0)');
  gctx.fillStyle = ggrad;
  gctx.fillRect(0, 0, 64, 64);
  const playerGlowTex = new T.CanvasTexture(glowCanvas);
  const headGlowMat = new T.SpriteMaterial({ map: playerGlowTex, color: 0xffe4bc, transparent: true, blending: T.AdditiveBlending, depthWrite: false, toneMapped: false, opacity: .75 });
  const tailPlayerGlowMat = new T.SpriteMaterial({ map: playerGlowTex, color: 0xff283e, transparent: true, blending: T.AdditiveBlending, depthWrite: false, toneMapped: false, opacity: .82 });
  const tailLensMat = new T.MeshBasicMaterial({ color: 0xff2438, toneMapped: false });
  const tailRoadWashMat = new T.MeshBasicMaterial({ map: playerGlowTex, color: 0xff1c32, transparent: true, blending: T.AdditiveBlending, depthWrite: false, toneMapped: false, opacity: .45 });
  const playerGlowGroup = group(car.exterior);
  const playerHeadGlows = [-1, 1].map(side => {
    const sp = new T.Sprite(headGlowMat);
    sp.position.set(side * .67, .64, -2.08);
    sp.scale.set(1.05, .75, 1);
    playerGlowGroup.add(sp);
    return sp;
  });
  const tailLensGeom = new T.BoxGeometry(.24, .07, .045);
  const playerTailLenses = [-1, 1].map(side => {
    const lens = new T.Mesh(tailLensGeom, tailLensMat);
    lens.position.set(side * .67, .68, 2.07);
    playerGlowGroup.add(lens);
    return lens;
  });
  const playerTailGlows = [-1, 1].map(side => {
    const sp = new T.Sprite(tailPlayerGlowMat);
    sp.position.set(side * .67, .68, 2.09);
    sp.scale.set(.95, .68, 1);
    playerGlowGroup.add(sp);
    return sp;
  });
  const playerTailRoadWash = new T.Mesh(new T.PlaneGeometry(2.8, 2.4), tailRoadWashMat);
  playerTailRoadWash.rotation.x = -Math.PI / 2;
  playerTailRoadWash.position.set(0, .035, 3.15);
  playerGlowGroup.add(playerTailRoadWash);
  const playerExhaust = createExhaustFlames(playerGlowGroup);
  let playerBackfire = 0;
  playerGlowGroup.visible = false;

  const effects = drivingEffects(renderer,scene,camera);
  const modes = ['Cabin', 'Hood', 'Chase'];
  let mode = 0;
  let playing = false;
  let started = false;
  let crashed = false;
  let points = 0, distancePoints = 0, gameTime = 0;
  let routeProgress = newRouteProgress();
  let accelerator = 0, pullBrakeUntil = 0;
  let gear = 1, rpm = 850, tilt = 0, tiltReady = false, sweep = 0;
  let headlights = 1, signal = 0, lastGear = 1, lastWipe = 0, lastTick = 0, lastFlash = false;
  let lastShift = -Infinity;
  let speed = 0, distance = 0, x = 1.84, steering = 0, yaw = 0, yawRate = 0, lateralSpeed = 0, steerScale = 1;
  let health = 100, impactGraceUntil = 0, toastTimer = 0, hitFlashTimer = 0;
  let activeMission = null;
  let roadWet = 0, roadWetHold = 0, roadWetPeak = 0;
  let chaseHeading = roadYaw(distance), chaseLateral = x, chaseAltitude = 0, chaseZoom = 0;
  const chaseWobbleState = createChaseWobbleState();
  const chaseWobble = { sway: 0, lift: 0, roll: 0, pitch: 0 };
  let cabinPitch = 0, cabinRoll = 0, cabinSway = 0;
  let lastTime = 0, lastGauge = -1, lastRunSave = 0;
  let soloDirty = false;
  const originalIntro = intro.querySelector('h1').innerHTML;
  const originalDescription = intro.querySelector('.sub').textContent;
  const held = new Set();
  const drivingPointers = new Map();
  let flight = createFlight();
  const inputs = new Set(['KeyW','KeyS','KeyA','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Space','KeyT','KeyG']);
  function has(...codes) {
    if (codes.some(code=>held.has(code))) return true;
    for (const button of drivingPointers.values()) if (codes.includes(button.dataset.drive)) return true;
    return false;
  }

  const options = buildOptions(() => {
    if (playing) setPlaying(false);
  }, () => traffic.reset(distance), {
    previewSound:vehicle => audio.preview(vehicle),
    stopSound:() => audio.stopPreview(),
    equip:() => {
      flight=createFlight(flight.charge);
      gear=1;
      rpm=850;
      const vehicle=vehicles[settings.selected];
      drawGauges(car.gauges,Math.abs(speed),headlights,rpm,vehicle.electric ? 'EV' : gear,0,vehicle.speed);
      requestModel(settings.selected);
      updatePointsHud();
    },
    onHydrate:() => {
      updatePointsHud();
      if (vehicles[settings.selected]) {
        const vehicle = vehicles[settings.selected];
        drawGauges(car.gauges, Math.abs(speed), headlights, rpm, vehicle.electric ? 'EV' : gear, 0, vehicle.speed);
        requestModel(settings.selected);
      }
      if (!playing && !activeMission && !rooms.active) restoreSolo();
    }
  });
  const settings = options.settings;
  const loginScreen = document.querySelector('#login-screen');
  const authDialog = document.querySelector('#auth-dialog');
  const menuAccountBtn = document.querySelector('#open-account');
  const authCloseBtn = document.querySelector('#auth-close');
  const authSignedIn = document.querySelector('#auth-signed-in');
  const authSignedOut = document.querySelector('#auth-signed-out');
  const authProviderLabel = document.querySelector('#auth-provider-label');
  const authUserEmail = document.querySelector('#auth-user-email');
  const authSyncBadge = document.querySelector('#auth-sync-badge');
  const authSyncNowBtn = document.querySelector('#auth-sync-now');
  const authImportGuestBtn = document.querySelector('#auth-import-guest');
  const authSwitchAccountBtn = document.querySelector('#auth-switch-account');
  const authSignOutGuestBtn = document.querySelector('#auth-signout-guest');
  const authLogoutBtn = document.querySelector('#auth-logout');
  const authOpenGateBtn = document.querySelector('#auth-open-gate');
  const authFeedback = document.querySelector('#auth-feedback');
  const gateFeedback = document.querySelector('#gate-feedback');
  const gateGuestBtn = document.querySelector('#gate-guest');
  const gateNameInput = document.querySelector('#gate-name');
  const authNameForm = document.querySelector('#auth-name-form');
  const authDriverNameInput = document.querySelector('#auth-driver-name');

  const authControlButtons = [
    '#gate-google', '#gate-signin', '#gate-signup', '#gate-reset', '#gate-guest',
    '#auth-google', '#auth-signin-btn', '#auth-signup-btn', '#auth-reset-btn',
    '#auth-sync-now', '#auth-import-guest', '#auth-save-name', '#auth-switch-account', '#auth-signout-guest', '#auth-logout', '#auth-open-gate',
  ].map(sel => document.querySelector(sel)).filter(Boolean);

  function setAuthMessage(msg = '') {
    if (authFeedback) authFeedback.textContent = msg;
    if (gateFeedback) gateFeedback.textContent = msg;
  }
  function setAuthBusy(busy) {
    for (const el of authControlButtons) el.disabled = busy;
  }
  let cloudAuth = null;
  function currentDriverName() {
    return (settings.driverName || cloudAuth?.state?.user?.displayName || '').trim().slice(0, 20);
  }
  function saveDriverNameSetting(rawName) {
    const clean = String(rawName || '').trim().slice(0, 20);
    if (!clean) return '';
    settings.driverName = clean;
    try { localStorage.setItem('afterlane-driver-name', clean); } catch {}
    options.save();
    return clean;
  }
  function showLoginGate(prefillEmail = '') {
    if (playing) setPlaying(false);
    if (authDialog?.open) authDialog.close();
    if (loginScreen) loginScreen.hidden = false;
    setAuthMessage('');
    if (gateNameInput && !gateNameInput.value) gateNameInput.value = currentDriverName();
    const gateEmail = document.querySelector('#gate-email');
    if (gateEmail) {
      if (prefillEmail) gateEmail.value = prefillEmail;
      setTimeout(() => gateEmail.focus(), 40);
    }
  }
  function hideLoginGate() {
    if (loginScreen) loginScreen.hidden = true;
  }
  const hasChosenGate = () => {
    try { return Boolean(localStorage.getItem(LOGIN_GATE_KEY)); } catch { return false; }
  };
  const markChosenGate = (mode = 'guest') => {
    try { localStorage.setItem(LOGIN_GATE_KEY, mode); } catch {}
  };
  let initialGateResolved = false;

  function renderAuthState(st) {
    if (st.user) {
      const label = st.user.email || st.user.displayName || 'Signed in';
      const displayLabel = st.user.displayName && st.user.displayName !== st.user.email?.split('@')[0]
        ? `${st.user.displayName} (${label})`
        : label;
      if (menuAccountBtn) menuAccountBtn.textContent = `Account · ${st.user.displayName || label}`;
      if (authProviderLabel) {
        authProviderLabel.textContent = st.user.providerId === 'google.com' ? 'Google Account' : 'Email Account';
      }
      if (authSignedIn) authSignedIn.hidden = false;
      if (authSignedOut) authSignedOut.hidden = true;
      if (authUserEmail) authUserEmail.textContent = displayLabel;
      if (authDriverNameInput) authDriverNameInput.value = currentDriverName() || st.user.displayName || '';
      if (authSyncBadge) {
        authSyncBadge.textContent = st.syncState === 'syncing' ? 'Syncing…' : st.syncState === 'offline' ? 'Offline cache' : st.syncState === 'error' ? 'Sync error' : 'Cloud synced';
      }
      markChosenGate('firebase');
      hideLoginGate();
      initialGateResolved = true;
    } else {
      if (menuAccountBtn) menuAccountBtn.textContent = 'Account · Guest';
      if (authSignedIn) authSignedIn.hidden = true;
      if (authSignedOut) authSignedOut.hidden = false;
      if (st.ready && !initialGateResolved) {
        initialGateResolved = true;
        if (!hasChosenGate()) showLoginGate();
      }
    }
    if (st.error) setAuthMessage(st.error);
  }

  let pendingGateName = '';
  cloudAuth = createCloudAuth({
    readGuestProfile: () => options.readGuestProfile(),
    onAccountLoad: (uid, mergedProfile, scheduleSave) => {
      const applied = options.setAccountScope(uid, mergedProfile, scheduleSave);
      const userObj = cloudAuth?.state?.user;
      if (pendingGateName) {
        saveDriverNameSetting(pendingGateName);
        void cloudAuth.updateDisplayName(pendingGateName);
        pendingGateName = '';
      } else if (!settings.driverName && userObj?.displayName) {
        saveDriverNameSetting(userObj.displayName);
      }
      markChosenGate('firebase');
      hideLoginGate();
      if (authDialog?.open) authDialog.close();
      return options.exportProfile();
    },
    onGuestMode: () => {
      options.setAccountScope(null, null, null);
    },
    onStatusChange: renderAuthState,
  });
  void cloudAuth.init();
  if (!hasChosenGate() && (() => { try { return localStorage.getItem(AUTH_MODE_KEY) !== 'firebase'; } catch { return true; } })()) {
    showLoginGate();
  }
  function openAuthDialog() {
    if (playing) setPlaying(false);
    setAuthMessage('');
    renderAuthState(cloudAuth.state);
    authDialog?.showModal();
  }
  menuAccountBtn?.addEventListener('click', openAuthDialog);
  authCloseBtn?.addEventListener('click', () => authDialog?.close());

  async function runAuthAction(fn, okMsg = '') {
    setAuthBusy(true);
    setAuthMessage('');
    try {
      await fn();
      if (okMsg) setAuthMessage(okMsg);
    } catch (err) {
      setAuthMessage(formatAuthError(err));
    } finally {
      setAuthBusy(false);
    }
  }
  function bindAuthForm(googleSel, formSel, emailSel, passSel, signUpSel, resetSel, nameSel = null) {
    document.querySelector(googleSel)?.addEventListener('click', () => {
      if (nameSel) pendingGateName = (document.querySelector(nameSel)?.value || '').trim().slice(0, 20);
      void runAuthAction(() => cloudAuth.signInWithGoogle());
    });
    document.querySelector(formSel)?.addEventListener('submit', e => {
      e.preventDefault();
      if (nameSel) pendingGateName = (document.querySelector(nameSel)?.value || '').trim().slice(0, 20);
      const email = document.querySelector(emailSel)?.value;
      const password = document.querySelector(passSel)?.value;
      void runAuthAction(() => cloudAuth.signInWithEmail(email, password));
    });
    document.querySelector(signUpSel)?.addEventListener('click', () => {
      const enteredName = nameSel ? (document.querySelector(nameSel)?.value || '').trim().slice(0, 20) : '';
      pendingGateName = enteredName;
      const email = document.querySelector(emailSel)?.value;
      const password = document.querySelector(passSel)?.value;
      void runAuthAction(() => cloudAuth.signUpWithEmail(email, password, enteredName), 'Account created & synced!');
    });
    document.querySelector(resetSel)?.addEventListener('click', () => {
      const email = document.querySelector(emailSel)?.value;
      void runAuthAction(() => cloudAuth.resetPassword(email), 'Password reset email sent.');
    });
  }
  bindAuthForm('#gate-google', '#gate-email-form', '#gate-email', '#gate-password', '#gate-signup', '#gate-reset', '#gate-name');
  bindAuthForm('#auth-google', '#auth-email-form', '#auth-email', '#auth-password', '#auth-signup-btn', '#auth-reset-btn');

  authNameForm?.addEventListener('submit', e => {
    e.preventDefault();
    void runAuthAction(async () => {
      const clean = saveDriverNameSetting(authDriverNameInput?.value);
      if (!clean) throw new Error('Enter your Multiplayer driver name.');
      await cloudAuth.updateDisplayName(clean);
      renderAuthState(cloudAuth.state);
    }, 'Multiplayer name updated & saved!');
  });

  gateGuestBtn?.addEventListener('click', () => {
    void runAuthAction(async () => {
      const enteredName = (gateNameInput?.value || '').trim().slice(0, 20);
      if (enteredName) saveDriverNameSetting(enteredName);
      await cloudAuth.continueAsGuest();
      markChosenGate('guest');
      hideLoginGate();
      showToast('Guest mode · Saved on this device');
    });
  });
  authSignOutGuestBtn?.addEventListener('click', () => {
    void runAuthAction(async () => {
      await cloudAuth.continueAsGuest();
      markChosenGate('guest');
      authDialog?.close();
      showToast('Switched to Guest local storage');
    });
  });
  const resetGateAndLogout = async () => {
    try { localStorage.removeItem(LOGIN_GATE_KEY); } catch {}
    await cloudAuth.logOutToLogin();
    showLoginGate();
  };
  authLogoutBtn?.addEventListener('click', () => void runAuthAction(resetGateAndLogout));
  authSwitchAccountBtn?.addEventListener('click', () => void runAuthAction(resetGateAndLogout));
  authOpenGateBtn?.addEventListener('click', () => void runAuthAction(resetGateAndLogout));
  authSyncNowBtn?.addEventListener('click', () => {
    void runAuthAction(async () => {
      const ok = await cloudAuth.syncNow(options.exportProfile());
      if (ok) setAuthMessage('Progress backed up to Firebase Cloud.');
    });
  });
  authImportGuestBtn?.addEventListener('click', () => {
    void runAuthAction(() => cloudAuth.importGuestSave(), 'Guest progress imported to your cloud account.');
  });
  let lastPointsLabel = '';
  function updatePointsHud() {
    if (!drivePoints) return;
    const total = Number.isFinite(settings.balance) ? Math.max(0, Math.round(settings.balance)) : 0;
    const label = `${total.toLocaleString()} pts`;
    if (lastPointsLabel !== label) {
      lastPointsLabel = label;
      drivePoints.value = label;
    }
  }
  updatePointsHud();
  const durabilityBox = document.querySelector('#drive-durability');
  const durabilityFill = document.querySelector('#durability-fill');
  const durabilityPct = document.querySelector('#durability-pct');
  const hitFlash = document.querySelector('#hit-flash');
  const driveToast = document.querySelector('#drive-toast');
  const missionHud = document.querySelector('#mission-hud');
  const missionHudTitle = document.querySelector('#mission-hud-title');
  const missionHudTimer = document.querySelector('#mission-hud-timer');
  const missionHudGoals = document.querySelector('#mission-hud-goals');
  const missionResultActions = document.querySelector('#mission-result-actions');
  const missionNextBtn = document.querySelector('#mission-next');
  const missionMapBackBtn = document.querySelector('#mission-map-back');
  const missionRetryBtn = document.querySelector('#mission-retry');

  function showToast(text, duration = 1400) {
    if (!driveToast) return;
    driveToast.textContent = text;
    driveToast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { driveToast.hidden = true; }, duration);
  }
  function updateDurability() {
    if (!durabilityFill || !durabilityPct) return;
    const pct = Math.max(0, Math.round(health));
    durabilityFill.style.width = `${pct}%`;
    durabilityFill.style.background = pct > 60 ? '#59d98e' : pct > 30 ? '#ffc176' : '#ff6868';
    durabilityPct.textContent = `${pct}%`;
  }
  function startMission(mission) {
    audio.wake();
    if (rooms.active) rooms.leave();
    reset();
    started = false;
    activeMission = {
      spec: mission,
      remaining: mission.timeLimit,
      closeOvertakes: 0,
      speedHeld: 0,
      brakeUsed: false,
      scratched: false,
      takedowns: 0,
      interceptPct: 0,
      bustPct: 0,
      policeGap: Infinity,
      suspectGap: Infinity,
      rank: { place: 1, total: (mission.rivals || 0) + 1 },
      ramCooldownUntil: 0,
      status: 'active',
    };
    actors.setup(mission);
    if (missionResultActions) missionResultActions.hidden = true;
    setPlaying(true);
    updateMissionHud();
  }
  const missionMap = buildMissionMap(settings, startMission);
  playMissions?.addEventListener('click', () => {
    if (playing) setPlaying(false);
    missionMap.open();
  });
  openSettingsBtn?.addEventListener('click', () => options.openSettings());
  openMultiplayerBtn?.addEventListener('click', () => document.querySelector('#multiplayer')?.click());
  if (new URLSearchParams(location.search).get('room') && navigator.onLine !== false) {
    setTimeout(() => document.querySelector('#multiplayer')?.click(), 60);
  }
  missionMapBackBtn?.addEventListener('click', () => {
    if (missionResultActions) missionResultActions.hidden = true;
    missionMap.open(activeMission?.spec.id);
  });
  missionRetryBtn?.addEventListener('click', () => {
    if (activeMission) startMission(activeMission.spec);
  });
  missionNextBtn?.addEventListener('click', () => {
    const next = missions.find(m => m.id === (activeMission?.spec.id || 0) + 1);
    if (next) startMission(next);
    else missionMap.open();
  });

  function updateMissionHud() {
    if (!missionHud || !activeMission || activeMission.status !== 'active') {
      if (missionHud) missionHud.hidden = true;
      return;
    }
    missionHud.hidden = false;
    const { spec, remaining, closeOvertakes, speedHeld, brakeUsed, scratched, takedowns, interceptPct, bustPct, policeGap, suspectGap, rank } = activeMission;
    const o = spec.objectives;
    missionHudTitle.textContent = `M${spec.id} · ${spec.title} · ${spec.modeLabel}`;
    const mins = Math.floor(remaining / 60);
    const secs = (remaining % 60).toFixed(1).padStart(4, '0');
    missionHudTimer.textContent = `${String(mins).padStart(2, '0')}:${secs}`;
    missionHudTimer.classList.toggle('is-urgent', remaining <= 10);

    const chips = [];
    const chip = (text, cls = '') => {
      const el = document.createElement('span');
      el.className = `mission-goal-chip ${cls}`.trim();
      el.textContent = text;
      chips.push(el);
    };
    if (spec.mode === 'pack') {
      chip(`Pos ${rank.place}/${rank.total}`, rank.place === 1 ? 'is-done' : 'is-active');
    }
    if (o.catchSuspect) {
      const gapLabel = Number.isFinite(suspectGap) ? `${Math.round(suspectGap)}m` : '--';
      chip(`Suspect ${gapLabel}`, interceptPct > 0 ? 'is-active' : '');
      chip(`Takedown ${takedowns}/${o.takedowns}`, takedowns >= o.takedowns ? 'is-done' : '');
      if (interceptPct > 0) chip(`Lock ${Math.round(interceptPct)}%`, 'is-active');
    }
    if (o.evadePolice) {
      const pLabel = Number.isFinite(policeGap) ? `${Math.round(policeGap)}m` : '--';
      chip(`Police ${pLabel}`, policeGap < 15 ? 'is-danger' : '');
      if (bustPct > 0) chip(`Bust ${Math.round(bustPct)}%`, 'is-danger');
      if (o.surviveTimer) chip('Evade Timer', 'is-active');
    }
    if (o.distance) {
      const done = distance >= o.distance;
      chip(`Dist ${Math.min(o.distance, Math.floor(distance))}/${o.distance}m`, done ? 'is-done' : '');
    }
    if (o.closeOvertakes) {
      const done = closeOvertakes >= o.closeOvertakes;
      chip(`Near ${Math.min(o.closeOvertakes, closeOvertakes)}/${o.closeOvertakes}`, done ? 'is-done' : '');
    }
    if (o.speedTarget) {
      const done = speedHeld >= o.speedDuration;
      const holding = Math.abs(speed) * 3.6 >= o.speedTarget;
      chip(`${o.speedTarget}+ km/h ${Math.min(o.speedDuration, speedHeld).toFixed(1)}/${o.speedDuration}s`,
        done ? 'is-done' : holding ? 'is-active' : '');
    }
    if (o.noScratch) {
      chip(scratched ? 'Scratched!' : 'No Scratch ✓', scratched ? 'is-danger' : 'is-done');
    }
    if (o.noBrake) {
      chip(brakeUsed ? 'Brake Used!' : 'No Brakes ✓', brakeUsed ? 'is-danger' : 'is-done');
    }
    missionHudGoals.replaceChildren(...chips);
  }

  function stepMission(dt, now, usedBrake) {
    if (!activeMission || activeMission.status !== 'active' || rooms.active) return;
    const { spec } = activeMission;
    const o = spec.objectives;
    activeMission.remaining = Math.max(0, activeMission.remaining - dt);
    if (o.noBrake && usedBrake) {
      activeMission.brakeUsed = true;
      failMission('Brakes used in No-Brakes mission!');
      return;
    }
    if (spec.mode === 'pack') {
      activeMission.rank = actors.rank(distance);
      if (distance >= o.distance) {
        if (activeMission.rank.place === 1) completeMission();
        else failMission(`Finished #${activeMission.rank.place} — 1st place required!`);
      } else if (activeMission.remaining <= 0) {
        failMission('Time expired!');
      }
      updateMissionHud();
      return;
    }
    if (spec.mode === 'police_chase') {
      const st = actors.suspectStatus(distance, x, now);
      if (st) {
        activeMission.suspectGap = st.gap;
        if (st.rammed && now >= activeMission.ramCooldownUntil) {
          activeMission.ramCooldownUntil = now + 2200;
          activeMission.takedowns++;
          activeMission.interceptPct = 0;
          speed *= .82;
          audio.tick(110, .3, .2, 'sawtooth');
          showToast(`SUSPECT RAMMED · ${activeMission.takedowns}/${o.takedowns}!`, 1200);
          if (activeMission.takedowns < o.takedowns) actors.relaunchSuspect(distance);
        } else if (st.locking) {
          activeMission.interceptPct = Math.min(100, activeMission.interceptPct + dt * 44);
          if (activeMission.interceptPct >= 100) {
            activeMission.takedowns++;
            activeMission.interceptPct = 0;
            showToast(`SUSPECT INTERCEPTED · ${activeMission.takedowns}/${o.takedowns}!`, 1200);
            if (activeMission.takedowns < o.takedowns) actors.relaunchSuspect(distance);
          }
        } else {
          activeMission.interceptPct = Math.max(0, activeMission.interceptPct - dt * 16);
        }
      }
      if (activeMission.takedowns >= (o.takedowns || 1)) completeMission();
      else if (activeMission.remaining <= 0) failMission('Suspect escaped!');
      updateMissionHud();
      return;
    }
    if (spec.mode === 'flee') {
      const st = actors.policeStatus(distance, x);
      activeMission.policeGap = st.closest;
      const elapsed = spec.timeLimit - activeMission.remaining;
      const canPin = st.pinning && elapsed >= 5;
      activeMission.bustPct = canPin
        ? Math.min(100, activeMission.bustPct + dt * 18)
        : Math.max(0, activeMission.bustPct - dt * 24);
      if (activeMission.bustPct >= 100) {
        failMission('Busted by police!');
      } else if (o.surviveTimer) {
        if (activeMission.remaining <= 0) completeMission();
      } else if (distance >= o.distance) {
        completeMission();
      } else if (activeMission.remaining <= 0) {
        failMission('Time expired before escape!');
      }
      updateMissionHud();
      return;
    }
    if (o.speedTarget && Math.abs(speed) * 3.6 >= o.speedTarget) {
      activeMission.speedHeld += dt;
    }
    const done = (!o.distance || distance >= o.distance) &&
      (!o.closeOvertakes || activeMission.closeOvertakes >= o.closeOvertakes) &&
      (!o.speedTarget || activeMission.speedHeld >= o.speedDuration) &&
      (!o.noBrake || !activeMission.brakeUsed) &&
      (!o.noScratch || !activeMission.scratched);
    if (done) completeMission();
    else if (activeMission.remaining <= 0) failMission('Time expired!');
    updateMissionHud();
  }

  function completeMission() {
    if (!activeMission || activeMission.status !== 'active') return;
    activeMission.status = 'won';
    const { spec, remaining } = activeMission;
    award(spec.reward);
    settings.missionUnlocked = Math.max(settings.missionUnlocked || 1, Math.min(missions.length, spec.id + 1));
    const prev = settings.missionCompleted[spec.id];
    if (!prev || remaining > prev.bestRemaining) {
      settings.missionCompleted[spec.id] = { bestRemaining: +remaining.toFixed(1) };
    }
    let unlockedCar = '';
    if (spec.id === 5 && !settings.owned.includes(0)) {
      settings.owned.push(0);
      unlockedCar = 'BMW M4 Competition';
    }
    options.save();
    setPlaying(false);
    intro.querySelector('h1').textContent = `Mission ${spec.id} complete!`;
    intro.querySelector('.sub').textContent = unlockedCar
      ? `${spec.title} · +${spec.reward} pts · 🎁 Unlocked ${unlockedCar} FREE in Garage!`
      : `${spec.title} · +${spec.reward} pts earned · ${remaining.toFixed(1)}s left`;
    if (unlockedCar) showToast(`FREE CAR UNLOCKED: ${unlockedCar}!`, 2600);
    start.textContent = 'Free Play';
    if (missionResultActions) {
      missionResultActions.hidden = false;
      if (missionNextBtn) missionNextBtn.hidden = spec.id >= missions.length;
    }
    updateMissionHud();
  }

  function failMission(reason) {
    if (!activeMission || activeMission.status !== 'active') return;
    activeMission.status = 'failed';
    const { spec } = activeMission;
    speed = 0;
    setPlaying(false);
    intro.querySelector('h1').textContent = `Mission ${spec.id} failed`;
    intro.querySelector('.sub').textContent = `${reason} · ${Math.floor(distance)} m driven`;
    start.textContent = 'Free Play';
    if (missionResultActions) {
      missionResultActions.hidden = false;
      if (missionNextBtn) missionNextBtn.hidden = true;
    }
    updateMissionHud();
  }
  const touchShifter = bindTouchGear(touch,selectGear,()=>{
    if (!playing) return;
    settings.transmission = settings.transmission==='Manual' ? 'Automatic' : 'Manual';
    options.save();
  });
  const enableChaseOrbit = bindChaseOrbit(viewport,document.querySelector('#chase-tools'),settings,options.save);
  const rooms = connectRooms(scene,settings,{
    getDriverName: () => currentDriverName(),
    setDriverName: cleanName => {
      saveDriverNameSetting(cleanName);
      if (cloudAuth.state.user) void cloudAuth.updateDisplayName(cleanName);
    },
    pause:() => { audio.wake(); if (playing) setPlaying(false); },
    start:spawn => {
      activeMission = null;
      updateMissionHud();
      reset(spawn);
      setPlaying(true);
    },
    leave:restoreSolo,
    finish:heading => {
      setPlaying(false);
      intro.querySelector('h1').textContent = 'Race finished';
      intro.querySelector('.sub').textContent = heading;
      start.textContent = 'Resume unavailable';
    },
    correct: state => {
      distance = state.distance;
      x = state.x;
      speed = state.speed;
      chaseLateral = x;
    }
  });
  const lightTraffic = trafficLighting(scene,visit => {
    if (rooms.active) rooms.visitVisible(visit);
    else traffic.visitVisible(visit);
  });

  function reset(spawn = null) {
    flight = createFlight();
    crashed = false;
    soloDirty = false;
    speed = steering = yaw = yawRate = lateralSpeed = points = distancePoints = gameTime = 0;
    distance = spawn?.distance ?? 0;
    x = spawn?.x ?? 1.84;
    health = 100;
    impactGraceUntil = 0;
    updateDurability();
    roadWet = roadWetHold = roadWetPeak = 0;
    steerScale = 1;
    routeProgress = newRouteProgress();
    accelerator = pullBrakeUntil = 0;
    gear = 1;
    rpm = 850;
    lastShift = -Infinity;
    chaseHeading = roadYaw(distance);
    chaseLateral = x;
    chaseAltitude = 0;
    chaseZoom = 0;
    Object.assign(chaseWobbleState, { sway: 0, lift: 0, roll: 0, pitch: 0 });
    cabinPitch = cabinRoll = cabinSway = 0;
    suspension.reset();
    traffic.reset(distance);
    actors.clear();
  }

  function saveSolo() {
    if (rooms.active || activeMission || !started || !soloDirty) return;
    settings.soloRun = crashed ? null : {
      distance,offset:x,points,distancePoints,gameTime,view:mode,headlights,flightCharge:flight.charge,route:{...routeProgress},
    };
    options.save();
    soloDirty=false;
  }

  function restoreSolo() {
    activeMission = null;
    reset();
    const saved = readSoloRun(settings.soloRun,roadLimit-1.18);
    started=Boolean(saved);
    if (saved) {
      ({distance,offset:x,points,distancePoints,gameTime,headlights,route:routeProgress} = saved);
      flight = createFlight(saved.flightCharge);
      chaseHeading = roadYaw(distance);
      chaseLateral = x;
      chaseAltitude = flight.height;
      chaseZoom = 0;
      setView(saved.view);
      traffic.reset(distance);
    }
    setPlaying(false);
    if (missionResultActions) missionResultActions.hidden = true;
    if (saved) {
      intro.querySelector('.sub').textContent = 'Your saved free-play drive is ready.';
      start.textContent = 'Resume Free Play';
    } else {
      intro.querySelector('h1').innerHTML=originalIntro;
      intro.querySelector('.sub').textContent=originalDescription;
      start.textContent='Free Play';
    }
  }

  function award(amount) {
    points += amount;
    settings.balance += amount;
    updatePointsHud();
    soloDirty=true;
    saveSolo();
  }

  function awardDistance() {
    const earned = Math.floor(distance/15);
    if (earned <= distancePoints) return;
    const reward = earned-distancePoints;
    distancePoints = earned;
    award(reward);
  }

  function crash() {
    crashed = true;
    soloDirty = true;
    speed = 0;
    awardDistance();
    if (activeMission?.status === 'active') {
      failMission('Vehicle wrecked!');
      return;
    }
    setPlaying(false);
    intro.querySelector('h1').textContent = 'Run ended';
    intro.querySelector('.sub').textContent = Math.floor(distance) + ' m driven · ' + points + ' points earned';
    start.textContent = 'Drive again';
  }

  let screenWakeLock = null;
  function syncWakeLock(active) {
    if (!navigator.wakeLock) return;
    if (active) {
      if (!screenWakeLock) {
        void navigator.wakeLock.request('screen').then(lock => {
          if (!playing) {
            void lock.release().catch(() => {});
            return;
          }
          screenWakeLock = lock;
          lock.addEventListener('release', () => { if (screenWakeLock === lock) screenWakeLock = null; }, { once: true });
        }).catch(() => {});
      }
    } else if (screenWakeLock) {
      void screenWakeLock.release().catch(() => {});
      screenWakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && playing) syncWakeLock(true);
  });

  function setPlaying(value) {
    playing = value;
    driveActive = value;
    syncWakeLock(value);
    held.clear();
    for (const [pointer,button] of drivingPointers) {
      button.removeAttribute('data-held');
      if (button.hasPointerCapture(pointer)) button.releasePointerCapture(pointer);
    }
    drivingPointers.clear();
    touchWheel.reset();
    touchShifter.reset();
    touch.hidden = !value;
    if (hudCamera) hudCamera.hidden = !value;
    if (durabilityBox) durabilityBox.hidden = !value || rooms.active || Boolean(activeMission);
    if (!value) pullBrakeUntil = 0;
    intro.hidden = value;
    if (value) {
      started = true;
      soloDirty = !rooms.active && !activeMission;
      if (missionResultActions) missionResultActions.hidden = true;
      start.blur();
    } else if (started && (!activeMission || activeMission.status === 'active')) {
      intro.querySelector('h1').textContent = 'Paused';
      intro.querySelector('.sub').textContent = activeMission
        ? `Mission ${activeMission.spec.id} paused.`
        : 'Your drive is ready when you are.';
      start.textContent = activeMission ? 'Resume Mission' : 'Resume Free Play';
      if (missionResultActions) missionResultActions.hidden = true;
      start.focus();
    }
    updateMissionHud();
    syncAccessoryButtons();
    saveSolo();
  }

  function syncAccessoryButtons() {
    const beamLabel = headlights === 2 ? 'High' : headlights ? 'Low' : 'Off';
    if (touchHeadlights) {
      touchHeadlights.textContent = `Lights · ${beamLabel}`;
      touchHeadlights.setAttribute('aria-pressed', String(headlights > 0));
    }
    if (touchWipers) {
      touchWipers.textContent = `Wipers · ${settings.wipers}`;
      touchWipers.setAttribute('aria-pressed', String(settings.wipers !== 'Off'));
    }
    if (touchCabinLight) {
      touchCabinLight.textContent = `Cabin · ${settings.cabinLight}`;
      touchCabinLight.setAttribute('aria-pressed', String(settings.cabinLight === 'On'));
    }
  }
  function toggleHeadlights() {
    headlights = (headlights + 1) % 3;
    syncAccessoryButtons();
  }
  function toggleCabinLight() {
    settings.cabinLight = settings.cabinLight === 'On' ? 'Off' : 'On';
    options.save();
    syncAccessoryButtons();
  }
  function toggleWipers() {
    settings.wipers = settings.wipers === 'Off' ? 'Auto' : 'Off';
    options.save();
    syncAccessoryButtons();
  }
  touchHeadlights?.addEventListener('click', event => { toggleHeadlights(); event.currentTarget.blur(); });
  touchWipers?.addEventListener('click', event => { toggleWipers(); event.currentTarget.blur(); });
  touchCabinLight?.addEventListener('click', event => { toggleCabinLight(); event.currentTarget.blur(); });
  syncAccessoryButtons();

  function setView(index) {
    mode = index;
    view.firstChild.textContent = modes[mode] + ' view ';
    if (hudCameraLabel) hudCameraLabel.textContent = modes[mode];
    if (hudCamera) hudCamera.setAttribute('aria-label', `Switch camera view (${modes[mode]})`);
    enableChaseOrbit(mode===2);
    if (mode === 0) lastGauge = -Infinity;
    if (mode === 2) {
      chaseHeading = roadYaw(distance);
      chaseLateral = x;
      chaseAltitude = flight.height;
    }
  }
  const switchView = () => setView((mode+1)%modes.length);
  function gearCount() {
    const vehicle = vehicles[rooms.active ? rooms.vehicle : settings.selected];
    return vehicle.transmission.ratios.length;
  }
  function selectGear(next) {
    const vehicle = vehicles[rooms.active ? rooms.vehicle : settings.selected];
    if (!playing || vehicle.electric || settings.transmission!=='Manual' || !Number.isInteger(next) || next< -1 || next>gearCount()) return false;
    if (next===gear) return true;
    if ((next<0 && speed>1.4) || (next>0 && speed< -1.4)) return false;
    lastShift = performance.now();
    gear = next;
    return true;
  }
  const shift = step => selectGear(T.MathUtils.clamp(gear+step,-1,gearCount()));
  touchSmoke.addEventListener('click',()=>{
    if (!playing) return;
    settings.cigarette = settings.cigarette==='On' ? 'Off' : 'On';
    options.save();
  });
  function updateController(vehicle) {
    const speedLabel = Math.round(Math.abs(speed)*3.6)+' km/h';
    if (roadSpeed.value!==speedLabel) roadSpeed.value=speedLabel;
    updatePointsHud();
    touchTransmission.hidden = Boolean(vehicle.electric);
    flightControls.hidden = !playing || !vehicle.flight || rooms.active;
    if (!flightControls.hidden) {
      const label = flight.active ? 'Land' : 'Take off';
      if (flightButton.firstChild.nodeValue.trim()!==label) flightButton.firstChild.nodeValue=label+' ';
      flightButton.disabled = !flight.active && (flight.height>0 || flight.charge<1);
      const percent = Math.floor(flight.charge*100);
      if (flightCharge.value!==percent) flightCharge.value=percent;
      if (flightPercent.textContent!==percent+'%') flightPercent.textContent=percent+'%';
      const status = flight.height>0
        ? (flight.active ? '' : 'Landing · ')+Math.ceil(flight.height)+' m above road'
        : flight.active ? 'Taking off' : flight.charge<1 ? 'Recharging' : 'On road';
      if (flightStatus.value!==status) flightStatus.value=status;
      for (const button of verticalButtons) button.disabled=!flight.active;
    }
    if (touch.hidden) return;
    const arrows = settings.controllerStyle==='Arrows';
    if (touchWheelElement.hidden!==arrows) {
      touchWheel.reset();
      touchWheelElement.hidden=arrows;
      touchArrows.hidden=!arrows;
    }
    if (!arrows) touchWheel.render(steering);
    if (!vehicle.electric) touchShifter.render(gear,settings.transmission==='Automatic',vehicle.transmission.ratios.length);
    const smoking = String(settings.cigarette==='On');
    if (touchSmoke.getAttribute('aria-pressed')!==smoking) touchSmoke.setAttribute('aria-pressed',smoking);
  }
  function changeFlightMode() {
    if (!playing || rooms.active || !vehicles[settings.selected].flight) return;
    toggleFlight(flight);
    if (flight.active) setView(2);
  }
  flightButton.addEventListener('click',changeFlightMode);
  function rollWithArrow(code) {
    if (code==='ArrowLeft') startFlightRoll(flight,1);
    if (code==='ArrowRight') startFlightRoll(flight,-1);
  }
  for (const button of document.querySelectorAll('[data-drive]')) {
    button.addEventListener('pointerdown', event => {
      if (!playing || (event.pointerType==='mouse' && event.button!==0)) return;
      event.preventDefault();
      try { button.setPointerCapture(event.pointerId); } catch {}
      drivingPointers.set(event.pointerId,button);
      button.setAttribute('data-held','');
      rollWithArrow(button.dataset.drive);
      if (button.dataset.drive==='Space') pullBrakeUntil=performance.now()+390;
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) {
      button.addEventListener(event, pointer => {
        if (drivingPointers.get(pointer.pointerId)!==button) return;
        drivingPointers.delete(pointer.pointerId);
        if (![...drivingPointers.values()].includes(button)) button.removeAttribute('data-held');
      });
    }
  }
  window.addEventListener('deviceorientation', event => {
    if (event.gamma === null || event.beta === null) return;
    const orientation = screen.orientation?.angle ?? window.orientation ?? 0;
    tilt = T.MathUtils.clamp((Math.abs(orientation) === 90 || orientation === 270
      ? event.beta * (orientation === 90 ? 1 : -1) : event.gamma)/27,-1,1);
    tiltReady = true;
  });
  start.addEventListener('click', () => {
    audio.wake();
    if (rooms.active && !rooms.canDrive) {
      document.querySelector('#multiplayer')?.click();
      return;
    }
    if (activeMission && activeMission.status !== 'active') {
      activeMission = null;
      reset();
    } else if (crashed) {
      activeMission = null;
      reset();
    }
    setPlaying(true);
  });
  const homeMenuBtn = document.querySelector('#home-menu');
  homeMenuBtn?.addEventListener('click', () => {
    options.panel?.close();
    document.querySelector('#garage-panel')?.close();
    document.querySelector('#mission-dialog')?.close();
    if (rooms.active) rooms.leave();
    saveSolo();
    restoreSolo();
  });
  view.addEventListener('click', () => { switchView(); view.blur(); });
  hudCamera?.addEventListener('click', () => { switchView(); hudCamera.blur(); });
  menu.addEventListener('click',event=>{ if (event.target.closest('button')) menu.open=false; });
  document.addEventListener('pointerdown',event=>{ if (menu.open && !menu.contains(event.target)) menu.open=false; });
  window.addEventListener('keydown', event => {
    if (event.code==='Escape' && menu.open && !event.repeat) {
      menu.open=false;
      menu.querySelector('summary').focus();
      event.preventDefault();
      return;
    }
    if (event.code === 'KeyC' && !event.repeat) switchView();
    if (event.code === 'KeyF' && !event.repeat) changeFlightMode();
    if (!event.repeat && event.code.startsWith('Shift')) shift(1);
    if (!event.repeat && event.code.startsWith('Control')) shift(-1);
    if (!event.repeat && event.code === 'KeyH') toggleHeadlights();
    if (!event.repeat && !options.modalOpen && event.code === 'KeyL') toggleCabinLight();
    if (!event.repeat && !options.modalOpen && event.code === 'KeyR') toggleWipers();
    if (!event.repeat && event.code === 'KeyQ') signal = signal === -1 ? 0 : -1;
    if (!event.repeat && event.code === 'KeyE') signal = signal === 1 ? 0 : 1;
    if (event.code === 'Escape' && started && !crashed && (!activeMission || activeMission.status === 'active') && !event.repeat && !options.modalOpen && (!rooms.active || rooms.canDrive)) setPlaying(!playing);
    const verticalKey = event.code==='KeyT' || event.code==='KeyG';
    if (!playing || !inputs.has(event.code) || (verticalKey && !flight.active)) return;
    event.preventDefault();
    if (!event.repeat) rollWithArrow(event.code);
    if (event.code==='Space' && !event.repeat) pullBrakeUntil=performance.now()+390;
    held.add(event.code);
  });
  window.addEventListener('keyup', event => held.delete(event.code));
  window.addEventListener('blur', () => { if (playing) setPlaying(false); });
  const flushProgress = () => {
    if (soloDirty) saveSolo();
  };
  window.addEventListener('pagehide', flushProgress);
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) {
      if (playing) setPlaying(false);
      flushProgress();
    }
  });
  const resize = () => {
    camera.aspect = viewport.clientWidth / Math.max(1,viewport.clientHeight);
    camera.updateProjectionMatrix();
    renderer.setSize(viewport.clientWidth, viewport.clientHeight);
    effects.resize(viewport.clientWidth,viewport.clientHeight);
  };
  window.addEventListener('resize', resize);
  resize();
  if (settings.soloRun) restoreSolo();
  const initialVehicle = vehicles[settings.selected];
  drawGauges(car.gauges,0,true,rpm,initialVehicle.electric ? 'EV' : gear,0,initialVehicle.speed);

  const eye = new T.Vector3();
  const aim = new T.Vector3();
  const mirrorOffset = new T.Vector3();
  const rearView = new T.PerspectiveCamera(47,2,.16,130);
  const TIER_MAX_DPR = isMobileDevice
    ? { Low: 1.0, Medium: 1.15, High: 1.35, Ultra: 1.5 }
    : { Low: 1.0, Medium: 1.25, High: 1.5, Ultra: 2.0 };
  const SHADOW_SIZES = isMobileDevice
    ? { Low: 0, Medium: 0, High: 512, Ultra: 768 }
    : { Low: 0, Medium: 512, High: 768, Ultra: 1024 };
  const MIRROR_INTERVALS = isMobileDevice
    ? { Low: 8, Medium: 5, High: 4, Ultra: 3 }
    : { Low: 8, Medium: 5, High: 3, Ultra: 2 };
  const STEP_DOWN_TIER = { Ultra: 'High', High: 'Medium', Medium: 'Low' };
  const WEATHER_WET = { Clear: 0, 'Light rain': .42, 'Heavy rain': .78, Thunderstorm: 1, Snow: 0 };
  const BEAM_INTENSITY = [0, 980, 2100];
  let currentDpr = 1, maxTierDpr = isMobileDevice ? 1.15 : 1.5, activeShadowSize = 0;
  let lastRenderAt = 0, emaFrameMs = 16.67, emaWorkMs = 10, autoQualityStepDown = false;
  let thermalHighSince = 0, thermalCooldownUntil = 0;

  // Pre-allocated animation loop structs and callbacks to keep stepScene zero-GC.
  const missionClimate = { weather: 'Clear', daylight: 0, morningGlow: 0, eveningGlow: 0 };
  const skyPhaseState = { morningGlow: 0, eveningGlow: 0 };
  let smoothBob = 0, smoothFov = 63;
  const driveIn = { speed: 0, gear: 1, rpm: 850 };
  const driveParams = { dt: 0, throttle: 0, braking: 0, handbrake: 0, wet: 0, limit: 0, automatic: true, clutch: 1, traction: 1 };
  const steerIn = { yaw: 0, yawRate: 0, lateralSpeed: 0, steerAngle: 1 };
  const steerParams = { dt: 0, speed: 0, grip: 1, wet: 0, sensitivity: 115, traction: 1, handbrake: 0 };
  const onTrafficNear = () => {
    if (flight.height < .1) {
      award(5);
      if (activeMission?.status === 'active') activeMission.closeOvertakes++;
      showToast('+5 NEAR PASS!', 950);
    }
  };
  let currentCrashNow = 0, currentHitWidth = 1.8;
  const onTrafficCrash = (contact, hitCar) => {
    if (activeMission?.status === 'active') {
      traffic.blinkAndHide(hitCar);
      if (activeMission.spec.objectives.noScratch) {
        activeMission.scratched = true;
        failMission('Car scratched in No-Scratch mission!');
        return;
      }
      impactGraceUntil = currentCrashNow + 700;
      const away = x >= (hitCar?.offset ?? x) ? 1 : -1;
      x = T.MathUtils.clamp(x + away * .55, -roadLimit + 1.18, roadLimit - 1.18);
      speed *= .64;
      yaw *= .4;
      yawRate = lateralSpeed = 0;
      audio.tick(95, .28, .22, 'sawtooth');
      showToast('NPC CONTACT · SLOWED!', 1000);
      if (hitFlash) {
        hitFlash.classList.add('is-active');
        clearTimeout(hitFlashTimer);
        hitFlashTimer = setTimeout(() => hitFlash.classList.remove('is-active'), 220);
      }
      return;
    }
    const relSpeed = Math.max(0, speed - (hitCar?.speed ?? 0));
    const dx = Math.abs(x - (hitCar?.offset ?? x));
    const halfW = ((hitCar?.footprint?.width ?? 2) + currentHitWidth) * .5;
    const crossingOrLight = Math.abs(yaw) > .014 || dx > halfW * .40 || relSpeed < 26;
    const damage = crossingOrLight ? 0 : 25;
    if (damage === 0 || health > damage) {
      traffic.blinkAndHide(hitCar);
      if (damage > 0) health = Math.max(0, health - damage);
      impactGraceUntil = currentCrashNow + 850;
      const away = x >= (hitCar?.offset ?? x) ? 1 : -1;
      x = T.MathUtils.clamp(x + away * .68, -roadLimit + 1.18, roadLimit - 1.18);
      speed *= damage === 0 ? .82 : .72;
      yaw *= .35;
      yawRate = lateralSpeed = 0;
      updateDurability();
      audio.tick(95, .24, .18, 'sawtooth');
      showToast(damage === 0 ? 'CLOSE BRUSH · SLOWED!' : `IMPACT · ${Math.round(health)}% CAR`, 1050);
      if (hitFlash) {
        hitFlash.classList.add('is-active');
        clearTimeout(hitFlashTimer);
        hitFlashTimer = setTimeout(() => hitFlash.classList.remove('is-active'), 220);
      }
      return;
    }
    traffic.blinkAndHide(hitCar);
    health = 0;
    updateDurability();
    distance = T.MathUtils.lerp(previous.distance, distance, contact);
    x = T.MathUtils.lerp(previous.x, x, contact);
    crash();
  };


  let frame = 0, mirrorIndex = 0, quality = '', neighborhoodLight = .88;
  const debugHud = createDebugOverlay({
    renderer,
    scene,
    camera,
    getQuality:() => quality || settings.quality,
    setQuality:tier => { settings.quality = tier; },
    setWeather:weather => { settings.weather = weather; },
    setDistance:value => { distance = Math.max(0, Number(value) || 0); },
  });
  const previous = {distance:0,x:0,speed:0};
  const stepScene = now => {
    if (lastRenderAt && now - lastRenderAt < 6.5) return;
    const workStart = performance.now();
    const frameMs = lastRenderAt ? Math.max(1, now - lastRenderAt) : 16.67;
    lastRenderAt = now;
    const frameSeconds = Math.max(0, frameMs / 1000);
    const clockDelta = Math.min(frameSeconds, .25);
    const dt = Math.min(frameSeconds, .05);
    lastTime = now;
    const selected = rooms.active ? rooms.vehicle : settings.selected;
    const vehicle = vehicles[selected];
    requestModel(selected);
    const size = playerSizes[selected];
    if (quality !== settings.quality) {
      const firstSetup = !quality;
      quality = settings.quality;
      const tierCap = TIER_MAX_DPR[quality] || (isMobileDevice ? 1.5 : 2.35);
      maxTierDpr = dprOverride !== null ? dprOverride : Math.max(1.0, Math.min(devicePixelRatio || 1, tierCap));
      const nextDpr = autoQualityStepDown ? Math.min(currentDpr, maxTierDpr) : maxTierDpr;
      autoQualityStepDown = false;
      updateRoad.setQuality?.(quality);
      const nextShadowSize = SHADOW_SIZES[quality] ?? 0;
      if (nextShadowSize !== activeShadowSize) {
        if (key.shadow.map) {
          key.shadow.map.dispose();
          key.shadow.map = null;
        }
        activeShadowSize = nextShadowSize;
        if (activeShadowSize > 0) {
          key.shadow.mapSize.set(activeShadowSize, activeShadowSize);
        }
      }
      if (isMobileDevice || quality !== 'Ultra') effects.dispose?.();
      if (firstSetup || Math.abs(nextDpr - currentDpr) >= .01) {
        currentDpr = nextDpr;
        renderer.setPixelRatio(currentDpr);
        resize();
      }
      emaFrameMs = 16.67;
      emaWorkMs = 10;
      thermalHighSince = 0;
    }
    const progress = rooms.active ? rooms.route : routeProgress;
    const district = districtAt(distance,progress);
    const missionActive = activeMission?.status === 'active' && !rooms.active;
    const customWeather = settings.weather !== 'Clear Day' && settings.weather !== 'Dynamic';
    let climate;
    if (missionActive && !customWeather) {
      missionClimate.weather = activeMission.spec.weather;
      missionClimate.daylight = activeMission.spec.daylight;
      climate = missionClimate;
    } else {
      climate = weatherAt(rooms.active ? rooms.elapsed : gameTime,rooms.active ? 'Dynamic' : settings.weather);
    }
    const snowy = district.kind==='ice' || climate.weather==='Snow';
    const weather = snowy ? 'Snow' : district.kind==='desert' ? 'Clear' : climate.weather;
    const { daylight, morningGlow = 0, eveningGlow = 0 } = climate;
    skyPhaseState.morningGlow = snowy ? 0 : morningGlow;
    skyPhaseState.eveningGlow = snowy ? 0 : eveningGlow;
    const wet = WEATHER_WET[weather] ?? 0;
    if (snowy || district.kind === 'desert') {
      roadWetHold = 0;
      roadWetPeak = 0;
      roadWet = T.MathUtils.damp(roadWet,0,1.5,dt);
    } else if (wet > 0) {
      roadWetHold = 60;
      roadWetPeak = Math.max(roadWetPeak,wet);
      roadWet = T.MathUtils.damp(roadWet,roadWetPeak,1.6,dt);
    } else if (roadWetHold > 0) {
      roadWetHold = Math.max(0,roadWetHold-(playing ? dt : 0));
      roadWet = T.MathUtils.damp(roadWet,Math.max(.48,roadWetPeak*.85),2.2,dt);
    } else {
      roadWetPeak = 0;
      roadWet = T.MathUtils.damp(roadWet,0,.45,dt);
    }
    const traction = snowy ? .78 : 1;
    const handbrake = Number(playing && has('Space'));
    const previousHeight = flight.height;
    for (const button of handbrakeButtons) {
      const pressed = String(Boolean(handbrake));
      if (button.getAttribute('aria-pressed')!==pressed) button.setAttribute('aria-pressed',pressed);
    }
    let engineLoad = 0, suspensionLoad = 0, suspensionSteer = 0, accelerating = false, usedBrake = false;
    previous.distance = distance;
    previous.x = x;
    previous.speed = speed;
    if (playing && (!rooms.active || rooms.canDrive)) {
      gameTime += clockDelta;
      const steeringInput = Number(has('KeyD','ArrowRight')) - Number(has('KeyA','ArrowLeft'));
      const wheelInput = settings.controllerStyle==='Wheel' ? touchWheel.input : null;
      const target = steeringInput || (wheelInput ?? (settings.steering==='Tilt' && tiltReady ? tilt : 0));
      steering = T.MathUtils.damp(steering,target,(target === 0 ? 18 : 16)*traction,dt);
      const automatic = vehicle.electric || settings.transmission === 'Automatic';
      const maximumSpeed = !automatic && vehicle.manualSpeed ? vehicle.manualSpeed : vehicle.speed;
      const limit = maximumSpeed/3.6;
      const clutch = automatic ? 1 : T.MathUtils.smoothstep(now-lastShift,65,335);
      const wantsThrottle = has('KeyW','ArrowUp');
      const braking = Number(has('KeyS','ArrowDown'));
      usedBrake = Boolean(braking || handbrake);
      const throttleOn = wantsThrottle && !braking && !handbrake;
      accelerating = throttleOn;
      accelerator=T.MathUtils.damp(accelerator,Number(throttleOn),throttleOn ? 3.25 : 11,dt);
      const throttle = throttleOn ? accelerator : 0;
      if (vehicle.flight && !rooms.active) {
        advanceFlight(flight,dt,Number(has('KeyT'))-Number(has('KeyG')));
      }
      engineLoad = throttle*clutch;
      driveIn.speed = speed; driveIn.gear = gear; driveIn.rpm = rpm;
      driveParams.dt = dt; driveParams.throttle = throttle; driveParams.braking = braking;
      driveParams.handbrake = handbrake; driveParams.wet = wet; driveParams.limit = limit;
      driveParams.automatic = automatic; driveParams.clutch = clutch; driveParams.traction = traction;
      advanceDrive(driveIn, vehicle, driveParams, driveIn);
      speed = driveIn.speed; gear = driveIn.gear; rpm = driveIn.rpm;
      suspensionLoad = dt > 0 ? (speed - previous.speed) / dt : 0;
      suspensionSteer = steering;
      steerIn.yaw = yaw; steerIn.yawRate = yawRate; steerIn.lateralSpeed = lateralSpeed;
      steerParams.dt = dt; steerParams.speed = speed; steerParams.grip = vehicle.grip;
      steerParams.wet = wet; steerParams.sensitivity = settings.steeringSensitivity;
      steerParams.traction = traction; steerParams.handbrake = handbrake;
      advanceSteering(steerIn, target, steerParams, steerIn);
      yaw = steerIn.yaw; yawRate = steerIn.yawRate; lateralSpeed = steerIn.lateralSpeed; steerScale = steerIn.steerAngle;
      distance += speed*Math.cos(yaw)*dt;
      const limitX = roadLimit-1.18;
      const nextX = x+lateralSpeed*dt;
      if (Math.abs(nextX) >= limitX) {
        x = T.MathUtils.clamp(nextX,-limitX,limitX);
        if (Math.sign(lateralSpeed) === Math.sign(nextX)) lateralSpeed = 0;
        if (Math.sign(-yaw) === Math.sign(nextX)) { yaw *= Math.exp(-dt*14); yawRate = 0; }
      } else {
        x = nextX;
      }
      car.wheel.rotation.z = -steering * 1.68;
      if (mode === 0 && now-lastGauge > 55) {
        drawGauges(car.gauges,Math.abs(speed),headlights,rpm,vehicle.electric ? 'EV' : gear < 0 ? 'R' : gear === 0 ? 'N' : gear,
          Math.floor(now/410)%2 ? signal : 0,maximumSpeed);
        lastGauge = now;
      }
      rooms.send(now,{distance,x,speed,steering,turn:yaw,headlights:headlights>0,signal,backfire:playerBackfire > .15});
    }
    updateController(vehicle);
    const model = exteriorModels[selected];
    const trafficContactPossible = Math.min(previousHeight,flight.height)<trafficClearance && now >= impactGraceUntil;
    currentCrashNow = now;
    currentHitWidth = model.footprint.width;
    const trafficCap = rooms.active ? 0 : (isMobileDevice ? Math.min(settings.traffic, 22) : settings.traffic);
    traffic.update(playing ? dt : 0, distance, x, trafficCap, playing && trafficContactPossible, speed, model.footprint, yaw, previous, onTrafficNear, onTrafficCrash, quality, daylight);
    if (playing && !rooms.active && !activeMission && health < 100) {
      health = Math.min(100, health + dt * 5);
      updateDurability();
    }
    if (missionActive) {
      actors.update(playing ? dt : 0, now, distance, x, speed, traffic.getActive());
      if (playing && activeMission?.status === 'active') stepMission(dt, now, usedBrake);
    }
    if (playing && !rooms.active) {
      soloDirty=true;
      awardDistance();
      advanceRoute(routeProgress,distance,speed,clockDelta);
      if (now-lastRunSave>=2500) {
        lastRunSave=now;
        saveSolo();
      }
    }
    const districtLight = updateRoad(distance,roadWet,progress,now,daylight,neighborhoodLight);
    animateBirds(district.kind,distance,daylight,now);
    neighborhoodLight = T.MathUtils.damp(neighborhoodLight,districtLight,2.8,dt);
    rooms.render(distance,dt);
    const beamGlare = lightTraffic(distance,x,roadWet,mode===0,daylight);
    const heading = roadYaw(distance);
    const airborne = Math.min(flight.height/3,1);
    rig.position.set(x*Math.cos(heading),flight.height,-x*Math.sin(heading));
    rig.rotation.set(flight.velocity*.017*airborne,yaw+heading,-steering*.22*airborne,'YXZ');
    suspension.update(model.sprung,dt,suspensionLoad,suspensionSteer,speed,size,vehicle.type==='SUV',model.sprung!==model.body);
    model.animateWheels((distance-previous.distance)*(1-airborne),suspensionSteer*steerScale);
    const roll = flightRollAngle(flight);
    car.exterior.rotation.z = roll;
    car.exterior.position.set(.65*Math.sin(roll),.65*(1-Math.cos(roll)),0);
    liftJets.scale.y = 1 + .14*Math.sin(now*.034);
    playerLightbar.visible = Boolean(missionActive && activeMission.spec.mode === 'police_chase');
    if (playerLightbar.visible) {
      playerLightbar.position.set(0, size.height - .05, -.05);
      animateLightbar(playerLightbar, now);
    }
    playerGlowGroup.visible = mode !== 0;
    for (const object of car.exterior.children) {
      object.visible=object===model.body || (object===liftJets && (flight.active || flight.height>.15)) || (object===playerLightbar && playerLightbar.visible) || (object===playerGlowGroup && playerGlowGroup.visible);
    }
    const tall = vehicle.type === 'SUV' ? .34 : vehicle.type === 'Sports car' ? -.10 : 0;
    const speedFactor = playing ? T.MathUtils.smoothstep(Math.abs(speed), 3, 55) : 0;
    const roadRollWobble = playing ? (Math.sin(now * .0058) * .016 + Math.sin(now * .0127) * .008) * speedFactor : 0;
    const roadPitchWobble = playing ? (Math.sin(now * .0072 + 1.1) * .0062 + Math.cos(now * .0145) * .0030) * speedFactor : 0;
    const roadHeadSway = playing ? (Math.sin(now * .0051 + .7) * .020 + Math.sin(now * .0108) * .009) * speedFactor : 0;
    cabinPitch = T.MathUtils.damp(cabinPitch, suspension.pitch * .92 + roadPitchWobble, 9.5, dt);
    cabinRoll = T.MathUtils.damp(cabinRoll, suspension.roll * 1.15 + roadRollWobble, 10.5, dt);
    cabinSway = T.MathUtils.damp(cabinSway, -suspension.roll * .48 - yawRate * .028 + roadHeadSway, 9.5, dt);
    car.cabin.position.y = tall - Math.abs(cabinPitch) * .045;
    car.cabin.rotation.set(cabinPitch * .72, 0, cabinRoll * .92);
    car.cabinLight.intensity = settings.cabinLight === 'On' ? 2.4 : 0;
    const side = settings.driveSide === 'Left-hand drive' ? -1 : 1;
    if (mode === 0) car.pose(side,now,dt,gear,settings.transmission === 'Manual',vehicle,
      Boolean(handbrake) || now<pullBrakeUntil,settings.cigarette==='On' && playing,steering,speed);
    rig.updateMatrixWorld(true);
    car.cabin.visible = mode === 0;
    car.exterior.visible = mode !== 0;
    const rawBob = playing ? Math.sin(now*.011)*Math.min(Math.abs(speed)/(mode===0 ? 9500 : 4200),mode===0 ? .0020 : .006) : 0;
    smoothBob = T.MathUtils.damp(smoothBob, rawBob, 14, dt);
    const bob = smoothBob;
    const targetZoom = !playing ? 0 : accelerating ? .42 : -.28;
    chaseZoom = T.MathUtils.damp(chaseZoom,targetZoom,accelerating ? 4.5 : 5.2,dt);
    chaseHeading = T.MathUtils.damp(chaseHeading,heading+yaw*.52,7.5,dt);
    chaseLateral = T.MathUtils.damp(chaseLateral,x,16,dt);
    chaseAltitude = T.MathUtils.damp(chaseAltitude,flight.height,12,dt);
    if (mode === 0) {
      eye.set(side*.385 + cabinSway, 1.397 + bob + tall - cabinPitch * .16, .47 + cabinPitch * .20);
      aim.set(side*.24 + cabinSway * .65, .43 + bob + tall * .55 + cabinPitch * 9.5, -9.6);
      camera.position.copy(rig.localToWorld(eye));
      camera.lookAt(rig.localToWorld(aim));
      camera.rotateZ(cabinRoll * .78 - steering * Math.min(Math.abs(speed) / 650, .036));
    } else if (mode === 1) {
      eye.set(0, Math.max(.92, size.height * .86) + bob, -size.length * .40);
      aim.set(0, Math.max(.75, size.height * .68), -14);
      camera.position.copy(rig.localToWorld(eye));
      camera.lookAt(rig.localToWorld(aim));
    } else {
      stepChaseWobble(chaseWobbleState, now, speed, steering, suspensionLoad, playing, dt, chaseWobble);
      chasePose(eye, aim, settings, size.height, bob * .35 + chaseWobble.lift, chaseZoom);
      eye.x += chaseWobble.sway;
      aim.y += chaseWobble.pitch * 4.5;
      aim.x += chaseWobble.sway * .25;
      const cos = Math.cos(chaseHeading), sin = Math.sin(chaseHeading);
      const eyeX = eye.x, eyeZ = eye.z;
      camera.position.set(
        chaseLateral*cos + eyeX*cos + eyeZ*sin,
        chaseAltitude + eye.y,
        -chaseLateral*sin + eyeZ*cos - eyeX*sin,
      );
      const station = distance-camera.position.z;
      const center = roadX(station)-roadX(distance);
      const edge = (roadLimit+2.6)*Math.cos(roadYaw(station));
      camera.position.x = T.MathUtils.clamp(camera.position.x,center-edge,center+edge);
      const aimLateral = T.MathUtils.lerp(chaseLateral,x,.72);
      const aimX = aim.x, aimZ = aim.z;
      aim.set(
        aimLateral*cos + aimX*cos + aimZ*sin,
        chaseAltitude + aim.y,
        -aimLateral*sin + aimZ*cos - aimX*sin,
      );
      camera.lookAt(aim);
      camera.rotateZ(chaseWobble.roll);
    }
    rain.update(debugToggles.rain ? wet : 0,Math.abs(speed),dt,1.8+tall,quality);
    snow(isAndroidApp && quality === 'Low' ? false : snowy,speed,dt,now,1.8+tall);
    if (wet > 0 && playing && settings.wipers !== 'Off') {
      sweep += dt*(settings.wipers === 'Fast' ? 7.4 : 2.2+wet*3.05+Math.min(Math.abs(speed)*.07,2.2));
    } else if (sweep%(2*Math.PI) > 1e-6) {
      sweep = Math.min(sweep+dt*5.5,Math.ceil(sweep/(2*Math.PI))*(2*Math.PI));
    }
    for (const wiper of car.wipers) wiper.rotation.z = bladeAngle(sweep);
    car.updateGlass(now,mode===0 ? wet : 0,speed,sweep);
    const flash = weather === 'Thunderstorm' ? Math.pow(Math.max(0, Math.cos(gameTime*.57)), 180) : 0;
    const sunBlend = daylight * (1 - wet * .55);
    updateSky(snowy ? .53 : wet,neighborhoodLight,flash,daylight,rooms.active ? rooms.elapsed : gameTime,skyPhaseState);
    skyFogBlend.copy(snowy ? snowFog : dayFog).lerp(morningFog, skyPhaseState.morningGlow).lerp(eveningFog, skyPhaseState.eveningGlow);
    scene.fog.color.copy(forestFog).lerp(townFog,neighborhoodLight).lerp(skyFogBlend,daylight*.92);
    scene.fog.density = Math.max(isMobileDevice ? .0034 : .0024, .0066+wet*.0034+(snowy ? .0026 : 0)-daylight*(isMobileDevice ? .0032 : .0042));
    skyAmbBlend.copy(sunSky).lerp(morningSkyTint, skyPhaseState.morningGlow).lerp(eveningSkyTint, skyPhaseState.eveningGlow);
    ambient.color.copy(nightSky).lerp(skyAmbBlend, sunBlend);
    ambient.groundColor.copy(nightGround).lerp(sunGround, sunBlend);
    ambient.intensity = .016+neighborhoodLight*.20+daylight*1.04;
    scene.environmentIntensity = .004+neighborhoodLight*.04+daylight*.34;
    keyTargetColor.copy(sunColor).lerp(morningSunColor, skyPhaseState.morningGlow).lerp(eveningSunColor, skyPhaseState.eveningGlow);
    key.color.copy(nightKeyColor).lerp(keyTargetColor, sunBlend);
    key.intensity = .006+neighborhoodLight*.07+daylight*(1.76-wet*.75);
    moon.intensity = (.022+neighborhoodLight*.15)*(1-wet*.85)*(1-daylight)+flash*4.5;
    renderer.toneMappingExposure = .72+neighborhoodLight*.12+daylight*.14;
    for (const beam of beams) {
      beam.intensity = BEAM_INTENSITY[headlights]*beamGlare*(1-daylight*.82);
      beam.target.position.z = headlights === 2 ? -68 : -38;
    }
    if (playerGlowGroup.visible) {
      const halfW = size.width * .34, halfL = size.length * .505, headH = size.height * .42;
      const tailActive = headlights > 0 || daylight < .65 || usedBrake;
      const tailNight = 1 - daylight * .65;
      const brakeBoost = usedBrake ? 1.38 : 1;
      headGlowMat.opacity = headlights > 0 ? (.55 + headlights * .22) * (1 - daylight * .62) : 0;
      tailPlayerGlowMat.opacity = tailActive ? (.58 + .38 * (1 - daylight)) * (usedBrake ? 1.15 : 1) : .12;
      tailLensMat.color.setHex(usedBrake ? 0xff4254 : tailActive ? 0xff1e32 : 0x551018);
      tailRoadWashMat.opacity = tailActive ? (.24 + .34 * (1 - daylight)) * (usedBrake ? 1.35 : 1) : 0;
      playerTailRoadWash.visible = tailActive && tailNight > .25;
      playerTailRoadWash.position.set(0, .035, halfL + 1.05);
      for (let i = 0; i < 2; i++) {
        const s = i === 0 ? -1 : 1;
        playerHeadGlows[i].visible = headlights > 0;
        playerHeadGlows[i].position.set(s * halfW, headH, -halfL);
        playerTailLenses[i].position.set(s * halfW, headH + .05, halfL - .015);
        playerTailGlows[i].visible = tailActive;
        playerTailGlows[i].position.set(s * halfW, headH + .05, halfL + .01);
        playerTailGlows[i].scale.set(.98 * brakeBoost, .70 * brakeBoost, 1);
      }
    }
    const manualMode = settings.transmission === 'Manual';
    const acceleration = dt > 0 ? (Math.abs(speed)-Math.abs(previous.speed))/dt : 0;
    const didPop = audio.update(playing,rpm,wet,Math.abs(speed),settings.audio==='Muted',vehicle,engineLoad,acceleration,gear,manualMode);
    const manualRedlineSparks = playing && !vehicle.electric && manualMode && gear >= 1 && accelerating && rpm >= vehicle.engine.redline * .90;
    const revSurge = playing && !vehicle.electric && ((gear > lastGear && gear > 1) || (accelerating && rpm > vehicle.engine.redline * .85));
    if (didPop) playerBackfire = 1;
    else if (manualRedlineSparks) playerBackfire = Math.max(playerBackfire, .92);
    else if (revSurge) playerBackfire = Math.max(playerBackfire, .80);
    playerBackfire = Math.max(0, playerBackfire - dt * 4.2);
    if (playerGlowGroup.visible) {
      playerExhaust.update(vehicle.electric ? 0 : playerBackfire, size.width * .28, size.length * .50, .24, now, dt);
    }
    if (playing) {
      if (!vehicle.electric && gear !== lastGear) audio.tick(140,.13,.13,'triangle');
      lastGear = gear;
      const wipe = Math.floor(sweep/Math.PI);
      if (wet && wipe !== lastWipe) audio.tick(85,.033,.19,'triangle');
      lastWipe = wipe;
      if (signal && now-lastTick > 410) { audio.tick(510,.07,.05,'triangle'); lastTick = now; }
      if (flash>.8 && !lastFlash && gameTime>.5) audio.thunder(Math.min(1.35, flash));
      lastFlash = flash>.8;
    }
    const baseFov = camera.aspect < 1.25 ? 74 : 63;
    const targetFov = baseFov + (mode === 2 ? Math.min(Math.abs(speed)*.022,2.0) : Math.abs(speed)*.042);
    smoothFov = T.MathUtils.damp(smoothFov, targetFov, 10, dt);
    if (Math.abs(camera.fov - smoothFov) > .015) {
      camera.fov = smoothFov;
      camera.updateProjectionMatrix();
    }
    if (garagePanel.open || renderer.getContext().isContextLost()) return;
    const jsMs = performance.now() - workStart;
    const renderStart = performance.now();
    renderer.info.reset();
    const shadowsActive = activeShadowSize > 0 && debugToggles.shadows;
    renderer.shadowMap.enabled = shadowsActive;
    if (shadowsActive) {
      const texelWorld = 36 / activeShadowSize;
      const sx = Math.round(rig.position.x / texelWorld) * texelWorld;
      const sz = Math.round((rig.position.z - 12) / texelWorld) * texelWorld;
      key.target.position.set(sx, 0, sz);
      key.position.set(sx - 14, 24, sz - 14);
      key.target.updateMatrixWorld();
      if ((frame % 3) === 0) renderer.shadowMap.needsUpdate = true;
    }
    const mirrorSkip = MIRROR_INTERVALS[quality] || 1;
    frame++;
    const beforeMirrorCalls = renderer.info.render.calls;
    if (debugToggles.mirrors && mode === 0 && mirrorSkip > 0 && frame % mirrorSkip === 0) {
      car.cabin.visible = false;
      renderer.shadowMap.enabled = false;
      const mirror = car.mirrors[mirrorIndex++ % car.mirrors.length];
      rearView.position.copy(rig.localToWorld(eye.copy(mirror.position).add(mirrorOffset.set(0,tall,.2))));
      const target = aim.copy(mirror.position).add(mirror.look);
      target.y += tall;
      rearView.lookAt(rig.localToWorld(target));
      renderer.setRenderTarget(mirror.target);
      renderer.render(scene,rearView);
      renderer.setRenderTarget(null);
      car.cabin.visible = true;
      renderer.shadowMap.enabled = shadowsActive;
    }
    const afterMirrorCalls = renderer.info.render.calls;
    const useEffects = !isMobileDevice && quality === 'Ultra';
    if (!useEffects) renderer.render(scene, camera);
    else effects.render(now, Math.abs(speed), quality, daylight);
    const renderMs = performance.now() - renderStart;
    debugHud.recordPass?.(afterMirrorCalls - beforeMirrorCalls, renderer.info.render.calls - afterMirrorCalls, renderMs);

    const workMs = performance.now() - workStart;
    emaFrameMs = emaFrameMs * .9 + Math.min(frameMs, 100) * .1;
    emaWorkMs = emaWorkMs * .9 + Math.min(workMs, 100) * .1;
    if (playing && now > 1500) {
      // Thermal safety: sustained >26ms avg frame time for 12s steps down one quality tier without mid-drive DPR thrashing.
      if (now >= thermalCooldownUntil && emaFrameMs > 26.0 && STEP_DOWN_TIER[quality]) {
        if (!thermalHighSince) thermalHighSince = now;
        if (now - thermalHighSince >= 12000) {
          const nextTier = STEP_DOWN_TIER[quality];
          autoQualityStepDown = true;
          settings.quality = nextTier;
          options.save?.();
          showToast(`Performance mode · ${nextTier}`, 3200);
          thermalHighSince = 0;
          thermalCooldownUntil = now + 5000;
        }
      } else {
        thermalHighSince = 0;
      }
    } else {
      thermalHighSince = 0;
    }
    debugHud.record(now, frameMs, jsMs);
  };
  setLoading(90, 'Preparing driving view…');
  stepScene(performance.now());
  if (plants?.trees?.length) {
    const warmFoliage = new T.Group();
    warmFoliage.position.set(0, -10, -25);
    for (const part of plants.trees[0].parts) {
      warmFoliage.add(new T.Mesh(part.geometry, part.material), new T.Mesh(part.geometry, part.winter));
    }
    scene.add(warmFoliage);
    renderer.compile(scene,camera);
    scene.remove(warmFoliage);
  } else {
    renderer.compile(scene,camera);
  }
  window.__afterlane = () => {
    const cars = [];
    traffic.visitVisible(car => cars.push({
      station: car.station,
      offset: car.offset,
      target: car.target,
      speed: car.speed,
      length: car.footprint.length,
      width: car.footprint.width,
    }));
    return {
      playing, started, crashed, distance, speed, x, points, gear, rpm, mode,
      headlights, signal, flightHeight: flight.height,
      roadWet: +roadWet.toFixed(3), roadWetHold: +roadWetHold.toFixed(1),
      health,
      mission: activeMission ? {
        id: activeMission.spec.id, mode: activeMission.spec.mode, title: activeMission.spec.title, status: activeMission.status,
        remaining: +activeMission.remaining.toFixed(1), closeOvertakes: activeMission.closeOvertakes,
        speedHeld: +activeMission.speedHeld.toFixed(1), scratched: activeMission.scratched,
        takedowns: activeMission.takedowns, interceptPct: Math.round(activeMission.interceptPct),
        bustPct: Math.round(activeMission.bustPct),
        policeGap: Number.isFinite(activeMission.policeGap) ? Math.round(activeMission.policeGap) : null,
        suspectGap: Number.isFinite(activeMission.suspectGap) ? Math.round(activeMission.suspectGap) : null,
        rank: activeMission.rank,
      } : null,
      district: districtAt(distance, rooms.active ? rooms.route : routeProgress).name,
      wipers: settings.wipers, cabinLight: settings.cabinLight,
      vehicle: vehicles[rooms.active ? rooms.vehicle : settings.selected]?.name,
      traffic: cars,
    };
  };
  setTimeout(()=>{
    const canPrewarm = () => !garagePanel.open && !options.editingControls && (!playing || emaFrameMs < 21);
    const slowPrewarm = () => playing;
    updateRoad.prewarmRemaining?.(canPrewarm, slowPrewarm)?.catch(() => {});
    traffic.preload(canPrewarm, slowPrewarm).catch(() => {});
  },250);
  renderer.setAnimationLoop(stepScene);
}
