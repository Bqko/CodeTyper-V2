/* ==========================================================
   CUSTOM SNIPPETS (shared by my-snippets.html, practice.html
   and profile.html)

   A player can add their OWN snippets. They are saved in this
   browser only (localStorage), so nobody else ever sees them and
   they are never mixed into snippets.json. They are part of the
   backup code (progress.js), so they move with the player.

   A custom snippet gives no XP, no records and no achievements
   (practice.html checks the `custom` flag), so it cannot be used
   to farm XP with a one-line snippet.
   ========================================================== */

const CUSTOM_KEY = 'customSnippets';

const MAX_CUSTOM_SNIPPETS = 50;    // how many a player can save
const MAX_CUSTOM_CODE = 2000;      // characters in one snippet
const MAX_CUSTOM_LINES = 40;       // lines in one snippet
const MIN_CUSTOM_CODE = 5;         // characters (so it is worth typing)
const MAX_CUSTOM_TITLE = 40;

const CUSTOM_LANGUAGES = ['javascript', 'python', 'java', 'sql'];
const CUSTOM_DIFFICULTIES = ['easy', 'medium', 'hard', 'master', 'legend'];
const CUSTOM_ID_PATTERN = /^my-\d+$/;   // e.g. "my-3"


/* Cleans pasted code so it can be typed: same line breaks everywhere,
   tabs become 4 spaces, no invisible characters, no spaces at the end
   of a line, no empty lines at the start or the end. Indentation at the
   start of a line is kept exactly as written. */
function cleanCustomCode(text) {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\u2028\u2029\uFEFF]/g, '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}


/* Checks and cleans what the player entered.
   Returns { ok: true, value: { title, language, difficulty, code } }
   or { ok: false, message }. */
function validateCustomSnippet(input) {
  const source = input && typeof input === 'object' ? input : {};

  const title = typeof source.title === 'string'
    ? source.title.replace(/\s+/g, ' ').trim().slice(0, MAX_CUSTOM_TITLE).trim()
    : '';

  if (!title) return { ok: false, message: 'Give your snippet a title.' };

  if (!CUSTOM_LANGUAGES.includes(source.language)) {
    return { ok: false, message: 'Choose a language.' };
  }

  if (!CUSTOM_DIFFICULTIES.includes(source.difficulty)) {
    return { ok: false, message: 'Choose a difficulty.' };
  }

  const code = typeof source.code === 'string' ? cleanCustomCode(source.code) : '';

  if (code.length < MIN_CUSTOM_CODE) {
    return { ok: false, message: 'Write some code to type (at least ' + MIN_CUSTOM_CODE + ' characters).' };
  }

  if (code.length > MAX_CUSTOM_CODE) {
    return { ok: false, message: 'That is too long. The limit is ' + MAX_CUSTOM_CODE + ' characters.' };
  }

  if (code.split('\n').length > MAX_CUSTOM_LINES) {
    return { ok: false, message: 'That is too long. The limit is ' + MAX_CUSTOM_LINES + ' lines.' };
  }

  return {
    ok: true,
    value: { title: title, language: source.language, difficulty: source.difficulty, code: code }
  };
}


/* Rebuilds saved data into { next, items } with only valid snippets, so a
   damaged or edited save (or a backup code) can never break a page.
   `next` is the number the next new snippet gets; it only goes up, so the
   id of a deleted snippet is never used again. */
function sanitizeCustomSnippets(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(source.items) ? source.items : [];
  const items = [];
  const seen = {};
  let highest = 0;

  list.forEach((entry) => {
    if (items.length >= MAX_CUSTOM_SNIPPETS || !entry || typeof entry !== 'object') return;
    if (typeof entry.id !== 'string' || !CUSTOM_ID_PATTERN.test(entry.id) || seen[entry.id]) return;

    const checked = validateCustomSnippet(entry);

    if (!checked.ok) return;

    seen[entry.id] = true;
    highest = Math.max(highest, Number(entry.id.slice(3)));
    items.push({ id: entry.id, ...checked.value });
  });

  const next = Number.isFinite(source.next) && source.next > highest
    ? Math.min(Math.floor(source.next), 1e9)
    : highest + 1;

  return { next: next, items: items };
}


function loadCustomData() {
  try {
    return sanitizeCustomSnippets(JSON.parse(localStorage.getItem(CUSTOM_KEY)));
  } catch (error) {
    return { next: 1, items: [] };
  }
}


/* Returns false if the browser blocked the save (or storage is full). */
function saveCustomData(data) {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(data));
    return true;
  } catch (error) {
    return false;
  }
}


/* All of this player's snippets: [ { id, title, language, difficulty, code } ] */
function loadCustomSnippets() {
  return loadCustomData().items;
}


/* One snippet by its id ("my-3"), or null. */
function getCustomSnippet(id) {
  return loadCustomData().items.find((item) => item.id === id) || null;
}


/* Adds a snippet. Returns { ok: true, snippet } or { ok: false, message }. */
function addCustomSnippet(input) {
  const checked = validateCustomSnippet(input);

  if (!checked.ok) return checked;

  const data = loadCustomData();

  if (data.items.length >= MAX_CUSTOM_SNIPPETS) {
    return {
      ok: false,
      message: 'You can save up to ' + MAX_CUSTOM_SNIPPETS + ' snippets. Delete one first.'
    };
  }

  const snippet = { id: 'my-' + data.next, ...checked.value };

  data.next += 1;
  data.items.push(snippet);

  if (!saveCustomData(data)) {
    return { ok: false, message: 'Could not save: this browser blocked storage or it is full.' };
  }

  return { ok: true, snippet: snippet };
}


/* Changes a snippet (its id stays the same). Same result as addCustomSnippet. */
function updateCustomSnippet(id, input) {
  const checked = validateCustomSnippet(input);

  if (!checked.ok) return checked;

  const data = loadCustomData();
  const index = data.items.findIndex((item) => item.id === id);

  if (index === -1) return { ok: false, message: 'That snippet no longer exists.' };

  data.items[index] = { id: id, ...checked.value };

  if (!saveCustomData(data)) {
    return { ok: false, message: 'Could not save: this browser blocked storage or it is full.' };
  }

  return { ok: true, snippet: data.items[index] };
}


/* Deletes a snippet. Returns true if it was removed. */
function deleteCustomSnippet(id) {
  const data = loadCustomData();
  const kept = data.items.filter((item) => item.id !== id);

  if (kept.length === data.items.length) return false;

  data.items = kept;

  return saveCustomData(data);
}