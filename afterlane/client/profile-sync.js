export const GUEST_PROFILE_KEY = 'afterlane-profile-v2';
export const AUTH_MODE_KEY = 'afterlane-auth-mode';
export const LAST_UID_KEY = 'afterlane-last-uid';

const FIREBASE_SDK_BASE = 'https://www.gstatic.com/firebasejs/11.6.0';
const STARTER_VEHICLE_INDEX = 11;

/** Return the localStorage key dedicated to a signed-in account's local cache. */
export function accountProfileKey(uid) {
  const clean = String(uid ?? '').trim();
  if (!clean) return GUEST_PROFILE_KEY;
  return `afterlane-account-${clean}-v2`;
}

/** Return true if a saved profile has player progression beyond a fresh blank state. */
export function hasMeaningfulProgress(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (Number(profile.balance) > 0) return true;
  if (Array.isArray(profile.owned) && profile.owned.some(i => i !== STARTER_VEHICLE_INDEX)) return true;
  if (Number(profile.missionUnlocked) > 1) return true;
  if (profile.missionCompleted && typeof profile.missionCompleted === 'object' && Object.keys(profile.missionCompleted).length > 0) return true;
  if (profile.soloRun && Number(profile.soloRun.distance) > 10) return true;
  return false;
}

/** Choose or merge cloud and local account snapshots without clobbering saved progress with a blank state. */
export function mergeAccountProfiles(cloudProfile, localProfile) {
  const hasCloud = Boolean(cloudProfile && typeof cloudProfile === 'object');
  const hasLocal = Boolean(localProfile && typeof localProfile === 'object');
  if (!hasCloud && !hasLocal) return null;
  if (hasCloud && !hasLocal) return { profile: cloudProfile, shouldPush: false };
  if (!hasCloud && hasLocal) {
    return { profile: localProfile, shouldPush: hasMeaningfulProgress(localProfile) };
  }

  const cloudProgress = hasMeaningfulProgress(cloudProfile);
  const localProgress = hasMeaningfulProgress(localProfile);
  if (cloudProgress && !localProgress) return { profile: cloudProfile, shouldPush: false };
  if (!cloudProgress && localProgress) return { profile: localProfile, shouldPush: true };

  const cloudTime = Number.isFinite(cloudProfile.updatedAt) ? cloudProfile.updatedAt : 0;
  const localTime = Number.isFinite(localProfile.updatedAt) ? localProfile.updatedAt : 0;
  if (cloudTime >= localTime) return { profile: cloudProfile, shouldPush: false };
  return { profile: localProfile, shouldPush: true };
}

/** Translate Firebase Auth / Firestore error codes into clear player-facing messages. */
export function formatAuthError(error) {
  const code = String(error?.code || '');
  const map = {
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/user-not-found': 'No account found with that email.',
    'auth/wrong-password': 'Incorrect password.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/email-already-in-use': 'An account already exists for that email. Try signing in instead.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/too-many-requests': 'Too many attempts. Please wait a moment and try again.',
    'auth/popup-closed-by-user': 'Google sign-in popup was closed before completing.',
    'auth/network-request-failed': 'Network error. Check your internet connection — Guest mode still works offline.',
    'auth/operation-not-allowed': 'This sign-in method is not enabled in Firebase Authentication yet.',
    'permission-denied': 'Firestore security rules blocked access. Allow signed-in users to read/write their own players/{uid} document.',
  };
  return map[code] || error?.message || 'Unable to complete account request.';
}

function readJsonStorage(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(key));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* Ignore quota/private mode errors. */ }
}

function sanitizeForFirestore(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createCloudAuth(callbacks = {}) {
  const listeners = new Set();
  const state = {
    configured: false,
    ready: false,
    mode: typeof localStorage !== 'undefined' && localStorage.getItem(AUTH_MODE_KEY) === 'firebase' ? 'firebase' : 'guest',
    user: null,
    syncState: 'local', // 'local' | 'syncing' | 'synced' | 'offline' | 'error'
    error: '',
  };

  let app = null;
  let auth = null;
  let db = null;
  let fsApi = null;
  let authApi = null;
  let saveTimer = null;
  let pendingProfile = null;
  let pendingUid = null;

  const notify = () => {
    const snapshot = { ...state };
    callbacks.onStatusChange?.(snapshot);
    for (const fn of listeners) fn(snapshot);
  };

  async function writeCloudDoc(uid, profile, email) {
    if (!db || !fsApi || !uid || !profile) return false;
    state.syncState = 'syncing';
    state.error = '';
    notify();
    try {
      const ref = fsApi.doc(db, 'players', uid);
      const payload = sanitizeForFirestore({
        ...profile,
        email: email || state.user?.email || '',
        updatedAt: Number.isFinite(profile.updatedAt) ? profile.updatedAt : Date.now(),
      });
      await fsApi.setDoc(ref, payload, { merge: true });
      state.syncState = 'synced';
      notify();
      return true;
    } catch (err) {
      state.syncState = navigator.onLine === false ? 'offline' : 'error';
      state.error = formatAuthError(err);
      notify();
      return false;
    }
  }

  function scheduleCloudSave(uid, profile) {
    if (!db || !uid || !profile || state.user?.uid !== uid) return;
    pendingUid = uid;
    pendingProfile = profile;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const targetUid = pendingUid;
      const targetProfile = pendingProfile;
      pendingUid = null;
      pendingProfile = null;
      if (targetUid && targetProfile && state.user?.uid === targetUid) {
        void writeCloudDoc(targetUid, targetProfile, state.user.email);
      }
    }, 1100);
  }

  async function flushCloudSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const targetUid = pendingUid;
    const targetProfile = pendingProfile;
    pendingUid = null;
    pendingProfile = null;
    if (targetUid && targetProfile && state.user?.uid === targetUid) {
      await writeCloudDoc(targetUid, targetProfile, state.user.email);
    }
  }

  async function handleSignedInUser(user) {
    state.mode = 'firebase';
    state.user = {
      uid: user.uid,
      email: user.email || '',
      displayName: user.displayName || user.email?.split('@')[0] || 'Driver',
    };
    writeStorage(AUTH_MODE_KEY, 'firebase');
    writeStorage(LAST_UID_KEY, user.uid);

    const localAccount = readJsonStorage(accountProfileKey(user.uid));
    let cloudDoc = null;
    if (db && fsApi) {
      state.syncState = 'syncing';
      notify();
      try {
        const snap = await fsApi.getDoc(fsApi.doc(db, 'players', user.uid));
        if (snap.exists()) cloudDoc = snap.data();
        state.syncState = 'synced';
      } catch (err) {
        state.syncState = navigator.onLine === false ? 'offline' : 'error';
        state.error = formatAuthError(err);
      }
    }

    let merged = mergeAccountProfiles(cloudDoc, localAccount);
    if (!merged && !cloudDoc) {
      const guestSnapshot = callbacks.readGuestProfile?.() ?? readJsonStorage(GUEST_PROFILE_KEY);
      if (hasMeaningfulProgress(guestSnapshot)) {
        merged = { profile: { ...guestSnapshot, updatedAt: Date.now() }, shouldPush: true };
      }
    }

    const activeProfile = callbacks.onAccountLoad?.(user.uid, merged?.profile ?? null, snapshotProfile => {
      scheduleCloudSave(user.uid, snapshotProfile);
    });
    if (merged?.shouldPush && activeProfile) {
      void writeCloudDoc(user.uid, activeProfile, user.email);
    }
    notify();
  }

  async function init() {
    try {
      const res = await fetch('/firebase-config.json', { cache: 'no-store' });
      const data = res.ok ? await res.json() : null;
      if (!data?.configured || !data.config) {
        state.configured = false;
        state.ready = true;
        state.syncState = 'local';
        notify();
        return state;
      }
      state.configured = true;
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${FIREBASE_SDK_BASE}/firebase-app.js`),
        import(`${FIREBASE_SDK_BASE}/firebase-auth.js`),
        import(`${FIREBASE_SDK_BASE}/firebase-firestore.js`),
      ]);
      authApi = authMod;
      fsApi = fsMod;
      app = appMod.getApps().length ? appMod.getApps()[0] : appMod.initializeApp(data.config);
      auth = authMod.getAuth(app);
      db = fsMod.getFirestore(app);
      await authMod.setPersistence(auth, authMod.browserLocalPersistence).catch(() => {});
      await authMod.getRedirectResult(auth).catch(() => null);

      authMod.onAuthStateChanged(auth, user => {
        if (user) {
          void handleSignedInUser(user);
        } else {
          state.user = null;
          state.mode = 'guest';
          state.syncState = 'local';
          writeStorage(AUTH_MODE_KEY, 'guest');
          writeStorage(LAST_UID_KEY, null);
          callbacks.onGuestMode?.();
          notify();
        }
      });
      state.ready = true;
      notify();
    } catch (err) {
      state.ready = true;
      state.syncState = navigator.onLine === false ? 'offline' : 'error';
      state.error = formatAuthError(err);
      notify();
    }
    return state;
  }

  function requireReady() {
    if (!state.configured || !auth || !authApi) {
      throw new Error('Firebase cloud login is not configured yet. Continuing as Guest saves locally on this device.');
    }
  }

  async function signInWithEmail(email, password) {
    requireReady();
    state.error = '';
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !password) throw new Error('Enter both email and password.');
    await authApi.signInWithEmailAndPassword(auth, cleanEmail, password);
  }

  async function signUpWithEmail(email, password) {
    requireReady();
    state.error = '';
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !password) throw new Error('Enter both email and password.');
    await authApi.createUserWithEmailAndPassword(auth, cleanEmail, password);
  }

  async function resetPassword(email) {
    requireReady();
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail) throw new Error('Enter your email address first.');
    await authApi.sendPasswordResetEmail(auth, cleanEmail);
  }

  async function signInWithGoogle() {
    requireReady();
    state.error = '';
    const provider = new authApi.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      await authApi.signInWithPopup(auth, provider);
    } catch (err) {
      if (err?.code === 'auth/popup-blocked' || err?.code === 'auth/operation-not-supported-in-this-environment') {
        await authApi.signInWithRedirect(auth, provider);
        return;
      }
      throw err;
    }
  }

  async function continueAsGuest() {
    await flushCloudSave();
    state.error = '';
    writeStorage(AUTH_MODE_KEY, 'guest');
    writeStorage(LAST_UID_KEY, null);
    if (auth && authApi && state.user) {
      await authApi.signOut(auth);
      return;
    }
    state.user = null;
    state.mode = 'guest';
    state.syncState = 'local';
    callbacks.onGuestMode?.();
    notify();
  }

  async function syncNow(profileSnapshot) {
    if (!state.user?.uid || !profileSnapshot) return false;
    return writeCloudDoc(state.user.uid, profileSnapshot, state.user.email);
  }

  async function importGuestSave() {
    if (!state.user?.uid) throw new Error('Sign in with email or Google first.');
    const guest = callbacks.readGuestProfile?.() ?? readJsonStorage(GUEST_PROFILE_KEY);
    if (!hasMeaningfulProgress(guest)) throw new Error('No Guest save progress found on this device.');
    const merged = { ...guest, updatedAt: Date.now() };
    const saved = callbacks.onAccountLoad?.(state.user.uid, merged, snapshotProfile => {
      scheduleCloudSave(state.user.uid, snapshotProfile);
    });
    if (saved) await writeCloudDoc(state.user.uid, saved, state.user.email);
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { void flushCloudSave(); });
  }

  return {
    get state() { return { ...state }; },
    subscribe(fn) {
      listeners.add(fn);
      fn({ ...state });
      return () => listeners.delete(fn);
    },
    init,
    signInWithEmail,
    signUpWithEmail,
    resetPassword,
    signInWithGoogle,
    continueAsGuest,
    syncNow,
    importGuestSave,
    flushCloudSave,
  };
}
