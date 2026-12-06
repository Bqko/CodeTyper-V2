/* ==========================================================
   CLOUD SAVE (shared by every page)

   Lets a player sign in with Google so their progress, settings,
   avatar and custom snippets are kept in the cloud and follow them
   to other browsers and devices.

   How it works
   - The browser (localStorage) stays the working copy, so CodeType
     still works offline and for players who never sign in.
   - The "save" is the same bundle the backup code uses (BACKUP_KEYS
     in progress.js). It is stored in ONE Firestore document per
     player: users/{uid}.
   - This browser remembers the cloud revision and a fingerprint of
     the bundle at the last sync (cloudSyncMeta). Comparing them tells
     us who changed:
         only this browser changed  -> upload
         only the cloud changed     -> download
         both changed (or the first sign-in on this browser) -> merge
   - Every cloud write happens in a transaction, so two devices can
     never silently overwrite each other.

   Needs: progress.js, custom-snippets.js, firebase-config.js.
   The Firebase library is only downloaded for players who have signed
   in (and on the Profile page), so other visitors load nothing extra.
   ========================================================== */

const CloudSync = (function () {
  const SDK_VERSION = '10.12.2';
  const SDK_URL = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';

  const META_KEY = 'cloudSyncMeta';    // { uid, rev, hash } - belongs to this browser, not in backups
  const HINT_KEY = 'cloudSyncOn';      // '1' once signed in: the library is loaded on every page
  const RELOAD_KEY = 'cloudSyncReloadedAt';

  const CHECK_EVERY = 4000;            // how often to look for local changes (ms)
  const RETRY_AFTER = 30000;           // wait this long after a failed sync (ms)
  const MAX_BUNDLE_LENGTH = 240000;    // the Firestore rules allow 250000

  // Settings that are not merged: the cloud copy wins, this browser fills the gaps.
  const SETTING_KEYS = ['theme', 'autoIndent', 'emojis', 'autoMistakes', 'appearance'];


  const config = window.CODETYPER_FIREBASE || {};

  function isConfigured() {
    return ['apiKey', 'projectId', 'appId'].every((key) =>
      typeof config[key] === 'string' && config[key] && !/^YOUR_/.test(config[key])
    );
  }


  /* ==========================================================
     1. STATE (what the Profile page shows)
     ========================================================== */

  let state = {
    status: isConfigured() ? 'signed-out' : 'unconfigured',
    // 'unconfigured' | 'loading' | 'signed-out' | 'signed-in' | 'syncing' | 'error'
    user: null,           // { name, email, photo }
    lastSynced: 0,        // time of the last successful sync (ms)
    message: ''           // an error or hint to show
  };

  const listeners = [];

  function setState(patch) {
    state = Object.assign({}, state, patch);
    listeners.slice().forEach((listener) => {
      try { listener(state); } catch (error) { console.error(error); }
    });
  }

  /* Calls `listener` now and again on every change. */
  function subscribe(listener) {
    listeners.push(listener);
    listener(state);
  }


  /* ==========================================================
     2. THE BUNDLE (what gets saved)
     ========================================================== */

  /* This browser's save: { profile: '...', achievements: '...', ... } (all text). */
  function readBundle() {
    const bundle = {};

    BACKUP_KEYS.forEach((key) => {
      try {
        const value = localStorage.getItem(key);

        if (value !== null) bundle[key] = value;
      } catch (error) {
        // ignore
      }
    });

    return bundle;
  }


  /* The bundle as text, with the keys always in the same order. */
  function bundleString(bundle) {
    const sorted = {};

    BACKUP_KEYS.slice().sort().forEach((key) => {
      if (typeof bundle[key] === 'string') sorted[key] = bundle[key];
    });

    return JSON.stringify(sorted);
  }


  /* Turns saved text back into a bundle, or null if it is damaged. */
  function parseBundle(text) {
    try {
      const data = JSON.parse(text);

      if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

      const bundle = {};

      BACKUP_KEYS.forEach((key) => {
        if (typeof data[key] === 'string') bundle[key] = data[key];
      });

      return bundle;
    } catch (error) {
      return null;
    }
  }


  /* A short fingerprint of some text (cyrb53). Used to notice local changes. */
  function hashText(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);

      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }

    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

    return String(4294967296 * (2097151 & h2) + (h1 >>> 0));
  }


  /* The same code format as the Profile page's backup code, so the
     cloud copy goes through importProgress() and is checked like any import. */
  function encodeBundle(bundle) {
    return BACKUP_PREFIX + btoa(unescape(encodeURIComponent(JSON.stringify(bundle))));
  }


  function safeParse(text, fallback) {
    try {
      const value = JSON.parse(text);

      return value === null || value === undefined ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }


  /* True if this browser has anything worth keeping (not just a fresh start). */
  function hasProgress(bundle) {
    const profile = normalizeProfile(safeParse(bundle.profile, null));
    const achievements = safeParse(bundle.achievements, {});
    const custom = safeParse(bundle.customSnippets, {});

    return profile.xp > 0 || profile.runs > 0 ||
      Object.keys(achievements).length > 0 ||
      (Array.isArray(custom.items) && custom.items.length > 0);
  }


  /* ==========================================================
     3. MERGING (only when BOTH sides changed, or on a first sign-in)
     Nothing is ever lost: numbers keep the higher value, lists are combined.
     ========================================================== */

  function mergeProfiles(localText, cloudText) {
    const a = normalizeProfile(safeParse(localText, null));
    const b = normalizeProfile(safeParse(cloudText, null));

    const plays = Object.assign({}, a.plays);
    Object.keys(b.plays).forEach((id) => { plays[id] = Math.max(plays[id] || 0, b.plays[id]); });

    const records = {};

    [a.records, b.records].forEach((source) => {
      Object.keys(source).forEach((id) => {
        const current = records[id] || { wpm: 0, time: 0 };
        const next = source[id];

        records[id] = {
          wpm: Math.max(current.wpm, next.wpm),
          // the fastest time: the smaller one, ignoring "no time" (0)
          time: current.time && next.time ? Math.min(current.time, next.time)
            : (current.time || next.time)
        };
      });
    });

    // The average accuracy is accuracySum / runs, so they must come from the same side.
    const moreRuns = b.runs >= a.runs ? b : a;

    return normalizeProfile({
      id: b.id || a.id,    // the account's own ID wins, so every device agrees
      name: b.name !== 'Anonymous' ? b.name : a.name,
      xp: Math.max(a.xp, b.xp),
      runs: Math.max(a.runs, b.runs),
      bestWpm: Math.max(a.bestWpm, b.bestWpm),
      accuracySum: moreRuns.accuracySum,
      chars: Math.max(a.chars, b.chars),
      plays: plays,
      studied: Object.assign({}, a.studied, b.studied),
      records: records
    });
  }


  function mergeAchievements(localText, cloudText) {
    const merged = {};

    [safeParse(localText, {}), safeParse(cloudText, {})].forEach((source) => {
      Object.keys(source).forEach((key) => {
        // keep the earlier date
        if (!merged[key] || String(source[key]) < merged[key]) merged[key] = String(source[key]);
      });
    });

    return merged;
  }


  /* Snippets from both sides. One that is identical on both stays single.
     The cloud's snippets keep their ids; the others get new ones. */
  function mergeCustomSnippets(localText, cloudText) {
    const local = sanitizeCustomSnippets(safeParse(localText, null));
    const cloud = sanitizeCustomSnippets(safeParse(cloudText, null));
    const items = cloud.items.slice();
    const same = (s) => [s.title, s.language, s.difficulty, s.code].join('\u0000');
    const seen = new Set(items.map(same));
    let next = Math.max(local.next, cloud.next);

    local.items.forEach((snippet) => {
      if (seen.has(same(snippet)) || items.length >= MAX_CUSTOM_SNIPPETS) return;

      items.push({
        id: 'my-' + next,
        title: snippet.title,
        language: snippet.language,
        difficulty: snippet.difficulty,
        code: snippet.code
      });

      seen.add(same(snippet));
      next += 1;
    });

    return { next: next, items: items };
  }


  function mergeBundles(local, cloud) {
    const merged = {};

    SETTING_KEYS.forEach((key) => {
      const value = cloud[key] !== undefined ? cloud[key] : local[key];

      if (value !== undefined) merged[key] = value;
    });

    merged.profile = JSON.stringify(mergeProfiles(local.profile, cloud.profile));
    merged.achievements = JSON.stringify(mergeAchievements(local.achievements, cloud.achievements));
    merged.customSnippets = JSON.stringify(mergeCustomSnippets(local.customSnippets, cloud.customSnippets));

    return merged;
  }


  /* ==========================================================
     4. WHAT THIS BROWSER REMEMBERS ABOUT THE LAST SYNC
     ========================================================== */

  function loadMeta() {
    try {
      const meta = JSON.parse(localStorage.getItem(META_KEY));

      return meta && typeof meta.uid === 'string' && Number.isInteger(meta.rev) &&
        typeof meta.hash === 'string' ? meta : null;
    } catch (error) {
      return null;
    }
  }


  function saveMeta(uid, rev, hash) {
    try {
      localStorage.setItem(META_KEY, JSON.stringify({ uid: uid, rev: rev, hash: hash }));
    } catch (error) {
      // ignore
    }
  }


  function removeMeta() {
    try { localStorage.removeItem(META_KEY); } catch (error) { /* ignore */ }
  }


  /* Removes this browser's progress (the theme is a device setting, so it stays). */
  function clearLocalProgress() {
    BACKUP_KEYS.forEach((key) => {
      if (key === 'theme') return;

      try { localStorage.removeItem(key); } catch (error) { /* ignore */ }
    });
  }


  /* ==========================================================
     5. LOADING FIREBASE
     ========================================================== */

  let sdkPromise = null;
  let startPromise = null;
  let auth = null;
  let db = null;

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');

      script.src = url;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load ' + url));
      document.head.appendChild(script);
    });
  }


  function loadSdk() {
    if (window.firebase && firebase.initializeApp && firebase.auth && firebase.firestore) {
      return Promise.resolve();
    }

    if (!sdkPromise) {
      sdkPromise = loadScript(SDK_URL + 'firebase-app-compat.js')
        .then(() => Promise.all([
          loadScript(SDK_URL + 'firebase-auth-compat.js'),
          loadScript(SDK_URL + 'firebase-firestore-compat.js')
        ]))
        .catch((error) => { sdkPromise = null; throw error; });
    }

    return sdkPromise;
  }


  /* Loads Firebase and starts listening for sign-in. Safe to call many times. */
  function start() {
    if (!isConfigured()) return Promise.resolve(false);

    if (!startPromise) {
      setState({ status: 'loading' });

      startPromise = loadSdk()
        .then(() => {
          if (!firebase.apps.length) firebase.initializeApp(config);

          auth = firebase.auth();
          db = firebase.firestore();
          auth.onAuthStateChanged(handleUser);

          return true;
        })
        .catch((error) => {
          console.error('Cloud save could not start:', error);
          startPromise = null;
          setState({
            status: 'signed-out',
            message: 'Could not load cloud save. Check your connection and refresh the page.'
          });

          return false;
        });
    }

    return startPromise;
  }


  /* ==========================================================
     6. SIGNING IN AND OUT
     ========================================================== */

  function describeUser(user) {
    return {
      uid: user.uid,
      name: user.displayName || 'Google user',
      email: user.email || '',
      photo: user.photoURL || ''
    };
  }


  /* Opens the Google sign-in window. */
  async function signIn() {
    if (!isConfigured()) return;

    // If the library is already loaded the pop-up opens straight from the
    // click (browsers block pop-ups that are opened late).
    if (!auth) {
      const started = await start();

      if (!started) return;
    }

    const provider = new firebase.auth.GoogleAuthProvider();

    provider.setCustomParameters({ prompt: 'select_account' });
    setState({ message: '' });

    try {
      await auth.signInWithPopup(provider);
    } catch (error) {
      const code = error && error.code;

      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;

      setState({
        status: 'signed-out',
        message: code === 'auth/popup-blocked'
          ? 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.'
          : code === 'auth/unauthorized-domain'
            ? 'This website is not allowed to use Google sign-in yet (add it under Authorized domains in Firebase).'
            : 'Could not sign in. Please try again.'
      });
    }
  }


  /* Signs out. With clearDevice, this browser's progress is removed too
     (for shared computers); it is uploaded first, so nothing is lost. */
  async function signOut(clearDevice) {
    if (!auth) return;

    if (clearDevice) {
      const saved = await runSync();

      if (!saved && !window.confirm(
        'Your latest progress could not be saved to the cloud. Clear this device anyway?'
      )) {
        return;
      }
    }

    stopWatching();
    await auth.signOut();

    try { localStorage.removeItem(HINT_KEY); } catch (error) { /* ignore */ }

    if (clearDevice) {
      clearLocalProgress();
      removeMeta();
      window.location.reload();
    }
  }


  /* Runs when sign-in state changes (also once when the page loads). */
  async function handleUser(user) {
    stopWatching();

    if (!user) {
      setState({ status: 'signed-out', user: null, message: '' });
      return;
    }

    setState({ status: 'syncing', user: describeUser(user), message: '' });

    try { localStorage.setItem(HINT_KEY, '1'); } catch (error) { /* ignore */ }

    const cleared = prepareAccount(user);

    await runSync();

    // This browser's old progress was removed: the page must not keep showing it.
    if (cleared) afterApply();

    if (auth.currentUser && auth.currentUser.uid === user.uid) startWatching(user);
  }


  /* Progress left in this browser by ANOTHER account must not be mixed
     into this one without asking. (A browser that never signed in is
     treated as a guest and is merged without asking.) */
  function prepareAccount(user) {
    const meta = loadMeta();
    let cleared = false;

    if (!meta || meta.uid === user.uid) return false;

    if (hasProgress(readBundle()) && !window.confirm(
      'This browser has progress that belongs to a different account.\n\n' +
      'OK: add it to ' + (user.email || 'this account') + '.\n' +
      'Cancel: replace it with the cloud save of ' + (user.email || 'this account') + '.'
    )) {
      clearLocalProgress();
      cleared = true;
    }

    removeMeta();

    return cleared;
  }


  /* ==========================================================
     7. SYNCING
     ========================================================== */

  let syncing = false;
  let queued = false;
  let syncPromise = null;
  let blockedUntil = 0;


  function describeError(error) {
    const code = error && (error.code || error.message);

    if (code === 'permission-denied') {
      return 'The cloud refused the save. The Firestore rules may not be published yet.';
    }

    if (code === 'too-large') return 'Your save is too big to sync.';

    if (code === 'unavailable' || code === 'failed-precondition' || !navigator.onLine) {
      return 'Offline. Your progress is safe on this device and will sync when you are back online.';
    }

    return 'Could not sync. Your progress is safe on this device. Trying again soon.';
  }


  /* One sync. Resolves to true if it worked. */
  function runSync() {
    const user = auth && auth.currentUser;

    if (!user) return Promise.resolve(false);

    if (syncing) {
      queued = true;
      return syncPromise;
    }

    syncing = true;
    setState({ status: 'syncing', message: '' });

    syncPromise = syncOnce(user)
      .then(() => {
        setState({ status: 'signed-in', lastSynced: Date.now(), message: '' });
        return true;
      })
      .catch((error) => {
        console.error('Cloud save failed:', error);
        blockedUntil = Date.now() + RETRY_AFTER;
        setState({ status: 'error', message: describeError(error) });
        return false;
      })
      .then((ok) => {
        syncing = false;

        if (queued) {
          queued = false;
          if (ok) runSync();
        }

        return ok;
      });

    return syncPromise;
  }


  async function syncOnce(user) {
    const ref = db.collection('users').doc(user.uid);
    const local = readBundle();
    const localText = bundleString(local);

    if (localText.length > MAX_BUNDLE_LENGTH) throw { code: 'too-large' };

    const localHash = hashText(localText);
    const meta = loadMeta();
    const known = meta && meta.uid === user.uid ? meta : null;

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const doc = snap.exists ? snap.data() : null;
      const cloud = doc ? parseBundle(doc.data) : null;
      const cloudRev = doc && Number.isInteger(doc.rev) ? doc.rev : 0;

      if (doc && !cloud) throw { code: 'bad-cloud-data' };

      const put = (bundle, rev) => tx.set(ref, {
        v: 1,
        data: bundleString(bundle),
        rev: rev,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });

      // Nothing in the cloud yet: upload this browser's save.
      if (!doc) {
        put(local, 1);
        return { action: 'pushed', rev: 1 };
      }

      const localChanged = !known || known.hash !== localHash;
      const cloudChanged = !known || known.rev !== cloudRev;

      if (!localChanged && !cloudChanged) return { action: 'none', rev: cloudRev };

      if (localChanged && !cloudChanged) {
        put(local, cloudRev + 1);
        return { action: 'pushed', rev: cloudRev + 1 };
      }

      if (!localChanged && cloudChanged) {
        return { action: 'pulled', rev: cloudRev, bundle: cloud };
      }

      const merged = mergeBundles(local, cloud);

      // A new device with nothing of its own: the merge is just the cloud
      // save, so there is nothing to upload.
      if (bundleString(merged) === bundleString(cloud)) {
        return { action: 'pulled', rev: cloudRev, bundle: cloud };
      }

      put(merged, cloudRev + 1);
      return { action: 'merged', rev: cloudRev + 1, bundle: merged };
    });

    // Download or merge: store the result in this browser (through the same
    // checks as a backup import), then remember where we are.
    if (result.action === 'pulled' || result.action === 'merged') {
      const before = bundleString(readBundle());

      if (Object.keys(result.bundle).length > 0) {
        const imported = importProgress(encodeBundle(result.bundle));

        if (!imported.ok) throw new Error(imported.message);
      }

      const after = bundleString(readBundle());

      saveMeta(user.uid, result.rev, hashText(after));

      if (after !== before) afterApply();
      return;
    }

    saveMeta(user.uid, result.rev, localHash);
  }


  /* The cloud changed this browser's save while a page was open. */
  function afterApply() {
    if (typeof renderHeaderBadge === 'function') renderHeaderBadge(false);

    window.dispatchEvent(new CustomEvent('cloudsync:applied'));

    // Pages show data they read when they loaded, so reload to show the new
    // data. A page can say it must not be interrupted (typing practice, an
    // unsaved form) by defining window.cloudSyncCanReload.
    const allowed = typeof window.cloudSyncCanReload === 'function'
      ? window.cloudSyncCanReload()
      : true;

    let recent = false;

    try {
      recent = Date.now() - Number(sessionStorage.getItem(RELOAD_KEY)) < 10000;
    } catch (error) {
      recent = false;
    }

    if (allowed && !recent) {
      try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch (error) { /* ignore */ }

      window.location.reload();
      return;
    }

    if (typeof showToast === 'function') {
      showToast('Loaded your latest cloud save. Refresh to see it everywhere.');
    }
  }


  /* ==========================================================
     8. KEEPING IN SYNC WHILE SIGNED IN
     ========================================================== */

  let checkTimer = null;
  let stopSnapshot = null;


  /* Has this browser's save changed since the last sync? If so, upload it. */
  function checkLocal() {
    const user = auth && auth.currentUser;

    if (!user || syncing || Date.now() < blockedUntil) return;

    const meta = loadMeta();
    const hash = hashText(bundleString(readBundle()));

    if (!meta || meta.uid !== user.uid || meta.hash !== hash) runSync();
  }


  function onVisibility() {
    if (document.visibilityState === 'hidden') checkLocal();
  }


  function onOnline() {
    blockedUntil = 0;
    runSync();
  }


  function startWatching(user) {
    stopWatching();

    checkTimer = setInterval(checkLocal, CHECK_EVERY);

    // The cloud save changed on another device: download it.
    stopSnapshot = db.collection('users').doc(user.uid).onSnapshot((snap) => {
      if (snap.metadata.hasPendingWrites) return;

      const data = snap.exists ? snap.data() : null;
      const rev = data && Number.isInteger(data.rev) ? data.rev : 0;
      const meta = loadMeta();

      if (rev > 0 && (!meta || meta.uid !== user.uid || meta.rev !== rev)) runSync();
    }, () => { /* the timer keeps things going */ });

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', checkLocal);
    window.addEventListener('online', onOnline);
  }


  function stopWatching() {
    if (checkTimer) clearInterval(checkTimer);
    if (stopSnapshot) stopSnapshot();

    checkTimer = null;
    stopSnapshot = null;

    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', checkLocal);
    window.removeEventListener('online', onOnline);
  }


  /* ==========================================================
     9. START
     A player who signed in before gets cloud save on every page.
     ========================================================== */

  try {
    if (isConfigured() && localStorage.getItem(HINT_KEY) === '1') start();
  } catch (error) {
    // storage blocked: cloud save stays off
  }


  /* ==========================================================
     10. FOR THE RACE PAGE (race.js)
     Multiplayer uses the same Firebase project and the same Google
     sign-in, plus the Realtime Database.
     ========================================================== */

  /* The Realtime Database, ready to use. Loads its part of the library on demand. */
  async function getDatabase() {
    if (!isConfigured()) throw new Error('Cloud save is not set up.');

    const started = await start();

    if (!started) throw new Error('Could not load Firebase.');

    if (!firebase.database) await loadScript(SDK_URL + 'firebase-database-compat.js');

    // Without a databaseURL in firebase-config.js, use the default address.
    // (Databases outside the US have a different address: copy it from the console.)
    const url = config.databaseURL || 'https://' + config.projectId + '-default-rtdb.firebaseio.com';

    return firebase.app().database(url);
  }


  return {
    isConfigured: isConfigured,
    getDatabase: getDatabase,
    getUser: function () { return auth && auth.currentUser ? describeUser(auth.currentUser) : null; },
    preload: start,
    signIn: signIn,
    signOut: signOut,
    syncNow: function () { blockedUntil = 0; return runSync(); },
    subscribe: subscribe,
    getState: function () { return state; },
    mergeBundles: mergeBundles    // (also used by the tests)
  };
})();