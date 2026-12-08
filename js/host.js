// Host screen. The host's browser is the referee: it keeps the hidden answers,
// runs the timers, scores every answer and moves the game from step to step.
// Players' phones only send picks and answers (see play.js).
import {
  db, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where,
  onSnapshot, writeBatch, increment, arrayUnion, serverTimestamp,
} from "./firebase.js";
import {
  h, requireUser, startTimers, timerBar, toast, leaderboardView, teamTotalsView,
  avatar, boardGrid, optionGrid, ordinal, plain, icon, badge, signed, promptClass,
  store, stayConnected, loadWatchdog, setLive,
  animatedLeaderboard, displayScores, countUp, signedFormat, stagger, confetti, once, cardVisual,
  applyPalette, themeColor, PALETTES, showScreen,
} from "./common.js";
import { BANK } from "./questions.js";
import { findCard, warmImage, withTimeout } from "./cards.js";
import { catalog, selectedCategories, buildDeck, DEFAULT_CATEGORIES } from "./categories.js";
import { artPicture } from "./artwork.js";
import {
  DEFAULT_SETTINGS, TEAMS, WILDCARDS, WHEEL, FINAL_SECONDS, TIEBREAK_SECONDS, SPIN_MS, ANSWER_GRACE_MS, AWAY_AFTER,
  buildBoard, finalsOf, MIN_COLUMNS, MAX_COLUMNS, tiebreakersOf, optionsFor, scoreCorrect, resolveWild, rankPlayers, makeRoomCode, shuffle,
  clampWager, smallestTeam, targetsFor, questionEffects, boardSize, wildcardCountOf, enabledWildTypes,
} from "./game.js";

const app = document.getElementById("app");

// If nothing loads after a few seconds, reconnect, then reload.
const loaded = loadWatchdog();

// Stop drawing (and, on the host, stop running the game) if another tab switches accounts.
let frozen = false;
document.addEventListener("tt-account-switched", () => { frozen = true; });

let me = null;
let code = "";
let roomRef = null;
let privRef = null;
let room = null;            // live copy of rooms/{code}
let starting = false;       // true while this game's generated columns are being built
let secret = null;          // hidden contents + answers: rooms/{code}/private/host (host-only)
let players = new Map();    // id -> player doc
let answers = new Map();    // uid -> answer doc for the active round
let answersRound = null;
let answersUnsub = null;
let busy = false;
let closeTimer = null;
let allAnsweredTimer = null;
let spinTimer = null;
let lastKey = "";
let fixingPlayers = false;
let playersConfirmed = false; // player list came from the server, not the saved copy

const playerRef = (uid) => doc(db, "rooms", code, "players", uid);
const playerList = () => [...players.values()];
const ms = (t) => (t && typeof t.toMillis === "function" ? t.toMillis() : typeof t === "number" ? t : null);
const teamMode = () => room?.settings?.mode === "teams";

// ---------- Start up ----------
requireUser(async (user) => {
  me = user;
  try {
    const params = new URLSearchParams(location.search);
    code = (params.get("room") || "").toUpperCase();
    // Opening host.html again (without ?new) returns to the room you were running,
    // unless that game already finished.
    const remembered = store.get("tt-host-room", null);
    if (!code && !params.has("new") && remembered?.code) code = remembered.code;
    if (code) {
      const snap = await getDoc(doc(db, "rooms", code));
      const ok = snap.exists() && snap.data().hostUid === me.uid;
      const finished = ok && snap.data().status === "podium" && !params.get("room");
      if (!ok || finished) code = "";
    }
    if (!code) {
      code = await createRoom();
    }
    history.replaceState(null, "", `?room=${code}`);
    store.set("tt-host-room", { code, at: Date.now() });
    roomRef = doc(db, "rooms", code);
    privRef = doc(db, "rooms", code, "private", "host");
    const priv = await getDoc(privRef);
    secret = priv.exists() ? priv.data() : null;
    subscribe();
  } catch (e) {
    console.error(e);
    fatal("Couldn’t open a room. Make sure the Firestore rules are published, then refresh.");
  }
});

async function createRoom() {
  for (let i = 0; i < 8; i++) {
    const c = makeRoomCode();
    const ref = doc(db, "rooms", c);
    if ((await getDoc(ref)).exists()) continue;
    await setDoc(ref, { hostUid: me.uid, status: "lobby", settings: { ...DEFAULT_SETTINGS }, game: 0, createdAt: serverTimestamp() });
    return c;
  }
  throw new Error("Couldn’t find a free room code");
}

function subscribe() {
  // Back on screen or back online: reconnect, then catch up on anything overdue
  // (a question whose time ran out while this tab was hidden closes right away).
  stayConnected(() => {
    if (!room) return;
    scheduleAutoClose();
    resumeSpin();
    checkAllAnswered();
    lastKey = "";
    render();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && room && !["lobby", "podium"].includes(room.status)) {
      toast("Keep this tab on screen while playing. It runs the game’s timers.");
    }
  });

  onSnapshot(roomRef, { includeMetadataChanges: true }, (snap) => {
    setLive(!snap.metadata.fromCache);
    if (snap.metadata.fromCache && !snap.exists()) return; // not confirmed by the server yet
    loaded();
    if (!snap.exists()) return fatal("This room was deleted.");
    room = snap.data({ serverTimestamps: "estimate" });
    syncAnswers();
    scheduleAutoClose();
    resumeSpin();
    fixPlayers();
    render();
  }, (e) => { console.error(e); fatal("Lost access to the room. Check the Firestore rules."); });

  onSnapshot(collection(db, "rooms", code, "players"), { includeMetadataChanges: true }, (snap) => {
    playersConfirmed = !snap.metadata.fromCache;
    players = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    renderPlayersModal();
    fixPlayers();
    checkAllAnswered();
    render();
  });

  // Picks, targets and spins sent by players' phones.
  onSnapshot(collection(db, "rooms", code, "actions"), (snap) => {
    snap.docChanges().forEach((ch) => { if (ch.type === "added") handleAction(ch.doc); });
  });

  startTimers();
}

// ---------- Answers ----------
function activeRound() {
  if (!room) return null;
  switch (room.status) {
    case "question": return room.current?.round || null;
    case "final-wager": return `g${room.game}w`;
    case "final-question": return `g${room.game}f`;
    case "tiebreak": return room.tiebreak?.round || null;
    default: return null;
  }
}

function syncAnswers() {
  const r = activeRound();
  if (!r || r === answersRound) return;
  answersUnsub?.();
  answers = new Map();
  answersRound = r;
  answersUnsub = onSnapshot(query(collection(db, "rooms", code, "answers"), where("round", "==", r)), (snap) => {
    answers = new Map(snap.docs.map((d) => [d.data().uid, d.data()]));
    patchCounts();
    checkAllAnswered();
  });
}

// Players the game waits for. Away players aren't waited on (they can still answer).
function expectedAnswerers() {
  if (room?.status === "tiebreak") return (room.tiebreak?.uids || []).filter((id) => players.has(id));
  const off = disabledUid();
  return playerList().filter((p) => !p.away && p.id !== off).map((p) => p.id);
}

/** The wildcard played on the current question's card, if it changes the question. */
function questionWild(r = room) {
  const w = r?.wild;
  const c = r?.current;
  return w && c?.afterWild && w.cellId === c.cellId && w.stage === "done" && WILDCARDS[w.type]?.during ? w : null;
}
/** The player Disable shut out of the current question, if any. */
function disabledUid(r = room) {
  const w = questionWild(r);
  return w?.type === "disable" && w.target ? w.target : null;
}
const isActive = (id) => players.has(id) && !players.get(id).away;

function patchCounts() {
  const el = document.getElementById("answer-count");
  if (!el || !room) return;
  const exp = expectedAnswerers();
  const done = exp.filter((id) => answers.has(id)).length;
  const awayCount = room.status === "tiebreak" ? 0 : playerList().filter((p) => p.away).length;
  const text = (room.status === "final-wager" ? `${done} / ${exp.length} wagers locked in` : `${done} / ${exp.length} answered`)
    + (awayCount ? ` (${awayCount} away)` : "");
  if (el.textContent && el.textContent !== text) { el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump"); }
  el.textContent = text;
}

function checkAllAnswered() {
  clearTimeout(allAnsweredTimer);
  if (!room || !answersRound || answersRound !== activeRound()) return;
  const exp = expectedAnswerers();
  if (exp.length && exp.every((id) => answers.has(id))) {
    allAnsweredTimer = setTimeout(closeCurrent, 900);
  }
}

function scheduleAutoClose() {
  clearTimeout(closeTimer);
  if (!room) return;
  let started = null;
  let seconds = 0;
  if (room.status === "question" || room.status === "final-question") {
    started = ms(room.current?.startedAt);
    seconds = room.current?.seconds || 20;
  } else if (room.status === "tiebreak") {
    started = ms(room.tiebreak?.startedAt);
    seconds = room.tiebreak?.seconds || TIEBREAK_SECONDS;
  }
  if (!started) return;
  closeTimer = setTimeout(closeCurrent, Math.max(0, started + seconds * 1000 + ANSWER_GRACE_MS - Date.now()));
}

function closeCurrent() {
  if (!room) return;
  if (room.status === "question") transition(closeQuestion);
  else if (room.status === "final-wager") transition(showFinalQuestion);
  else if (room.status === "final-question") transition(closeFinal);
  else if (room.status === "tiebreak") transition(closeTiebreak);
}

// ---------- Players' actions ----------
function handleAction(snapDoc) {
  const a = snapDoc.data();
  deleteDoc(snapDoc.ref).catch(() => {});
  if (!room) return;
  const w = room.wild;
  if (a.type === "pick" && room.status === "board" && a.uid === room.pickerUid) {
    transition(() => pickCell(a.cellId));
  } else if (a.type === "target" && room.status === "wild" && WILDCARDS[w?.type]?.needs === "target" && w.stage === "choose" && a.uid === w.by) {
    transition(() => finishWild({ target: a.targetUid }));
  } else if (a.type === "spin" && room.status === "wild" && w?.type === "wheel" && w.stage === "choose" && a.uid === w.by) {
    transition(spinWheel);
  }
}

/** Runs one game step at a time so double-clicks and timers can't collide. */
async function transition(fn) {
  if (frozen) return;
  if (busy) { setTimeout(() => transition(fn), 400); return; }
  busy = true;
  try {
    await fn();
  } catch (e) {
    console.error(e);
    toast("Something went wrong: " + (e.message || e));
  } finally {
    busy = false;
  }
}

// Late joiners get a turn; in team mode everyone needs a team.
function fixPlayers() {
  // Never act on a possibly incomplete saved copy of the player list.
  if (!room || fixingPlayers || !playersConfirmed) return;
  const writes = [];
  if (room.status !== "lobby" && Array.isArray(room.turnOrder)) {
    const missing = [...players.keys()].filter((id) => !room.turnOrder.includes(id));
    if (missing.length) writes.push(updateDoc(roomRef, { turnOrder: arrayUnion(...missing) }));
  }
  if (teamMode()) {
    const valid = TEAMS.slice(0, room.settings.teamCount).map((t) => t.id);
    const list = playerList();
    const fixes = {};
    for (const p of list) {
      if (!valid.includes(p.team)) {
        const team = smallestTeam(list.map((q) => ({ ...q, team: fixes[q.id] || q.team })), room.settings.teamCount);
        fixes[p.id] = team;
      }
    }
    for (const [id, team] of Object.entries(fixes)) writes.push(updateDoc(playerRef(id), { team }));
  }
  // The player whose turn it is left, was removed or went away: pass the turn on.
  if (room.status === "board" && !isActive(room.pickerUid) && playerList().some((p) => !p.away)) {
    writes.push(updateDoc(roomRef, nextTurn()));
  }
  if (!writes.length) return;
  fixingPlayers = true;
  Promise.all(writes).catch(console.error).finally(() => { fixingPlayers = false; });
}

// ---------- Game steps ----------
async function saveSecret() {
  await setDoc(privRef, secret);
}

function rankMap() {
  return Object.fromEntries(rankPlayers(playerList()).map((p) => [p.id, p.rank]));
}

/** Applies score changes + flags to players and updates the room in one batch. */
async function applyDeltas({ deltas = {}, flags = {} }, roomFields, { accumulate = false } = {}) {
  const batch = writeBatch(db);
  // When a question follows a wildcard, keep the ranks from the start of the turn
  // and add this step's gains to the wildcard's, so the leaderboard shows the whole turn.
  const prevRanks = accumulate && room.prevRanks ? room.prevRanks : rankMap();
  const prevScores = accumulate && room.prevScores
    ? room.prevScores
    : Object.fromEntries(playerList().map((p) => [p.id, p.score || 0]));
  const gains = accumulate ? { ...(room.gains || {}) } : {};
  for (const [uid, d] of Object.entries(deltas)) {
    if (!d || !players.has(uid)) continue;
    batch.update(playerRef(uid), { score: increment(d) });
    gains[uid] = (gains[uid] || 0) + d;
  }
  for (const [uid, f] of Object.entries(flags)) {
    if (players.has(uid)) batch.update(playerRef(uid), f);
  }
  batch.update(roomRef, { ...roomFields, prevRanks, prevScores, gains });
  await batch.commit();
}

function wildContext(by, cellId = null) {
  return {
    by, cellId,
    teamMode: teamMode(),
    players: playerList().map((p) => ({
      id: p.id, name: p.name || "Trainer", score: p.score || 0, team: p.team || null, shield: !!p.shield, away: !!p.away,
    })),
  };
}

function currentPicker() {
  if (players.has(room.pickerUid)) return room.pickerUid;
  return (room.turnOrder || []).find((id) => players.has(id)) || playerList()[0]?.id || null;
}

// Customize game edits a draft; nothing is saved (or sent to phones) until Done.
let draft = null;

function updateSetting(key, value) {
  if (!draft) return;
  draft = { ...draft, [key]: value };
  if (key === "palette") applyPalette(value); // preview the colours on the host screen
  renderSettingsModal();
}

/** Saves the draft's changes to the room in one write, then closes the window. */
async function saveSettings() {
  if (!draft) return closeSettings();
  const saved = { ...DEFAULT_SETTINGS, ...room.settings };
  const changes = {};
  for (const [k, v] of Object.entries(draft)) {
    if (JSON.stringify(v) !== JSON.stringify(saved[k])) changes[`settings.${k}`] = v;
  }
  closeSettings();
  if (Object.keys(changes).length) {
    try { await updateDoc(roomRef, changes); }
    catch { toast("Couldn’t save the settings. Check the connection and try again."); }
  }
}

async function startGame() {
  if (room.status !== "lobby") return;
  const list = playerList();
  if (!list.length) return toast("Wait for at least one player to join.");
  const settings = { ...DEFAULT_SETTINGS, ...room.settings };
  // One question per difficulty level from each chosen category. Generated columns are
  // built now from online databases (hand-written questions fill in if they're unreachable).
  closeSettings();
  starting = true; lastKey = ""; render();
  let deck;
  try { deck = await buildDeck(selectedCategories(settings)); } finally { starting = false; lastKey = ""; render(); }
  if (room.status !== "lobby") return;
  const built = buildBoard(deck, settings);
  const game = (room.game || 0) + 1;

  // This game's final question and tiebreaker order, picked now so a reload keeps them.
  const finals = finalsOf(BANK);
  const finalQ = finals.length ? finals[Math.floor(Math.random() * finals.length)] : null;
  const tieOrder = shuffle(tiebreakersOf(BANK).map((_, i) => i));
  secret = { cells: built.cells, notes: built.notes, finalQ, tieOrder, current: null, final: null };
  await saveSecret();

  // Warm up the card pictures in the background so questions open instantly.
  [...deck.flatMap((cat) => cat.questions), finalQ].forEach((q) => {
    if (q?.picture?.src) new Image().src = q.picture.src;
    else if (q?.picture?.base) warmImage(q.picture.base);
    else if (q?.card) findCard(q.card).then((c) => c && warmImage(c.base));
  });

  const batch = writeBatch(db);
  const teamCounts = list.map((p) => ({ ...p }));
  for (const p of teamCounts) {
    const fields = { score: 0, doubleNext: false, missed: 0, away: false, shield: false, shieldCell: null };
    if (settings.mode === "teams" && !TEAMS.slice(0, settings.teamCount).some((t) => t.id === p.team)) {
      p.team = smallestTeam(teamCounts.filter((q) => q !== p), settings.teamCount);
      fields.team = p.team;
    }
    batch.update(playerRef(p.id), fields);
  }
  const order = shuffle(list.map((p) => p.id));
  batch.update(roomRef, {
    status: "board", game, qCount: 0,
    categories: built.categories, board: built.board,
    turnOrder: order, turn: 0, pickerUid: order[0],
    current: null, reveal: null, wild: null, final: null, tiebreak: null,
    prevRanks: {}, gains: {}, prevScores: null,
  });
  await batch.commit();
}

async function pickCell(cellId) {
  if (room.status !== "board") return;
  const pub = (room.board || []).find((c) => c.id === cellId);
  if (!pub || pub.used) return;
  const cell = secret?.cells?.[cellId];
  if (!cell) return toast("This board’s hidden answers are missing. End the game and start a new one.");

  const by = currentPicker();
  const wildType = cell.wild || null;
  const board = room.board.map((c) => (c.id === cellId
    ? { ...c, used: true, label: String(cell.points), icon: wildType ? WILDCARDS[wildType].icon : null }
    : c));

  // No wildcard: straight to the question.
  if (!wildType) return startQuestion(cellId, by, { board, turnGains: false });

  // Wildcard first, then the card's question.
  const def = WILDCARDS[wildType];
  // A "choose a player" card with nobody to choose resolves straight away.
  const ctx = wildContext(by, cellId);
  const needs = def.needs === "target" && !targetsFor(wildType, by, ctx.players, ctx.teamMode).length ? null : def.needs;
  const wild = { type: wildType, by, cellId, stage: needs ? "choose" : "done", summary: null, wheelIndex: null, spinAt: null, target: null };
  if (needs) {
    await updateDoc(roomRef, {
      status: "wild", board, pickerUid: by, wild, current: null, reveal: null,
      gains: {}, prevRanks: rankMap(), prevScores: Object.fromEntries(playerList().map((p) => [p.id, p.score || 0])),
    });
  } else {
    const res = resolveWild(wildType, ctx);
    await applyDeltas(res, { status: "wild", board, pickerUid: by, wild: { ...wild, summary: res.summary }, current: null, reveal: null });
  }
}

/**
 * Looks up a question's card picture (preloaded at game start, so usually instant).
 * Gives up after a moment so a slow card database never holds up the game.
 */
async function pictureFor(q) {
  if (q.picture) return q.picture; // generated questions carry their own picture
  if (q.art) return withTimeout(artPicture(q.art.name || q.answer, q.art.mode === "zoom" ? "zoom" : "pixel", q.art.level || 5), 6000);
  if (!q.card) return null;
  const found = await withTimeout(findCard(q.card), 2500);
  // Artwork-only is the safe default: a full card can print the answer.
  const mode = ["art", "art-only", "reveal", "card"].includes(q.card.mode) ? q.card.mode : "art";
  return found ? { base: found.base, name: found.name, mode } : null;
}

/** Pictures shown while answering; "reveal" pictures stay hidden until the answer is out. */
const publicPicture = (pic) => (pic && pic.mode !== "reveal" ? pic : null);

/**
 * Shows the question on a card. When it follows a wildcard, the leaderboard
 * afterwards shows the whole turn (wildcard + question) together.
 */
async function startQuestion(cellId, by, { board, turnGains }) {
  const cell = secret.cells[cellId];
  // Newer boards keep the question on the cell; older ones point into the bank.
  const q = cell.q || BANK.categories[cell.col]?.questions?.[cell.qIndex];
  const cat = {
    name: room.categories?.[cell.col] || BANK.categories[cell.col]?.name || "",
    note: secret.notes?.[cell.col] ?? BANK.categories[cell.col]?.note ?? null,
  };
  const { options, correctIndex } = optionsFor(q);
  const qCount = (room.qCount || 0) + 1;
  const round = `g${room.game}q${qCount}`;
  const picture = await pictureFor(q);
  secret.current = { round, correctIndex, answer: q.answer, picture, why: q.why || null };
  await saveSecret();
  await updateDoc(roomRef, {
    status: "question", ...(board ? { board } : {}), qCount, pickerUid: by, reveal: null,
    ...(turnGains ? {} : { wild: null }),
    current: {
      round, cellId, category: cat.name, note: q.note || cat.note || null, points: cell.points,
      prompt: q.prompt, options, pickerUid: by, seconds: room.settings.seconds || 20,
      afterWild: !!turnGains, picture: publicPicture(picture), startedAt: serverTimestamp(),
    },
  });
}

async function closeQuestion() {
  if (room.status !== "question") return;
  const c = room.current;
  if (!secret?.current || secret.current.round !== c.round) {
    const priv = await getDoc(privRef);
    secret = priv.data();
  }
  const correctIndex = secret.current.correctIndex;
  const start = ms(c.startedAt) || Date.now();
  const counts = c.options.map(() => 0);
  const results = {};
  const deltas = {};
  const flags = {};
  const wild = questionWild();
  const off = disabledUid();

  for (const [uid, a] of answers) {
    const p = players.get(uid);
    if (!p || uid === off || a.round !== c.round || typeof a.choice !== "number") continue;
    if (a.choice >= 0 && a.choice < counts.length) counts[a.choice]++;
    const correct = a.choice === correctIndex;
    let gained = 0;
    if (correct) {
      const elapsed = (ms(a.at) || Date.now()) - start;
      gained = scoreCorrect({ points: c.points, elapsedMs: elapsed, seconds: c.seconds, isPicker: uid === c.pickerUid, doubled: !!p.doubleNext });
      deltas[uid] = gained;
      if (p.doubleNext) flags[uid] = { doubleNext: false };
    }
    results[uid] = { choice: a.choice, correct, gained, doubled: correct && !!p.doubleNext, ms: Math.max(0, (ms(a.at) || Date.now()) - start) };
  }

  // Wildcards that change this question (Pay Day, Earthquake, Quick Attack, Double Team).
  let effect = null;
  if (wild && wild.type !== "disable") {
    const could = playerList().filter((p) => (!p.away && p.id !== off) || results[p.id])
      .map((p) => ({ id: p.id, name: p.name || "Trainer", score: p.score || 0, team: p.team || null, shield: !!p.shield }));
    const fx = questionEffects(wild.type, { by: wild.by, teamMode: teamMode(), points: c.points, players: could, results });
    for (const [uid, d] of Object.entries(fx.deltas)) {
      deltas[uid] = (deltas[uid] || 0) + d;
      results[uid] = results[uid] || { choice: null, correct: false, gained: 0 };
      results[uid].gained += d;
    }
    for (const [uid, note] of Object.entries(fx.notes)) {
      results[uid] = results[uid] || { choice: null, correct: false, gained: 0 };
      results[uid].note = note;
    }
    effect = fx.summary;
  }
  if (off && players.has(off)) results[off] = { choice: null, correct: false, gained: 0, disabled: true };

  // Away detection: AWAY_AFTER missed questions in a row marks a player away;
  // answering any question brings them back. Being disabled doesn't count as a miss.
  for (const p of playerList()) {
    if (p.id === off) continue;
    const answered = typeof results[p.id]?.choice === "number";
    const missed = answered ? 0 : (p.missed || 0) + 1;
    const away = missed >= AWAY_AFTER;
    if (missed !== (p.missed || 0) || away !== !!p.away) flags[p.id] = { ...(flags[p.id] || {}), missed, away };
  }

  await applyDeltas({ deltas, flags }, {
    status: "reveal",
    reveal: { correctIndex, answer: secret.current.answer, why: secret.current.why || null, counts, results, picture: secret.current.picture || null, effect },
  }, { accumulate: !!c.afterWild });
}

async function spinWheel() {
  const w = room.wild;
  if (room.status !== "wild" || w?.type !== "wheel" || w.stage !== "choose") return;
  const wheelIndex = Math.floor(Math.random() * WHEEL.length);
  await updateDoc(roomRef, { "wild.stage": "spinning", "wild.wheelIndex": wheelIndex, "wild.spinAt": Date.now() });
}

function resumeSpin() {
  const w = room?.wild;
  if (room?.status !== "wild" || w?.stage !== "spinning" || spinTimer) return;
  const left = (w.spinAt || 0) + SPIN_MS + 700 - Date.now();
  spinTimer = setTimeout(() => {
    spinTimer = null;
    transition(() => finishWild({}));
  }, Math.max(0, left));
}

async function finishWild({ target }) {
  const w = room.wild;
  if (room.status !== "wild" || !w || w.stage === "done") return;
  const res = resolveWild(w.type, { ...wildContext(w.by, w.cellId), target, wheelIndex: w.wheelIndex });
  await applyDeltas(res, { "wild.stage": "done", "wild.summary": res.summary, "wild.target": target || null });
}

/** The next player in turn order who's still here and not away (falls back to anyone here). */
function nextTurn() {
  const order = room.turnOrder || [];
  for (const ok of [isActive, (id) => players.has(id)]) {
    for (let i = 1; i <= order.length; i++) {
      const t = ((room.turn || 0) + i) % order.length;
      if (ok(order[t])) return { turn: t, pickerUid: order[t] };
    }
  }
  return { turn: 0, pickerUid: null };
}

async function next() {
  switch (room.status) {
    case "reveal":
      return updateDoc(roomRef, { status: "leaderboard" });
    case "wild":
      if (room.wild?.stage !== "done") return;
      return startQuestion(room.wild.cellId, room.wild.by, { turnGains: true });
    case "leaderboard": {
      // Protect lasts until the end of the protected player's next turn.
      const picker = room.current?.pickerUid || room.wild?.by;
      const cell = room.current?.cellId || room.wild?.cellId;
      const pp = players.get(picker);
      if (pp?.shield && pp.shieldCell !== cell) await updateDoc(playerRef(picker), { shield: false, shieldCell: null });
      if ((room.board || []).every((c) => c.used)) return startFinal();
      // Encore: the same player picks again.
      const encore = room.wild?.type === "encore" && room.wild.stage === "done" && isActive(room.wild.by);
      const t = encore ? { turn: room.turn || 0, pickerUid: room.wild.by } : nextTurn();
      return updateDoc(roomRef, { status: "board", ...t, current: null, reveal: null, wild: null });
    }
    case "final-reveal":
    case "tiebreak-reveal":
      return updateDoc(roomRef, { status: "podium" });
  }
}

// ---------- Final round ----------
/** This game's final question (picked at game start; older games fall back to the first). */
const theFinal = () => secret?.finalQ || finalsOf(BANK)[0] || null;
const hasFinal = () => !!theFinal();

/** The tiebreaker for round n (1, 2, ...): a different one each time while they last. */
function tiebreakerFor(n) {
  const pool = tiebreakersOf(BANK);
  if (!pool.length) return null;
  const order = Array.isArray(secret?.tieOrder) && secret.tieOrder.length === pool.length ? secret.tieOrder : pool.map((_, i) => i);
  return pool[order[(n - 1) % order.length]];
}

async function startFinal() {
  const fq = theFinal();
  if (!fq) return updateDoc(roomRef, { status: "podium" });
  const { options, correctIndex } = optionsFor(fq);
  secret.final = {
    options, correctIndex, answer: fq.answer, why: fq.why || null, category: fq.category, prompt: fq.prompt,
    picture: await pictureFor(fq),
  };
  await saveSecret();
  await updateDoc(roomRef, {
    status: "final-wager", pickerUid: null, current: null, reveal: null, wild: null,
    final: { category: fq.category },
  });
}

async function showFinalQuestion() {
  if (room.status !== "final-wager") return;
  if (!secret?.final) secret = (await getDoc(privRef)).data();
  const wagers = {};
  for (const p of playerList()) {
    const a = answers.get(p.id);
    wagers[p.id] = a && a.round === `g${room.game}w` ? clampWager(a.value, p.score) : 0;
  }
  await updateDoc(roomRef, {
    status: "final-question",
    final: {
      category: secret.final.category ?? theFinal()?.category, prompt: secret.final.prompt ?? theFinal()?.prompt,
      options: secret.final.options, wagers, picture: publicPicture(secret.final.picture),
    },
    current: { round: `g${room.game}f`, seconds: FINAL_SECONDS, startedAt: serverTimestamp() },
  });
}

async function closeFinal() {
  if (room.status !== "final-question") return;
  if (!secret?.final) secret = (await getDoc(privRef)).data();
  const { correctIndex, answer } = secret.final;
  const wagers = room.final?.wagers || {};
  const counts = room.final.options.map(() => 0);
  const results = {};
  const deltas = {};
  for (const p of playerList()) {
    const a = answers.get(p.id);
    const choice = a && a.round === `g${room.game}f` && typeof a.choice === "number" ? a.choice : null;
    if (choice !== null && choice < counts.length) counts[choice]++;
    const correct = choice === correctIndex;
    const wager = clampWager(wagers[p.id], p.score);
    const gained = correct ? wager : -Math.min(wager, Math.max(0, p.score || 0)); // scores never drop below 0
    if (gained) deltas[p.id] = gained;
    results[p.id] = { choice, correct, wager, gained };
  }
  await applyDeltas({ deltas }, { status: "final-reveal", reveal: { correctIndex, answer, why: secret.final.why || null, counts, results, picture: secret.final.picture || null } });
}

// ---------- Tiebreaker ----------
function tiedLeaders() {
  const ranked = rankPlayers(playerList());
  return ranked.filter((p) => p.rank === 1).map((p) => p.id);
}

async function startTiebreak() {
  const uids = tiedLeaders();
  const n = (room.tiebreak?.n || 0) + 1;
  const tq = tiebreakerFor(n);
  if (uids.length < 2 || !tq) return;
  await updateDoc(roomRef, {
    status: "tiebreak",
    tiebreak: { n, round: `g${room.game}t${n}`, prompt: tq.prompt, uids, seconds: TIEBREAK_SECONDS, startedAt: serverTimestamp() },
  });
}

async function closeTiebreak() {
  if (room.status !== "tiebreak") return;
  const tb = room.tiebreak;
  if (!secret) secret = (await getDoc(privRef)).data() || null;
  const target = Number(tiebreakerFor(tb.n || 1)?.answer);
  const entries = tb.uids.map((uid) => {
    const a = answers.get(uid);
    const ok = a && a.round === tb.round && Number.isFinite(a.value);
    return { uid, value: ok ? a.value : null, at: ok ? ms(a.at) || Infinity : Infinity };
  });
  const ranked = entries
    .filter((e) => e.value !== null)
    .sort((x, y) => Math.abs(x.value - target) - Math.abs(y.value - target) || x.at - y.at);
  const winner = ranked[0]?.uid || null;
  const results = Object.fromEntries(entries.map((e) => [e.uid, e.value]));
  await applyDeltas({ deltas: winner ? { [winner]: 1 } : {} }, {
    status: "tiebreak-reveal",
    "tiebreak.results": results,
    "tiebreak.answer": target,
    "tiebreak.winner": winner,
  });
}

// ---------- Rendering ----------
// Each snapshot rebuilds the screen only if something visible changed.
function render() {
  if (!room) return;
  if (frozen) return;
  applyPalette(draft?.palette ?? room.settings?.palette);
  const r = plain(room);
  const ps = displayScores(playerList().map((p) => ({
    id: p.id, name: p.name || "Trainer", score: p.score || 0, team: p.team || null, photo: p.photo || "", doubleNext: !!p.doubleNext,
    away: !!p.away, shield: !!p.shield,
  })), r);
  const key = JSON.stringify({ r, ps });
  renderSettingsModal();
  if (key === lastKey) return patchCounts();
  lastKey = key;
  const view = VIEWS[r.status] || lobbyView;
  showScreen(app, view(r, ps), r.status || "lobby");
  patchCounts();
}

function fatal(message) {
  loaded();
  lastKey = "";
  app.replaceChildren(h("div", { class: "panel center narrow" },
    h("h2", null, "Hmm…"), h("p", null, message), h("a", { class: "btn btn-primary", href: "index.html" }, "Back to start")));
}

/** The small "flipped card" that shows a question's value. */
function valueCard(category, value, still = false) {
  return h("div", { class: `value-card${still ? " still" : ""}`, "aria-label": `${category}, ${value} points` },
    h("span", { class: `value-num${typeof value === "number" ? "" : " value-word"}` }, String(value)),
    typeof value === "number" ? h("span", { class: "value-unit" }, "points") : null);
}

const btn = (label, onclick, cls = "btn-primary") => h("button", { class: `btn ${cls} btn-inline`, type: "button", onclick }, label);

// ----- Managing players during a game -----
let playersModal = null;

function playersButton() {
  const away = playerList().filter((p) => p.away).length;
  return h("button", { class: "btn-link", type: "button", onclick: openPlayers },
    `Players (${players.size}${away ? `, ${away} away` : ""})`);
}

function openPlayers() {
  closePlayers();
  playersModal = h("div", {
    class: "modal-backdrop",
    onclick: (e) => { if (e.target === playersModal) closePlayers(); },
  });
  document.body.append(playersModal);
  renderPlayersModal();
}

function closePlayers() {
  playersModal?.remove();
  playersModal = null;
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePlayers(); });

function renderPlayersModal() {
  if (!playersModal) return;
  const list = rankPlayers(playerList().map((p) => ({ ...p, name: p.name || "Trainer", score: p.score || 0 })));
  playersModal.replaceChildren(h("div", { class: "modal panel", role: "dialog", "aria-modal": "true", "aria-label": "Players" },
    h("div", { class: "modal-head" },
      h("h2", null, `Players (${list.length})`),
      h("button", { class: "btn btn-ghost btn-inline", type: "button", onclick: closePlayers }, "Close")),
    h("p", { class: "muted small" },
      `Players who miss ${AWAY_AFTER} questions in a row are marked away: the game stops waiting for them and skips their turn to pick. Answering a question brings them back. Removing someone takes them out of the game and their points are lost.`),
    list.length ? h("ul", { class: "manage-list" }, list.map((p) => h("li", { class: p.away ? "away" : null },
      avatar(p),
      h("span", { class: "name" }, p.name),
      p.away ? badge("clock", "Away", "badge-away") : h("span", { class: "muted small" }, p.missed ? `Missed ${p.missed}` : "Playing"),
      h("span", { class: "score" }, p.score.toLocaleString()),
      h("button", { class: "btn btn-ghost btn-inline btn-sm", type: "button", onclick: () => removePlayer(p) }, "Remove"))))
      : h("p", { class: "muted" }, "No players in the room.")));
}

async function removePlayer(p) {
  if (!confirm(`Remove ${p.name} from the game? Their points are lost.`)) return;
  try {
    await deleteDoc(playerRef(p.id));
    toast(`${p.name} was removed.`);
  } catch (e) {
    console.error(e);
    toast(`Couldn’t remove ${p.name}. Try again.`);
  }
}

/** Host controls shown along the bottom during a game. */
function hostTools() {
  return h("span", { class: "host-tools" }, playersButton(), endGameButton());
}

function endGameButton() {
  return h("button", {
    class: "btn-link", type: "button",
    onclick: () => { if (confirm("End the game now and show the final standings?")) transition(() => updateDoc(roomRef, { status: "podium" })); },
  }, "End game");
}

function nameOf(ps, id) {
  return ps.find((p) => p.id === id)?.name || "Someone";
}

// ----- Customize game (a modal over the lobby) -----
let settingsModal = null;
let settingsTab = "categories";
let settingsKey = "";

function openSettings(tab) {
  closeSettings();
  if (tab) settingsTab = tab;
  draft = { ...DEFAULT_SETTINGS, ...room.settings };
  settingsModal = h("div", {
    class: "modal-backdrop",
    onclick: (e) => { if (e.target === settingsModal) closeSettings(); },
  });
  document.body.append(settingsModal);
  renderSettingsModal();
}

/** Closes Customize game. Unsaved changes are dropped (Done saves them first). */
function closeSettings() {
  settingsModal?.remove();
  settingsModal = null;
  settingsKey = "";
  if (draft) {
    draft = null;
    if (room) applyPalette(room.settings?.palette); // undo a colour preview
  }
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSettings(); });

const modeLabel = (s) => (s.mode === "teams" ? `${s.teamCount} teams` : "Everyone for themselves");

/** The lobby's short summary of the settings, with the button that opens the modal. */
function settingsSummary(s) {
  const ids = selectedCategories(s);
  const names = catalog().filter((c) => ids.includes(c.id));
  const wild = wildcardCountOf(s, ids.length);
  return h("section", { class: "panel settings" },
    h("div", { class: "modal-head" },
      h("h3", null, "Game"),
      h("button", { class: "btn btn-ghost btn-inline btn-sm", type: "button", onclick: () => openSettings() }, "Customize game")),
    h("p", { class: "settings-line" },
      `${modeLabel(s)} · ${s.seconds} seconds per question · ${wild ? `${wild} wildcard${wild === 1 ? "" : "s"}` : "No wildcards"} · ${(PALETTES[s.palette] || PALETTES.pokeball).name} colors`),
    h("div", { class: "cat-chips", "aria-label": "Categories on the board" },
      names.map((c) => h("button", { type: "button", class: "cat-chip", onclick: () => openSettings("categories") }, c.name))));
}

function renderSettingsModal() {
  if (!settingsModal) return;
  if (!room || room.status !== "lobby") return closeSettings();
  const s = draft || { ...DEFAULT_SETTINGS, ...room.settings };
  const key = JSON.stringify({ s, settingsTab });
  if (key === settingsKey) return;
  settingsKey = key;

  const ids = selectedCategories(s);
  const total = boardSize(ids.length);
  const wildCount = wildcardCountOf(s, ids.length);
  const tab = (id, label) => h("button", {
    type: "button", role: "tab", class: `tab${settingsTab === id ? " on" : ""}`, "aria-selected": settingsTab === id ? "true" : "false",
    onclick: () => { settingsTab = id; renderSettingsModal(); },
  }, label);

  let body;
  if (settingsTab === "categories") {
    const toggle = (id) => {
      const on = ids.includes(id);
      if (on && ids.length <= MIN_COLUMNS) return toast(`Keep at least ${MIN_COLUMNS} categories.`);
      if (!on && ids.length >= MAX_COLUMNS) return toast(`The board fits ${MAX_COLUMNS} categories. Turn one off first.`);
      updateSetting("categories", on ? ids.filter((x) => x !== id) : [...ids, id]);
    };
    const tile = (c) => {
      const on = ids.includes(c.id);
      return h("button", {
        type: "button", class: `cat-tile${on ? " on" : ""}`, "aria-pressed": on ? "true" : "false", onclick: () => toggle(c.id),
      },
        h("span", { class: "cat-check" }, on ? icon("check") : null),
        h("span", { class: "cat-text" },
          h("strong", null, c.name),
          h("span", { class: "muted small" }, c.blurb)));
    };
    const all = catalog();
    body = h("div", { class: "modal-body" },
      h("p", { class: "muted small" }, `Pick ${MIN_COLUMNS} to ${MAX_COLUMNS}. Each one is a column on the board, 100 (very easy) to 500 (very hard).`),
      h("h4", { class: "cat-group" }, "Built fresh each game"),
      h("div", { class: "cat-grid" }, all.filter((c) => c.generated).map(tile)),
      h("h4", { class: "cat-group" }, "Question bank"),
      h("div", { class: "cat-grid" }, all.filter((c) => !c.generated).map(tile)),
      h("div", { class: "modal-actions" },
        h("button", {
          class: "btn btn-ghost btn-inline btn-sm", type: "button",
          onclick: () => updateSetting("categories", shuffle(all.map((c) => c.id)).slice(0, MAX_COLUMNS)),
        }, `Surprise me (${MAX_COLUMNS} at random)`),
        h("button", { class: "btn btn-ghost btn-inline btn-sm", type: "button", onclick: () => updateSetting("categories", DEFAULT_CATEGORIES) }, "Back to the default")));
  } else if (settingsTab === "rules") {
    const select = (key, values, labelFn) => h("select", {
      class: "input", onchange: (e) => updateSetting(key, key === "mode" ? e.target.value : Number(e.target.value)),
    }, values.map((v) => h("option", { value: String(v), selected: s[key] === v }, labelFn(v))));
    body = h("div", { class: "modal-body settings-grid" },
      h("label", { class: "field" }, h("span", null, "Play as"),
        select("mode", ["solo", "teams"], (v) => (v === "solo" ? "Everyone for themselves" : "Teams"))),
      s.mode === "teams" ? h("label", { class: "field" }, h("span", null, "Teams"), select("teamCount", [2, 3, 4], (v) => `${v} teams`)) : null,
      h("label", { class: "field" }, h("span", null, "Time per question"), select("seconds", [15, 20, 30, 45], (v) => `${v} seconds`)),
      paletteSwitch(s));
  } else {
    // Wildcard count: a stepper (minus / number / plus). The number can also be typed.
    const setCount = (n) => {
      const v = Math.max(0, Math.min(total, Math.round(Number(n) || 0)));
      countInput.value = String(v);
      if (v !== wildCount) updateSetting("wildcardCount", v);
    };
    const countInput = h("input", {
      class: "stepper-value", type: "number", inputmode: "numeric", min: 0, max: total, step: 1,
      "aria-label": "Number of wildcards",
    });
    countInput.value = String(wildCount);
    countInput.addEventListener("change", () => setCount(countInput.value));
    countInput.addEventListener("keydown", (e) => { if (e.key === "Enter") countInput.blur(); });
    const stepper = h("div", { class: "stepper" },
      h("button", { type: "button", class: "stepper-btn", "aria-label": "One fewer wildcard", disabled: wildCount <= 0, onclick: () => setCount(wildCount - 1) }, "\u2212"),
      countInput,
      h("button", { type: "button", class: "stepper-btn", "aria-label": "One more wildcard", disabled: wildCount >= total, onclick: () => setCount(wildCount + 1) }, "+"));
    const enabled = enabledWildTypes(s);
    const typeChips = h("div", { class: "type-chips", role: "group", "aria-label": "Wildcards that can appear" },
      Object.entries(WILDCARDS).map(([k, def]) => {
        const on = enabled.includes(k);
        return h("button", {
          type: "button", class: `type-chip${on ? " on" : ""}`, "aria-pressed": on ? "true" : "false", title: def.text,
          onclick: () => {
            const next = on ? enabled.filter((t) => t !== k) : [...enabled, k];
            if (!next.length) return toast("Keep at least one wildcard type on.");
            updateSetting("wildTypes", next);
          },
        }, icon(def.icon), def.name);
      }));
    body = h("div", { class: "modal-body" },
      h("div", { class: "field" },
        h("div", { class: "field-row stepper-row" }, h("span", null, "Wildcards on the board"), stepper),
        h("span", { class: "muted small" }, wildHint(wildCount, total))),
      wildCount > 0 ? h("div", { class: "field" }, h("span", null, "Wildcards that can appear (hover for what they do)"), typeChips) : null);
  }

  settingsModal.replaceChildren(h("div", { class: "modal panel settings settings-modal", role: "dialog", "aria-modal": "true", "aria-label": "Customize game" },
    h("div", { class: "modal-head" },
      h("h2", null, "Customize game"),
      h("div", { class: "modal-buttons" },
        h("button", { class: "btn btn-ghost btn-inline btn-sm", type: "button", onclick: closeSettings }, "Cancel"),
        h("button", { class: "btn btn-primary btn-inline btn-sm", type: "button", onclick: saveSettings }, "Done"))),
    h("div", { class: "tabs", role: "tablist" },
      tab("categories", `Categories (${ids.length})`),
      tab("rules", "Players, time and colors"),
      tab("wildcards", `Wildcards (${wildCount})`)),
    body));
}

/**
 * The colour scheme switch: off is Poké Ball, on is Mega Neon. It lives in Customize game,
 * which only opens in the lobby, so the colours are set before the game starts.
 */
function paletteSwitch(s) {
  const neon = s.palette === "neon";
  const flip = () => updateSetting("palette", neon ? "pokeball" : "neon");
  return h("div", { class: "field palette-field" },
    h("span", null, "Colors"),
    h("div", { class: "switch-row" },
      h("span", { class: `switch-label${neon ? "" : " on"}`, onclick: () => neon && flip() }, "Poké Ball"),
      h("button", {
        type: "button", class: `switch${neon ? " on" : ""}`, role: "switch", "aria-checked": neon ? "true" : "false",
        "aria-label": "Mega Neon colors", onclick: flip,
      }, h("span", { class: "switch-knob" })),
      h("span", { class: `switch-label${neon ? " on" : ""}`, onclick: () => !neon && flip() }, "Mega Neon")),
    h("span", { class: "muted small" }, neon
      ? "Midnight with Mega magenta and Zygarde green, on every screen."
      : "Poké Ball red, logo yellow, black and white, on every screen."));
}

function wildHint(n, total) {
  if (n === 0) return `No wildcards. All ${total} cards are plain questions.`;
  if (n >= total) return `Every card has a wildcard, followed by its question.`;
  return `${n} of the ${total} cards play a wildcard first, then their question.`;
}

// ----- Lobby -----
function lobbyView(r, ps) {
  const s = { ...DEFAULT_SETTINGS, ...r.settings };
  const joinUrl = new URL(`play.html?code=${code}`, location.href).href;
  const siteUrl = new URL(".", location.href).href.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=10&data=${encodeURIComponent(joinUrl)}`;

  const settings = settingsSummary(s);

  const personRow = (p) => h("li", null, avatar(p), h("span", { class: "name" }, p.name),
    h("button", {
      class: "btn-link kick", type: "button", title: `Remove ${p.name}`,
      onclick: () => { if (confirm(`Remove ${p.name} from the room?`)) deleteDoc(playerRef(p.id)); },
    }, icon("cross")));

  let roster;
  if (s.mode === "teams") {
    roster = h("div", { class: "team-columns" },
      TEAMS.slice(0, s.teamCount).map((t) => h("div", { class: "team-col" },
        h("h4", null, h("span", { class: "team-dot", style: { background: t.color } }), t.name),
        h("ul", { class: "roster" }, ps.filter((p) => p.team === t.id).map(personRow)))),
      ps.some((p) => !TEAMS.slice(0, s.teamCount).some((t) => t.id === p.team))
        ? h("p", { class: "muted small" }, "Players without a team are placed automatically.")
        : null);
  } else {
    roster = h("ul", { class: "roster" }, ps.map(personRow));
  }

  return h("div", { class: "lobby" },
    h("section", { class: "panel join-card center" },
      h("h2", null, "Join on your phone"),
      h("p", { class: "join-url" }, siteUrl),
      h("p", { class: "room-code", "aria-label": `Room code ${code.split("").join(" ")}` }, code.split("").map((ch) => h("span", null, ch))),
      h("img", { class: "qr", src: qr, alt: "QR code to join", width: "240", height: "240", onerror: (e) => { e.target.hidden = true; } }),
      h("p", { class: "disclaimer" }, "Fan-made and not affiliated with Nintendo, The Pokémon Company, Creatures or GAME FREAK. Card images from TCGdex. Pokémon artwork via PokeAPI.")),
    h("div", { class: "lobby-side" },
      h("section", { class: "panel" },
        h("h3", null, icon("users"), `Players (${ps.length})`),
        ps.length ? h("div", { class: "roster-scroll" }, roster) : h("p", { class: "muted" }, "Waiting for players to join…"),
        h("button", { class: "btn btn-primary btn-lg", type: "button", disabled: !ps.length || starting, onclick: () => transition(startGame) }, starting ? "Shuffling cards..." : "Start game")),
      settings));
}

// ----- Board -----
function boardView(r, ps) {
  const picker = ps.find((p) => p.id === r.pickerUid);
  return h("div", { class: "board-screen" },
    h("div", { class: "banner" },
      picker ? [avatar(picker), h("span", null, h("strong", null, picker.name), " is picking a card…")] : h("span", null, "Pick a card")),
    boardGrid(r.categories, r.board, (cellId) => transition(() => pickCell(cellId))),
    h("div", { class: "host-footer" },
      h("span", { class: "muted small" }, "Click a card to pick on someone’s behalf."),
      hostTools()));
}

// ----- Question (board + final) -----
function questionView(r, ps) {
  const isFinal = r.status === "final-question";
  const c = r.current || {};
  const total = (c.seconds || 20) * 1000;
  const deadline = (c.startedAt || Date.now()) + total;
  const picker = ps.find((p) => p.id === c.pickerUid);
  return h("div", { class: "question-screen" },
    h("div", { class: "q-head" },
      valueCard(isFinal ? "Final round" : c.category, isFinal ? "Final" : c.points),
      h("div", { class: "q-head-text" },
        h("p", { class: "q-category" }, isFinal ? r.final.category : c.category),
        picker ? h("p", { class: "muted" }, `Picked by ${picker.name}`) : isFinal ? h("p", { class: "muted" }, "Everyone’s wager is on the line") : null),
      h("span", { class: "countdown big-count", dataset: { deadline: String(deadline), total: String(total) } })),
    timerBar(deadline, total),
    c.note ? h("p", { class: "muted small center" }, c.note) : null,
    !isFinal ? wildBanner(r, ps) : null,
    withPicture(cardVisual(isFinal ? r.final.picture : c.picture, "question"),
      h("h2", { class: promptClass(isFinal ? r.final.prompt : c.prompt) }, isFinal ? r.final.prompt : c.prompt),
      optionGrid(isFinal ? r.final.options : c.options)),
    h("div", { class: "host-footer" },
      h("span", { id: "answer-count", class: "muted" }),
      playersButton(),
      btn("Reveal now", closeCurrent, "btn-ghost")));
}

/** A strip under the timer when this card's wildcard changes the question. */
function wildBanner(r, ps) {
  const w = questionWild(r);
  if (!w) return null;
  const def = WILDCARDS[w.type];
  const text = w.type === "disable"
    ? (w.target ? `${nameOf(ps, w.target)} can’t answer this one.` : "Nobody was disabled.")
    : def.text;
  return h("p", { class: "wild-banner" }, icon(def.icon), h("strong", null, def.name), h("span", null, text));
}

/** Puts a card picture beside the question and answers (or just returns them without one). */
function withPicture(visual, ...content) {
  if (!visual) return content;
  return h("div", { class: "q-body with-card" }, visual, h("div", { class: "q-main" }, ...content));
}

// ----- Reveal (board + final) -----
function revealView(r, ps) {
  const isFinal = r.status === "final-reveal";
  const c = r.current || {};
  const rv = r.reveal || {};
  const results = rv.results || {};
  const options = isFinal ? r.final.options : c.options;

  let detail;
  const listClass = (n) => `result-list${n > 2 ? " two-col" : ""}`;
  const more = (n) => (n > 0 ? h("p", { class: "muted small center more-note" }, `and ${n} more`) : null);
  if (isFinal) {
    const sorted = [...ps].sort((a, b) => (results[b.id]?.gained || 0) - (results[a.id]?.gained || 0));
    const shown = sorted.slice(0, 8);
    detail = h("div", null, h("ul", { class: listClass(shown.length) },
      shown.map((p) => {
        const res = results[p.id] || { wager: 0, gained: 0, correct: false };
        return h("li", null, avatar(p), h("span", { class: "name" }, p.name),
          h("span", { class: "muted small" }, `Wagered ${res.wager.toLocaleString()}`),
          res.correct ? badge("check", "Right", "badge-good") : badge("cross", "Wrong", "badge-bad"),
          h("span", { class: `gain ${res.gained > 0 ? "plus" : res.gained < 0 ? "minus" : ""}`, "data-value": String(res.gained) }, signed(res.gained)));
      })), more(sorted.length - shown.length));
  } else {
    const right = ps.filter((p) => results[p.id]?.correct).sort((a, b) => results[b.id].gained - results[a.id].gained);
    const fastest = [...right].sort((a, b) => (results[a.id].ms ?? 0) - (results[b.id].ms ?? 0))[0]?.id;
    const shown = right.slice(0, 6);
    const answered = Object.values(results).filter((x) => typeof x.choice === "number").length;
    detail = h("div", null,
      h("p", { class: "center muted" }, `${right.length} of ${answered || 0} answers were correct`),
      rv.effect ? h("p", { class: "center wild-effect" }, rv.effect) : null,
      shown.length ? h("ul", { class: listClass(shown.length) }, shown.map((p) => h("li", null,
        avatar(p), h("span", { class: "name" }, p.name),
        p.id === fastest ? badge("bolt", "Fastest") : null,
        p.id === c.pickerUid ? badge("target", "Picker bonus") : null,
        results[p.id].doubled ? badge("swords", "Doubled") : null,
        h("span", { class: `gain ${results[p.id].gained > 0 ? "plus" : ""}`, "data-value": String(results[p.id].gained) }, signed(results[p.id].gained))))) : null,
      more(right.length - shown.length));
  }

  // Result rows slide in one after another and their points count up (first time only).
  if (detail && once(`reveal:${code}:${isFinal ? `g${r.game}final` : c.round}`)) {
    detail.querySelectorAll(".result-list").forEach((ul) => { stagger(ul); ul.classList.add("entering"); });
    detail.querySelectorAll(".result-list .gain").forEach((el, i) => {
      const target = Number(el.dataset.value);
      if (Number.isFinite(target)) countUp(el, 0, target, { delay: 300 + i * 80, duration: 700, format: signedFormat });
    });
  }

  return h("div", { class: "question-screen reveal-screen" },
    h("div", { class: "q-head" },
      valueCard(isFinal ? "Final round" : c.category, isFinal ? "Final" : c.points, true),
      h("div", { class: "q-head-text" },
        h("p", { class: "q-category" }, isFinal ? r.final.category : c.category),
        h("p", { class: "muted" }, "Answer revealed"))),
    withPicture(cardVisual(rv.picture, "reveal"),
      h("h2", { class: promptClass(isFinal ? r.final.prompt : c.prompt) }, isFinal ? r.final.prompt : c.prompt),
      optionGrid(options, { correctIndex: rv.correctIndex, counts: rv.counts, animKey: `${code}:${isFinal ? "final" : c.round}` }),
      rv.why ? h("p", { class: "why-line" }, h("strong", null, "Why: "), rv.why) : null),
    h("section", { class: "panel" }, detail),
    h("div", { class: "host-footer" }, h("span"), btn(isFinal ? "Final standings" : "Leaderboard", () => transition(next))));
}

// ----- Leaderboard -----
/** Identifies one turn's score change, so its animation plays once. */
const turnKey = (r) => `${code}:${r.game}:${r.qCount}:${r.wild?.cellId || ""}:${r.status === "final-reveal" || r.final?.wagers ? "final" : ""}`;
function leaderboardScreen(r, ps) {
  const left = (r.board || []).filter((c) => !c.used).length;
  const tm = r.settings?.mode === "teams";
  return h("div", { class: "leaderboard-screen" },
    h("h2", { class: "center" }, "Leaderboard"),
    tm ? h("section", { class: "panel" }, teamTotalsView(ps, r.settings.teamCount, { prevScores: r.prevScores, animKey: turnKey(r) })) : null,
    h("section", { class: "panel" }, animatedLeaderboard(ps, {
      prevRanks: r.prevRanks, prevScores: r.prevScores, gains: r.gains, animKey: turnKey(r),
      showTeams: tm, limit: 10, twoCol: true,
    })),
    h("div", { class: "host-footer" },
      h("span", { class: "muted" }, left ? `${left} card${left === 1 ? "" : "s"} left on the board` : "Board cleared!"),
      hostTools(),
      btn(left ? "Next turn" : hasFinal() ? "Final round" : "Final standings", () => transition(next))));
}

// ----- Wildcards -----
function wheelView(w) {
  const n = WHEEL.length;
  const slice = 360 / n;
  // Wheel slices in the current colour scheme. Slices on the accent colour get dark text.
  const accent = themeColor("--yellow");
  const dark = themeColor("--navy-deep");
  const colors = [themeColor("--navy"), accent, themeColor("--opt-1"), themeColor("--opt-0"), themeColor("--opt-3"), accent, themeColor("--navy-bright"), themeColor("--opt-2")];
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "-102 -102 204 204");
  svg.setAttribute("class", "wheel-svg");
  WHEEL.forEach((s, i) => {
    const a0 = ((i * slice - 90) * Math.PI) / 180;
    const a1 = (((i + 1) * slice - 90) * Math.PI) / 180;
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", `M0 0 L${100 * Math.cos(a0)} ${100 * Math.sin(a0)} A100 100 0 0 1 ${100 * Math.cos(a1)} ${100 * Math.sin(a1)} Z`);
    path.setAttribute("fill", colors[i % colors.length]);
    path.setAttribute("stroke", dark);
    path.setAttribute("stroke-width", "2");
    svg.append(path);
    const text = document.createElementNS(svgNS, "text");
    const mid = (i + 0.5) * slice - 90;
    // Flip labels on the left half so none of them read upside down.
    const flip = Math.cos((mid * Math.PI) / 180) < -0.01 ? " rotate(180)" : "";
    text.setAttribute("transform", `rotate(${mid}) translate(60 0)${flip}`);
    text.setAttribute("text-anchor", "middle");
    text.setAttribute("dominant-baseline", "middle");
    text.setAttribute("font-size", "12");
    text.setAttribute("font-weight", "800");
    const fill = colors[i % colors.length];
    text.setAttribute("fill", fill === accent || fill === themeColor("--opt-2") ? dark : "#ffffff");
    text.textContent = s.short;
    svg.append(text);
  });
  const hub = document.createElementNS(svgNS, "circle");
  hub.setAttribute("r", "12");
  hub.setAttribute("fill", dark);
  hub.setAttribute("stroke", accent);
  hub.setAttribute("stroke-width", "3");
  svg.append(hub);

  const rot = h("div", { class: "wheel-rot" }, svg);
  if (w.wheelIndex != null) {
    const target = 360 * 6 - (w.wheelIndex + 0.5) * slice;
    if (w.stage === "spinning") {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        rot.style.transition = `transform ${SPIN_MS}ms cubic-bezier(0.15, 0.85, 0.25, 1)`;
        rot.style.transform = `rotate(${target}deg)`;
      }));
    } else {
      rot.style.transform = `rotate(${target}deg)`;
    }
  }
  return h("div", { class: "wheel" }, h("div", { class: "wheel-pointer" }), rot);
}

function wildView(r, ps) {
  const w = r.wild;
  const def = WILDCARDS[w.type];
  const by = ps.find((p) => p.id === w.by);
  const parts = [];

  if (w.stage === "choose" && def.needs === "target") {
    const opp = targetsFor(w.type, w.by, ps, r.settings?.mode === "teams");
    parts.push(
      h("p", { class: "muted" }, opp.length
        ? `Waiting for ${by?.name || "the picker"} to choose on their phone… or choose for them:`
        : "Nobody can be chosen right now."),
      h("div", { class: "target-list" }, opp.map((p) => h("button", {
        class: "btn btn-ghost btn-inline", type: "button",
        onclick: () => transition(() => finishWild({ target: p.id })),
      }, avatar(p), h("span", null, p.name), h("span", { class: "muted" }, p.score.toLocaleString())))));
    if (!opp.length) parts.push(btn("Continue", () => transition(() => finishWild({}))));
  }
  if (w.stage === "choose" && w.type === "wheel") {
    parts.push(h("p", { class: "muted" }, `${by?.name || "The picker"} can spin from their phone.`), btn("Spin for them", () => transition(spinWheel)));
  }
  if (w.stage === "spinning") parts.push(h("p", { class: "muted" }, "Spinning…"));
  if (w.stage === "done") {
    parts.push(
      h("p", { class: "wild-summary" }, w.summary || ""),
      h("div", { class: "host-footer" }, h("span"), btn("Play the card’s question", () => transition(next))));
  }

  return h("div", { class: "wild-screen center" },
    h("div", { class: "wild-row" },
      h("div", { class: "wild-card" },
        h("div", { class: "wild-icon" }, icon(def.icon)),
        h("p", { class: "eyebrow" }, "Wildcard"),
        h("h2", null, def.name),
        h("p", null, def.text),
        by ? h("p", { class: "muted small" }, `Found by ${by.name}`) : null),
      w.type === "wheel" ? wheelView(w) : null),
    ...parts);
}

// ----- Final wager -----
function finalWagerView(r) {
  return h("div", { class: "final-screen center" },
    h("p", { class: "eyebrow" }, "Final round"),
    h("h2", { class: "final-category" }, r.final.category),
    h("p", null, "Everyone: choose how much of your score to wager on your phone. Get it right to win your wager, get it wrong to lose it."),
    h("p", { id: "answer-count", class: "muted" }),
    btn("Show the question", () => transition(showFinalQuestion)));
}

// ----- Podium -----
function podiumView(r, ps) {
  const ranked = rankPlayers(ps);
  const tied = ranked.filter((p) => p.rank === 1).length > 1;
  const top = ranked.slice(0, 3);
  const order = [top[1], top[0], top[2]].filter(Boolean);
  const tm = r.settings?.mode === "teams";

  const fresh = once(`podium:${code}:${r.game}:${r.tiebreak?.winner || ""}`);
  if (fresh && !tied && top.length) setTimeout(() => confetti(90), 1500);

  return h("div", { class: `podium-screen center${fresh ? " rising" : ""}` },
    h("h2", null, tied ? "It’s a tie for first!" : "Final standings"),
    tm && ps.length ? h("section", { class: "panel" }, teamTotalsView(ps, r.settings.teamCount)) : null,
    h("div", { class: "podium" }, order.map((p) => h("div", { class: `podium-spot place-${p.rank}` },
      avatar(p, "lg"),
      h("strong", null, p.name),
      h("span", { class: "muted" }, `${p.score.toLocaleString()} pts`),
      h("div", { class: "podium-block" }, ordinal(p.rank))))),
    ranked.length > 3 ? h("section", { class: "panel" }, leaderboardView(ps, { showTeams: tm, from: 3, limit: 8, twoCol: true, twoColAfter: 2 })) : null,
    h("div", { class: "host-footer" },
      tied && tiebreakersOf(BANK).length ? btn("Play the tiebreaker", () => transition(startTiebreak)) : h("span"),
      btn("Play again", () => transition(() => updateDoc(roomRef, { status: "lobby" })), tied ? "btn-ghost" : "btn-primary")));
}

// ----- Tiebreaker -----
function tiebreakView(r, ps) {
  const tb = r.tiebreak;
  const total = (tb.seconds || TIEBREAK_SECONDS) * 1000;
  const deadline = (tb.startedAt || Date.now()) + total;
  return h("div", { class: "question-screen center" },
    h("p", { class: "eyebrow" }, "Tiebreaker: closest guess wins"),
    h("span", { class: "countdown big-count", dataset: { deadline: String(deadline), total: String(total) } }),
    timerBar(deadline, total),
    h("h2", { class: promptClass(tb.prompt) }, tb.prompt),
    h("p", null, tb.uids.map((id) => nameOf(ps, id)).join(" vs ")),
    h("div", { class: "host-footer" }, h("span", { id: "answer-count", class: "muted" }), btn("Reveal now", closeCurrent, "btn-ghost")));
}

function tiebreakRevealView(r, ps) {
  const tb = r.tiebreak;
  return h("div", { class: "question-screen center" },
    h("p", { class: "eyebrow" }, "Tiebreaker"),
    h("h2", { class: promptClass(tb.prompt) }, tb.prompt),
    h("p", { class: "big-answer" }, String(tb.answer)),
    h("ul", { class: "result-list" }, tb.uids.map((id) => {
      const v = tb.results?.[id];
      return h("li", { class: id === tb.winner ? "me" : null },
        h("span", { class: "name" }, nameOf(ps, id)),
        h("span", null, v == null ? "no guess" : `guessed ${v} (off by ${Math.abs(v - tb.answer)})`),
        id === tb.winner ? badge("trophy", "Winner", "badge-gold") : null);
    })),
    h("div", { class: "host-footer" }, h("span"), btn("Final standings", () => transition(next))));
}

const VIEWS = {
  lobby: lobbyView,
  board: boardView,
  question: questionView,
  reveal: revealView,
  leaderboard: leaderboardScreen,
  wild: wildView,
  "final-wager": finalWagerView,
  "final-question": questionView,
  "final-reveal": revealView,
  podium: podiumView,
  tiebreak: tiebreakView,
  "tiebreak-reveal": tiebreakRevealView,
};
