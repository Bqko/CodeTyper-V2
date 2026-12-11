/* ==========================================================
   RACE PAGE (race.html)

   Live races: everyone in a lobby types the same snippet.

   Two ways to get into a lobby
   1. QUICK MATCH: join an open public lobby, or open a new one.
   2. FRIENDS: make a private room and share its link.

   A lobby's life
   - The countdown starts when the 2nd player arrives (a start time is
     written to the database). More players can join until it ends.
   - When the countdown ends the lobby is LOCKED (the database rules
     refuse new players) and everyone gets the code at the same moment.
   - Each player's progress is sent a few times per second, so every
     screen shows live lanes. The finishing time is the SERVER's clock.
   - After the race you choose what to do next (another lobby, or the menu).

   Where the data lives (Firebase Realtime Database, see database.rules.json)
     publicLobbies/{id}   anybody who is signed in can list these
     privateLobbies/{id}  only the players inside can read it, and the id is
                          a long random string that only the link contains
       createdAt, snippetId, startAt (set at the 2nd player)
       players/{seat 0-9} = { uid, name, avatar, joinedAt }   (ten seats = ten players)
       progress/{uid}     = { p: 0..1, w: wpm, a: accuracy, doneAt: server time }

   Needs: highlight.js, snippet-tools.js, progress.js, appearance.js,
   firebase-config.js and cloud-sync.js (sign-in and the database).
   ========================================================== */

(function () {
  'use strict';

  const MIN_PLAYERS = 2;
  const MAX_PLAYERS = 10;           // = the number of seats; also enforced by database.rules.json
  const SEATS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

  // Settings you can change. Put a script before race.js that sets
  // window.CODETYPER_RACE = { quickCountdown: 15 } to override one.
  const SETTINGS = Object.assign({
    quickCountdown: 20,             // seconds, public lobbies
    friendsCountdown: 30,           // seconds, private rooms (friends need time to arrive)
    raceLimit: 300                  // seconds: the race ends for everybody after this
  }, window.CODETYPER_RACE || {});

  const JOIN_CUTOFF_MS = 3000;      // do not join a public lobby that starts in under 3 s
  const LOBBY_MAX_AGE_MS = 10 * 60 * 1000;     // older public lobbies are ignored
  const CLEANUP_AGE_MS = 20 * 60 * 1000;       // older public lobbies are deleted
  const PROGRESS_EVERY_MS = 250;
  const MISTAKE_WARN_AT = 10;       // same rules as practice.html
  const MISTAKE_LOCK_AT = 15;

  const $ = (id) => document.getElementById(id);


  /* ==========================================================
     1. STATE
     ========================================================== */

  let db = null;                    // the Realtime Database
  let uid = null;                   // my Google account id
  let serverOffset = 0;             // (server time) - (this computer's time)
  let connected = false;
  let connecting = null;

  let library = null;               // snippets.json
  let pendingRoom = new URLSearchParams(location.search).get('room');

  let busy = false;                 // a join is in progress
  let phase = 'menu';               // 'menu' | 'lobby' | 'race'
  let lobby = null;                 // { root, id, ref, listener, timer, startedHere }
  let latest = null;                // the lobby's last data

  // the race I am typing
  let race = null;

  function serverNow() {
    return Date.now() + serverOffset;
  }


  /* ==========================================================
     2. SMALL HELPERS
     ========================================================== */

  function setNotice(text, isError) {
    const notice = $('race-notice');

    notice.textContent = text || '';
    notice.classList.toggle('error', Boolean(isError));
  }


  function showView(name) {
    phase = name;

    $('race-menu').hidden = name !== 'menu' || !connected;
    $('race-lobby').hidden = name !== 'lobby';
    $('race-game').hidden = name !== 'race';
  }


  function ordinal(n) {
    const rest = n % 100;

    if (rest >= 11 && rest <= 13) return n + 'th';

    return n + (['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  }


  function shortCode(id) {
    return String(id || '').slice(-4).toUpperCase();
  }


  /* Who I am in a race: my profile name and my avatar. */
  function myInfo() {
    const profile = loadProfile();
    let name = String(profile.name || '').trim();

    if (!name || name === 'Anonymous') name = 'Player ' + shortCode(uid);

    const avatar = loadAppearance().avatar;

    return {
      name: name.slice(0, 24),
      avatar: {
        hoodie: String(avatar.hoodie).slice(0, 24),
        background: String(avatar.background).slice(0, 24),
        glow: String(avatar.glow).slice(0, 24),
        accessory: String(avatar.accessory).slice(0, 24)
      }
    };
  }


  function avatarImage(avatar) {
    const image = document.createElement('img');

    image.alt = '';
    image.width = 36;
    image.height = 36;
    image.className = 'race-avatar';

    try {
      image.src = avatarSrcFor(avatar);
    } catch (error) {
      image.src = 'images/avatar-hacker.svg';
    }

    return image;
  }


  /* The players of a lobby, in the order they joined. The database keys them by
     seat; here every player also gets id = their account id (used for progress). */
  function sortedPlayers(data) {
    const seats = (data && data.players) || {};

    return Object.keys(seats)
      .map((seat) => Object.assign({}, seats[seat], { id: seats[seat].uid, seat: seat }))
      .sort((a, b) => (a.joinedAt - b.joinedAt) || (Number(a.seat) - Number(b.seat)));
  }


  function shuffled(list) {
    const copy = list.slice();

    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));

      [copy[i], copy[j]] = [copy[j], copy[i]];
    }

    return copy;
  }


  /* ==========================================================
     3. SNIPPETS
     The lobby stores only an id such as "python-easy-3". Every player
     looks the code up in their own copy of snippets.json.
     ========================================================== */

  /* A random snippet id. language / difficulty may be null (= any).
     Master and Legend snippets are only used when asked for by name. */
  function pickSnippetId(language, difficulty) {
    const pool = [];

    Object.keys(library).forEach((lang) => {
      if (language && lang !== language) return;

      Object.keys(library[lang]).forEach((level) => {
        if (difficulty ? level !== difficulty : level === 'master' || level === 'legend') return;

        library[lang][level].forEach((snippet, index) => {
          pool.push(lang + '-' + level + '-' + index);
        });
      });
    });

    return pool[Math.floor(Math.random() * pool.length)];
  }


  function resolveSnippet(id) {
    const match = /^([a-z]+)-([a-z]+)-(\d+)$/.exec(String(id));

    if (!match) return null;

    const list = library[match[1]] && library[match[1]][match[2]];
    const snippet = list && list[Number(match[3])];

    return snippet
      ? { code: snippet.code, language: match[1], difficulty: match[2], title: snippet.title }
      : null;
  }


  /* ==========================================================
     4. CONNECTING (sign-in state and the database)
     ========================================================== */

  async function connect() {
    db = await CloudSync.getDatabase();
    uid = CloudSync.getUser().uid;

    // Wait for the connection (a wrong databaseURL never connects).
    await new Promise((resolve, reject) => {
      const status = db.ref('.info/connected');
      let finished = false;

      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        status.off('value', onValue);
        reject(new Error('timeout'));
      }, 12000);

      function onValue(snap) {
        if (snap.val() !== true || finished) return;
        finished = true;
        clearTimeout(timer);
        status.off('value', onValue);
        resolve();
      }

      status.on('value', onValue);
    });

    const offset = await db.ref('.info/serverTimeOffset').once('value');

    serverOffset = Number(offset.val()) || 0;
    connected = true;
  }


  function onAuthState(state) {
    const box = $('race-auth');

    if (!CloudSync.isConfigured()) {
      box.hidden = false;
      $('auth-title').textContent = 'Multiplayer is not set up yet';
      $('auth-text').textContent =
        'Races need cloud save (Firebase). See "Cloud save" and "Multiplayer" in README.md.';
      $('auth-button').hidden = true;
      return;
    }

    const signedIn = Boolean(state.user);

    $('auth-button').hidden = false;
    $('auth-title').textContent = pendingRoom ? 'You have been invited to a race' : 'Sign in to race';

    if (state.status === 'loading') {
      box.hidden = true;
      return;
    }

    box.hidden = signedIn;

    // Signed out in the middle of something.
    if (!signedIn) {
      connected = false;
      connecting = null;

      if (lobby) leaveLobby();

      showView('menu');
      return;
    }

    if (connected) return;

    if (!connecting) {
      setNotice('Connecting…');

      connecting = connect()
        .then(() => {
          setNotice('');
          showView('menu');
          refreshMenu();

          if (pendingRoom) joinPrivate(pendingRoom);
        })
        .catch((error) => {
          console.error('Race: could not connect', error);
          connecting = null;
          setNotice(
            'Could not reach the multiplayer database. Make sure Realtime Database is ' +
            'created in Firebase and databaseURL in firebase-config.js is correct.',
            true
          );
        });
    }
  }


  function refreshMenu() {
    const info = myInfo();

    $('race-name-note').textContent =
      'You will race as ' + info.name + '. You can change your name on the Profile page.';
  }


  function setMenuEnabled(enabled) {
    ['quick-btn', 'friends-btn', 'friend-lang', 'friend-diff'].forEach((id) => {
      $(id).disabled = !enabled;
    });
  }


  /* ==========================================================
     5. FINDING AND OPENING LOBBIES
     ========================================================== */

  /* Public lobbies that are still open, best first
     (the fullest one, so lobbies fill up instead of spreading out). */
  async function findPublicLobbies(excludeId) {
    const since = serverNow() - LOBBY_MAX_AGE_MS;
    const snap = await db.ref('publicLobbies').orderByChild('createdAt').startAt(since).once('value');
    const now = serverNow();
    const found = [];

    snap.forEach((child) => {
      const data = child.val();

      if (child.key === excludeId || !data || !data.players) return;

      const taken = Object.keys(data.players);
      const count = taken.length;
      const open = !data.startAt || data.startAt - now > JOIN_CUTOFF_MS;

      if (count >= 1 && count < MAX_PLAYERS && open) {
        found.push({ id: child.key, count: count, createdAt: data.createdAt, taken: taken });
      }
    });

    found.sort((a, b) =>
      (b.count - a.count) || (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : 1)
    );

    return found;
  }


  /* Old public lobbies that nobody cleaned up. The rules only allow this for old ones. */
  async function cleanupOldLobbies() {
    try {
      const snap = await db.ref('publicLobbies').orderByChild('createdAt')
        .endAt(serverNow() - CLEANUP_AGE_MS).limitToFirst(10).once('value');

      snap.forEach((child) => {
        child.ref.remove().catch(() => {});
      });
    } catch (error) {
      // not important
    }
  }


  /* Sits me down in a lobby and returns my seat. `taken` (if known) lists the
     seats that are occupied. The database refuses an occupied seat, a full
     lobby, or a locked one, so we simply try the seats until one is accepted
     (a returning player is also accepted in their own old seat). */
  async function joinNode(root, id, taken) {
    const info = myInfo();
    const busy = taken || [];
    const order = shuffled(SEATS.filter((seat) => !busy.includes(seat)))
      .concat(SEATS.filter((seat) => busy.includes(seat)));
    let lastError = null;

    for (const seat of order) {
      try {
        await db.ref(root + '/' + id + '/players/' + seat).set({
          uid: uid,
          name: info.name,
          avatar: info.avatar,
          joinedAt: firebase.database.ServerValue.TIMESTAMP
        });

        return seat;
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError || new Error('no-seat');
  }


  /* Opens a new lobby with me in seat 0. Returns { id, seat }. */
  async function createLobby(root, snippetId) {
    const info = myInfo();
    const ref = db.ref(root).push();

    await ref.set({
      createdAt: firebase.database.ServerValue.TIMESTAMP,
      snippetId: snippetId,
      players: {
        0: {
          uid: uid,
          name: info.name,
          avatar: info.avatar,
          joinedAt: firebase.database.ServerValue.TIMESTAMP
        }
      }
    });

    return { id: ref.key, seat: '0' };
  }


  async function quickMatch() {
    if (busy || !connected) return;

    busy = true;
    setMenuEnabled(false);
    setNotice('Looking for a lobby…');

    try {
      cleanupOldLobbies();

      const candidates = await findPublicLobbies(null);

      for (const candidate of candidates.slice(0, 5)) {
        try {
          const seat = await joinNode('publicLobbies', candidate.id, candidate.taken);

          enterLobby('publicLobbies', candidate.id, seat);
          return;
        } catch (error) {
          // it filled up or locked a moment ago: try the next one
        }
      }

      const made = await createLobby('publicLobbies', pickSnippetId(null, null));

      enterLobby('publicLobbies', made.id, made.seat);
    } catch (error) {
      console.error('Race: quick match failed', error);
      setNotice('Could not open a lobby. Please try again.', true);
    } finally {
      busy = false;

      if (phase === 'menu') setMenuEnabled(true);
    }
  }


  async function createPrivateRoom() {
    if (busy || !connected) return;

    busy = true;
    setMenuEnabled(false);
    setNotice('Creating your room…');

    try {
      const language = $('friend-lang').value;
      const difficulty = $('friend-diff').value;
      const snippetId = pickSnippetId(
        language === 'any' ? null : language,
        difficulty === 'any' ? null : difficulty
      );

      if (!snippetId) {
        setNotice('There are no snippets for that language and difficulty.', true);
        return;
      }

      const made = await createLobby('privateLobbies', snippetId);

      enterLobby('privateLobbies', made.id, made.seat);
    } catch (error) {
      console.error('Race: could not create a room', error);
      setNotice('Could not create the room. Please try again.', true);
    } finally {
      busy = false;

      if (phase === 'menu') setMenuEnabled(true);
    }
  }


  /* Opening an invitation link. */
  async function joinPrivate(id) {
    pendingRoom = null;

    if (busy) return;

    busy = true;
    setMenuEnabled(false);
    setNotice('Joining the room…');

    try {
      if (!/^[-\w]{10,40}$/.test(id)) throw new Error('bad-link');

      const seat = await joinNode('privateLobbies', id);

      enterLobby('privateLobbies', id, seat);
    } catch (error) {
      console.error('Race: could not join the room', error);
      clearRoomFromAddress();
      setNotice(
        'This room is not available. It may be full, already started, or the link is wrong.',
        true
      );
    } finally {
      busy = false;

      if (phase === 'menu') setMenuEnabled(true);
    }
  }


  function clearRoomFromAddress() {
    if (location.search) history.replaceState(null, '', location.pathname);
  }


  /* ==========================================================
     6. THE LOBBY
     ========================================================== */

  function enterLobby(root, id, seat) {
    const ref = db.ref(root + '/' + id);

    lobby = { root: root, id: id, seat: seat, ref: ref, listener: null, timer: null, lastRebalance: 0, lastStartTry: 0 };
    latest = null;

    // Closing the tab before the race removes me from the lobby.
    ref.child('players/' + seat).onDisconnect().remove();

    lobby.listener = ref.on('value', onLobbyData, onLobbyError);
    lobby.timer = setInterval(tick, 100);

    if (root === 'privateLobbies') {
      history.replaceState(null, '', location.pathname + '?room=' + encodeURIComponent(id));
    }

    setNotice('');
    renderLobbyStatic();
    showView('lobby');
  }


  /* Stops listening to the lobby I am in. Returns it (to clean up after). */
  function detachLobby() {
    const old = lobby;

    if (!old) return null;

    clearInterval(old.timer);
    old.ref.off('value', old.listener);

    lobby = null;
    latest = null;
    stopRace();

    return old;
  }


  /* Takes me out of a lobby, and deletes the lobby if I was the last one. */
  async function cleanupLobby(old) {
    if (!old) return;

    try {
      old.ref.child('players/' + old.seat).onDisconnect().cancel();
      await old.ref.child('progress/' + uid).remove();
      await old.ref.child('players/' + old.seat).remove();

      const left = await old.ref.child('players').once('value');

      if (!left.exists()) await old.ref.remove();
    } catch (error) {
      // the rules decide; leftovers are cleaned up later
    }
  }


  async function leaveLobby() {
    const old = detachLobby();

    if (old && old.root === 'privateLobbies') clearRoomFromAddress();

    showView('menu');
    setMenuEnabled(true);
    refreshMenu();

    await cleanupLobby(old);
  }


  function closedByOthers(message) {
    const old = detachLobby();

    if (old && old.root === 'privateLobbies') clearRoomFromAddress();

    showView('menu');
    setMenuEnabled(true);
    setNotice(message, true);
  }


  function onLobbyError(error) {
    if (!lobby) return;

    console.error('Race: lobby error', error);
    closedByOthers('The lobby is no longer available.');
  }


  /* The lobby's data changed (a player joined or left, progress moved...). */
  function onLobbyData(snap) {
    if (!lobby) return;

    const data = snap.val();
    const me = data && data.players ? sortedPlayers(data).find((player) => player.id === uid) : null;

    if (!me) {
      closedByOthers('The lobby was closed.');
      return;
    }

    lobby.seat = me.seat;
    latest = data;

    const count = Object.keys(data.players).length;

    // Whoever notices first starts the countdown (the database lets only one succeed).
    if (!data.startAt && count >= MIN_PLAYERS && Date.now() - lobby.lastStartTry > 1500) {
      lobby.lastStartTry = Date.now();
      startCountdown();
    }

    // Players left before it ended: cancel.
    if (data.startAt && count < MIN_PLAYERS && data.startAt > serverNow()) {
      lobby.ref.child('startAt').remove().catch(() => {});
    }

    if (phase === 'lobby') renderLobbyStatic();
    if (phase === 'race') renderRaceData();
  }


  function startCountdown() {
    const seconds = lobby.root === 'privateLobbies'
      ? SETTINGS.friendsCountdown
      : SETTINGS.quickCountdown;

    lobby.ref.child('startAt').transaction(
      (current) => current === null ? serverNow() + seconds * 1000 : undefined,
      () => {},
      false
    ).catch(() => {});      // someone else started it first, or the rules said no
  }


  /* Every 100 ms: the countdown, the race clock, and (rarely) rebalancing. */
  function tick() {
    if (!lobby || !latest) return;

    const now = serverNow();

    if (phase === 'lobby') {
      if (latest.startAt && now >= latest.startAt) {
        beginRace();
        return;
      }

      renderCountdown(now);
      maybeRebalance();
    } else if (phase === 'race') {
      updateRaceClock(now);
      checkRaceEnd(now);
    }
  }


  /* Two players can open a public lobby at the same moment and end up
     alone in separate ones. A lonely player in the NEWER lobby moves to the
     older one (never the other way round, so they cannot swap). */
  let rebalancing = false;

  async function maybeRebalance() {
    if (rebalancing || lobby.root !== 'publicLobbies' || latest.startAt) return;
    if (Object.keys(latest.players).length !== 1) return;
    if (Date.now() - lobby.lastRebalance < 3000) return;

    lobby.lastRebalance = Date.now();
    rebalancing = true;

    const here = lobby;

    try {
      const older = (await findPublicLobbies(here.id)).filter((other) =>
        other.createdAt < latest.createdAt ||
        (other.createdAt === latest.createdAt && other.id < here.id)
      );

      for (const other of older.slice(0, 3)) {
        if (lobby !== here) return;

        let seat;

        try {
          seat = await joinNode('publicLobbies', other.id, other.taken);
        } catch (error) {
          continue;
        }

        const old = detachLobby();

        enterLobby('publicLobbies', other.id, seat);
        cleanupLobby(old);
        return;
      }
    } catch (error) {
      // try again later
    } finally {
      rebalancing = false;
    }
  }


  /* ---------- drawing the lobby ---------- */

  function snippetBadges(snippetId) {
    const match = /^([a-z]+)-([a-z]+)-(\d+)$/.exec(String(snippetId));
    const box = $('lobby-badges');

    box.innerHTML = '';

    if (!match) return;

    box.append(
      makeElement('span', 'badge badge-lang', LANGUAGE_NAMES[match[1]] || match[1]),
      makeElement('span', 'badge badge-' + match[2], difficultyLabel(match[2]))
    );
  }


  /* Players, badges and invitation. (The countdown has its own function.) */
  function renderLobbyStatic() {
    const isPrivate = lobby.root === 'privateLobbies';

    $('lobby-title').textContent = isPrivate ? 'Private room' : 'Quick match lobby';
    $('invite-box').hidden = !isPrivate;

    if (isPrivate) {
      $('invite-link').value = location.origin + location.pathname + '?room=' + encodeURIComponent(lobby.id);
      $('invite-share').hidden = typeof navigator.share !== 'function';
    }

    if (!latest) return;

    snippetBadges(latest.snippetId);

    const players = sortedPlayers(latest);
    const slots = $('lobby-slots');

    $('lobby-count').textContent = players.length + ' / ' + MAX_PLAYERS + ' players';
    slots.innerHTML = '';

    for (let i = 0; i < MAX_PLAYERS; i++) {
      const slot = document.createElement('li');
      const player = players[i];

      if (player) {
        slot.className = 'race-slot' + (player.id === uid ? ' me' : '');
        slot.append(avatarImage(player.avatar), makeElement('span', 'race-slot-name', player.name));

        if (player.id === uid) slot.appendChild(makeElement('span', 'race-slot-tag', 'you'));
      } else {
        slot.className = 'race-slot empty';
        slot.appendChild(makeElement('span', 'race-slot-name', 'Waiting…'));
      }

      slots.appendChild(slot);
    }

    renderCountdown(serverNow());
  }


  function renderCountdown(now) {
    if (!latest) return;

    const count = Object.keys(latest.players).length;
    const big = $('lobby-big');
    const small = $('lobby-small');

    if (latest.startAt && count >= MIN_PLAYERS) {
      const seconds = Math.max(0, Math.ceil((latest.startAt - now) / 1000));

      big.textContent = String(seconds);
      big.classList.toggle('urgent', seconds <= 3);
      small.textContent = seconds > 0
        ? 'Race starts in ' + seconds + (seconds === 1 ? ' second' : ' seconds') + '. More players can still join.'
        : 'Go!';
    } else {
      big.textContent = '…';
      big.classList.remove('urgent');
      small.textContent = lobby.root === 'privateLobbies'
        ? 'Waiting for your friends. The countdown starts when a second player joins.'
        : 'Waiting for another player. The countdown starts when a second player joins.';
    }
  }


  /* ==========================================================
     7. THE RACE: THE TYPING ENGINE
     Works like practice.html: a wrong letter still moves forward, you fix it
     with Backspace, and you only finish when everything is correct.
     ========================================================== */

  const display = $('race-display');
  const overlay = $('race-overlay');
  const mistakeAlert = $('race-mistake');
  const caret = document.createElement('span');

  caret.className = 'typing-caret';


  function beginRace() {
    const snippet = resolveSnippet(latest.snippetId);

    if (!snippet) {
      leaveLobby().then(() => {
        setNotice('This race uses a snippet that is not in your snippets.json. Please refresh the page.', true);
      });
      return;
    }

    // From now on I stay in the lobby even if I disconnect, so my result is kept.
    lobby.ref.child('players/' + lobby.seat).onDisconnect().cancel();

    race = {
      snippet: snippet,
      startAt: latest.startAt,
      target: snippet.code,
      spans: [],
      position: 0,
      typedResults: [],        // true / false / 'auto' for every letter passed
      correctCount: 0,
      totalKeys: 0,
      correctKeys: 0,
      errorCount: 0,
      finished: false,         // I am done (or time ran out)
      over: false,             // the race is over for everybody
      finishElapsed: 0,
      autoIndent: localStorage.getItem('autoIndent') !== 'off',
      lastSent: 0,
      sendTimer: null,
      flagged: null,
      lanes: {}
    };

    buildDisplay();
    buildLanes();

    $('race-results').hidden = true;
    mistakeAlert.classList.remove('show', 'locked');

    showView('race');
    display.focus();
    updateRaceClock(serverNow());
    renderRaceData();
  }


  function stopRace() {
    if (race && race.sendTimer) clearTimeout(race.sendTimer);

    race = null;
  }


  function buildDisplay() {
    const types = tokenize(race.target, race.snippet.language);

    display.innerHTML = '';
    display.scrollLeft = 0;
    display.scrollTop = 0;

    race.spans = [...race.target].map((char, index) => {
      const span = document.createElement('span');

      if (char === '\n') {
        const marker = document.createElement('span');

        marker.className = 'enter-marker';
        marker.setAttribute('aria-hidden', 'true');
        marker.textContent = '↵';
        span.append(marker, document.createTextNode(char));
      } else {
        span.textContent = char;
      }

      span.className = 'pending';

      if (types[index]) span.dataset.t = types[index];

      display.appendChild(span);

      return span;
    });

    updateCaret();
  }


  function updateCaret() {
    if (caret.parentNode) caret.remove();

    if (race.position < race.spans.length) {
      race.spans[race.position].before(caret);
    } else if (race.spans.length > 0) {
      race.spans[race.spans.length - 1].after(caret);
    }

    // keep the caret in view inside the code box
    const lineHeight = parseFloat(getComputedStyle(display).lineHeight) || 30;
    const x = caret.offsetLeft;
    const y = caret.offsetTop;

    if (x < display.scrollLeft + 60) {
      display.scrollLeft = Math.max(0, x - 60);
    } else if (x > display.scrollLeft + display.clientWidth - 60) {
      display.scrollLeft = x - display.clientWidth + 60;
    }

    if (y < display.scrollTop + lineHeight * 2.5) {
      display.scrollTop = Math.max(0, y - lineHeight * 2.5);
    } else if (y > display.scrollTop + display.clientHeight - lineHeight * 2.5) {
      display.scrollTop = y - display.clientHeight + lineHeight * 2.5;
    }
  }


  function lettersSinceMistake() {
    const firstWrong = race.typedResults.indexOf(false);

    return firstWrong === -1 ? 0 : race.position - firstWrong - 1;
  }


  function updateMistakeGuard() {
    if (race.flagged) {
      race.flagged.classList.remove('mistake-flag');
      race.flagged = null;
    }

    const since = lettersSinceMistake();

    if (race.finished || since < MISTAKE_WARN_AT) {
      mistakeAlert.classList.remove('show', 'locked');
      return;
    }

    race.flagged = race.spans[race.typedResults.indexOf(false)];
    race.flagged.classList.add('mistake-flag');

    const locked = since >= MISTAKE_LOCK_AT;

    mistakeAlert.textContent = locked
      ? 'Typing is locked. Press Backspace and fix the mistake to continue.'
      : 'You made a mistake ' + since + ' letters ago. Press Backspace and correct it, or you can\'t finish.';

    mistakeAlert.classList.add('show');
    mistakeAlert.classList.toggle('locked', locked);
  }


  /* Letters that are right at this moment (what the progress lane shows). */
  function passedCount() {
    return race.typedResults.filter((result) => result !== false).length;
  }


  function elapsedSeconds(now) {
    return race.finished && race.finishElapsed
      ? race.finishElapsed
      : Math.max(0, (now - race.startAt) / 1000);
  }


  function liveWpm(now) {
    // Never divide by less than one second, so the first letters do not spike.
    const minutes = Math.max(elapsedSeconds(now), 1) / 60;

    return Math.round((race.correctCount / 5) / minutes);
  }


  function accuracy() {
    return race.totalKeys ? Math.round((race.correctKeys / race.totalKeys) * 100) : 100;
  }


  function updateRaceClock(now) {
    if (!race) return;

    $('r-time').textContent = elapsedSeconds(now).toFixed(1) + 's';
    $('r-wpm').textContent = race.correctCount ? liveWpm(now) : 0;
    $('r-acc').textContent = accuracy() + '%';
    $('r-err').textContent = race.errorCount;
  }


  function typeCharacter(char) {
    if (!race || race.finished || race.position >= race.spans.length) return;
    if (lettersSinceMistake() >= MISTAKE_LOCK_AT) {
      updateMistakeGuard();
      return;
    }

    const span = race.spans[race.position];
    const isCorrect = char === race.target[race.position];

    race.typedResults.push(isCorrect);
    race.totalKeys++;

    if (isCorrect) {
      span.className = 'correct';
      race.correctCount++;
      race.correctKeys++;
    } else {
      span.className = 'incorrect';
      race.errorCount++;
    }

    race.position++;

    // After a correct Enter, skip the next line's indentation (if the setting is on).
    if (isCorrect && char === '\n' && race.autoIndent) {
      while (
        race.position < race.spans.length &&
        (race.target[race.position] === ' ' || race.target[race.position] === '\t')
      ) {
        race.spans[race.position].className = 'correct';
        race.typedResults.push('auto');
        race.position++;
      }
    }

    if (race.position < race.spans.length) race.spans[race.position].className = 'pending';

    updateCaret();

    if (race.position >= race.spans.length && !race.typedResults.includes(false)) {
      finishMine();
      return;
    }

    updateMistakeGuard();
    updateRaceClock(serverNow());
    queueProgress();
  }


  function backspace() {
    if (!race || race.finished || race.position === 0) return;

    // Remove auto-indented spaces first, then the letter before them.
    while (race.position > 0 && race.typedResults[race.typedResults.length - 1] === 'auto') {
      race.typedResults.pop();
      race.position--;
      race.spans[race.position].className = 'pending';
    }

    const wasCorrect = race.typedResults.pop();

    if (wasCorrect) race.correctCount--;

    race.position--;
    race.spans[race.position].className = 'pending';

    updateCaret();
    updateMistakeGuard();
    updateRaceClock(serverNow());
    queueProgress();
  }


  display.addEventListener('keydown', (event) => {
    if (!race || race.finished) return;

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === 'Tab') {
      event.preventDefault();

      for (let i = 0; i < 4 && race && !race.finished; i++) typeCharacter(' ');
      return;
    }

    if (event.key === 'Backspace') {
      event.preventDefault();
      backspace();
      return;
    }

    const char = event.key === 'Enter' ? '\n' : event.key;

    if (char.length !== 1) return;

    event.preventDefault();
    typeCharacter(char);
  });

  display.addEventListener('focus', () => overlay.classList.remove('show'));
  display.addEventListener('blur', () => {
    if (race && !race.finished) overlay.classList.add('show');
  });
  display.addEventListener('click', () => display.focus());
  overlay.addEventListener('click', () => display.focus());


  /* ---------- sending my progress ---------- */

  function queueProgress() {
    if (race.sendTimer || race.finished) return;

    const wait = Math.max(0, race.lastSent + PROGRESS_EVERY_MS - Date.now());

    race.sendTimer = setTimeout(() => {
      race.sendTimer = null;
      race.lastSent = Date.now();
      writeProgress(false);
    }, wait);
  }


  function writeProgress(done) {
    if (!lobby || !race) return;

    const data = {
      p: Math.round((passedCount() / race.spans.length) * 1000) / 1000,
      w: Math.min(500, liveWpm(serverNow())),
      a: accuracy()
    };

    // The finishing time is stamped by the SERVER, so nobody can claim a fake one.
    if (done) data.doneAt = firebase.database.ServerValue.TIMESTAMP;

    lobby.ref.child('progress/' + uid).set(data).catch(() => {});
  }


  function finishMine() {
    race.finished = true;
    race.finishElapsed = Math.max(0, (serverNow() - race.startAt) / 1000);

    if (race.sendTimer) {
      clearTimeout(race.sendTimer);
      race.sendTimer = null;
    }

    mistakeAlert.classList.remove('show', 'locked');
    updateRaceClock(serverNow());
    writeProgress(true);
    renderResults();
  }


  /* ==========================================================
     8. THE RACE: LANES AND RESULTS
     ========================================================== */

  /* Everybody, ranked: finished players by finishing time, then the rest by progress. */
  function standings() {
    const progress = (latest && latest.progress) || {};
    const entries = sortedPlayers(latest).map((player) =>
      Object.assign({}, player, progress[player.id] || {})
    );

    const done = entries.filter((e) => e.doneAt)
      .sort((a, b) => (a.doneAt - b.doneAt) || (a.id < b.id ? -1 : 1));

    const running = entries.filter((e) => !e.doneAt)
      .sort((a, b) => ((b.p || 0) - (a.p || 0)) || (a.id < b.id ? -1 : 1));

    done.forEach((entry, index) => { entry.place = index + 1; });

    return done.concat(running);
  }


  function buildLanes() {
    const list = $('race-lanes');

    list.innerHTML = '';
    race.lanes = {};

    sortedPlayers(latest).forEach((player) => {
      const lane = document.createElement('li');
      const track = makeElement('div', 'race-track');
      const fill = makeElement('div', 'race-fill');
      const label = makeElement('div', 'race-lane-info');
      const name = makeElement('span', 'race-lane-name', player.name + (player.id === uid ? ' (you)' : ''));
      const stat = makeElement('span', 'race-lane-stat', '');

      lane.className = 'race-lane' + (player.id === uid ? ' me' : '');
      track.appendChild(fill);
      label.append(name, stat);
      lane.append(avatarImage(player.avatar), makeElement('div', 'race-lane-body'));
      lane.lastChild.append(label, track);

      list.appendChild(lane);
      race.lanes[player.id] = { lane: lane, fill: fill, stat: stat };
    });
  }


  function renderRaceData() {
    if (!race || !latest) return;

    standings().forEach((entry) => {
      const parts = race.lanes[entry.id];

      if (!parts) return;

      const percent = Math.round((entry.doneAt ? 1 : (entry.p || 0)) * 100);

      parts.fill.style.width = percent + '%';
      parts.lane.classList.toggle('done', Boolean(entry.doneAt));
      parts.stat.textContent = entry.doneAt
        ? ordinal(entry.place) + ' · ' + (entry.w || 0) + ' WPM'
        : (entry.w ? entry.w + ' WPM' : '');
    });

    if (race.finished || race.over) renderResults();
  }


  /* The race is over for everybody: all finished, or the time limit. */
  function checkRaceEnd(now) {
    if (race.over) return;

    const entries = standings();
    const everyoneDone = entries.length > 0 && entries.every((entry) => entry.doneAt);
    const timeUp = now > race.startAt + SETTINGS.raceLimit * 1000;

    if (!everyoneDone && !timeUp) return;

    race.over = true;

    if (!race.finished) {
      race.finished = true;
      race.finishElapsed = SETTINGS.raceLimit;
      mistakeAlert.classList.remove('show', 'locked');
    }

    overlay.classList.remove('show');
    renderResults();
  }


  function renderResults() {
    if (!race || !latest) return;

    const entries = standings();
    const mine = entries.find((entry) => entry.id === uid);
    const box = $('race-results');

    box.hidden = false;

    if (mine && mine.doneAt) {
      $('results-title').textContent = 'You finished ' + ordinal(mine.place) + '!';
      $('results-sub').textContent =
        (mine.w || 0) + ' WPM · ' + (mine.a || 0) + '% accuracy · ' +
        ((mine.doneAt - race.startAt) / 1000).toFixed(1) + ' s' +
        (race.over ? '' : ' · waiting for the others…');
    } else if (race.over) {
      $('results-title').textContent = "Time's up";
      $('results-sub').textContent = 'You did not finish the snippet in time.';
    } else {
      $('results-title').textContent = 'Finished!';
      $('results-sub').textContent = 'Confirming your time…';
    }

    const list = $('results-list');

    list.innerHTML = '';

    entries.forEach((entry) => {
      const row = document.createElement('li');

      row.className = 'race-standing' + (entry.id === uid ? ' me' : '');

      row.append(
        makeElement('span', 'race-place', entry.doneAt ? ordinal(entry.place) : (race.over ? 'DNF' : '…')),
        avatarImage(entry.avatar),
        makeElement('span', 'race-standing-name', entry.name + (entry.id === uid ? ' (you)' : '')),
        makeElement(
          'span',
          'race-standing-stats',
          entry.doneAt
            ? (entry.w || 0) + ' WPM · ' + (entry.a || 0) + '% · ' + ((entry.doneAt - race.startAt) / 1000).toFixed(1) + ' s'
            : Math.round((entry.p || 0) * 100) + '%'
        )
      );

      list.appendChild(row);
    });
  }


  /* ==========================================================
     9. BUTTONS AND START
     ========================================================== */

  $('quick-btn').addEventListener('click', quickMatch);
  $('friends-btn').addEventListener('click', createPrivateRoom);
  $('lobby-leave').addEventListener('click', leaveLobby);
  $('menu-btn').addEventListener('click', leaveLobby);

  // "Find another match": leave this lobby, then look for a new one.
  $('again-btn').addEventListener('click', () => {
    const old = detachLobby();

    if (old && old.root === 'privateLobbies') clearRoomFromAddress();

    showView('menu');
    cleanupLobby(old);       // in the background
    quickMatch();
  });

  $('auth-button').addEventListener('click', () => CloudSync.signIn());

  $('invite-copy').addEventListener('click', async () => {
    const button = $('invite-copy');

    try {
      await navigator.clipboard.writeText($('invite-link').value);
      button.textContent = 'Copied!';
    } catch (error) {
      $('invite-link').select();
      button.textContent = 'Press Ctrl+C';
    }

    setTimeout(() => { button.textContent = 'Copy link'; }, 1800);
  });

  $('invite-share').addEventListener('click', () => {
    navigator.share({
      title: 'CodeTyper race',
      text: 'Race me on CodeTyper!',
      url: $('invite-link').value
    }).catch(() => {});
  });

  // Never reload this page in the middle of a race (cloud save asks first).
  window.cloudSyncCanReload = () => false;


  async function init() {
    setMenuEnabled(false);

    try {
      library = await fetchSnippetLibrary();
    } catch (error) {
      setNotice('Could not load snippets.json.', true);
      return;
    }

    if (typeof CloudSync === 'undefined') {
      $('race-auth').hidden = false;
      $('auth-title').textContent = 'Multiplayer is not available';
      $('auth-text').textContent = 'cloud-sync.js is missing.';
      $('auth-button').hidden = true;
      return;
    }

    CloudSync.subscribe(onAuthState);
    CloudSync.preload();
    setMenuEnabled(true);
  }

  init();
})();