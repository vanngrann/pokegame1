// "Zoom In" and "Pixel Vision": two columns of who's-that-Pokémon questions built from the
// official artwork each game. Zoom In shows a close-up of one part of the Pokémon (an ear, a
// tail, a leg); Pixel Vision shows the whole Pokémon as big square pixels. Higher values zoom
// in closer or use fewer, bigger pixels. If the artwork can't be loaded, hand-written
// questions fill in.
import { DEX, dexEntry, artUrl } from "./pokedex.js";
import { shuffle } from "./game.js";

export const ZOOM_CATEGORY = "Zoom In";
export const PIXEL_CATEGORY = "Pixel Vision";
const GIVE_UP_MS = 7000;

// How strong each level is. ZOOM: how many times bigger than the full picture.
// PIXEL: how many squares across the picture (fewer is harder). Level 6 is for the final round.
// The artwork is 475 pixels wide, so past about 4x a close-up turns to mush.
export const ZOOM = { 1: 1.8, 2: 2.2, 3: 2.7, 4: 3.2, 5: 3.8, 6: 4.4 };
export const PIXEL = { 1: 16, 2: 11, 3: 8, 4: 6, 5: 5, 6: 4 };

// Who can appear. 100 and 200 use household names; 300 and up use Pokémon most fans know,
// with plenty from the newer games. Names must match the Pokédex in pokedex.js exactly.
export const FAMOUS = [
  "Pikachu", "Charizard", "Bulbasaur", "Squirtle", "Charmander", "Eevee", "Snorlax", "Gengar",
  "Mewtwo", "Mew", "Jigglypuff", "Psyduck", "Meowth", "Lucario", "Greninja", "Gyarados",
  "Dragonite", "Lapras", "Magikarp", "Ditto", "Vaporeon", "Umbreon", "Sylveon", "Togepi",
  "Mimikyu", "Rayquaza", "Lugia", "Garchomp", "Blastoise", "Venusaur", "Machamp", "Onix",
  "Slowpoke", "Cubone", "Vulpix", "Arcanine", "Piplup", "Mudkip", "Rowlet", "Totodile",
  "Sprigatito", "Fuecoco", "Quaxly", "Koraidon", "Miraidon", "Wooper", "Chikorita", "Tepig",
];
export const WELL_KNOWN = [
  // Gen 1 to 4
  "Alakazam", "Scyther", "Aerodactyl", "Kangaskhan", "Tauros", "Ninetales", "Poliwrath", "Golem",
  "Ampharos", "Togekiss", "Tyranitar", "Scizor", "Heracross", "Houndoom", "Steelix", "Feraligatr",
  "Typhlosion", "Meganium", "Ho-Oh", "Suicune", "Celebi", "Absol", "Gardevoir", "Salamence",
  "Metagross", "Flygon", "Altaria", "Milotic", "Blaziken", "Swampert", "Sceptile", "Aggron",
  "Sableye", "Wailord", "Kyogre", "Groudon", "Luxray", "Infernape", "Empoleon", "Torterra",
  "Staraptor", "Lopunny", "Weavile", "Rotom", "Giratina", "Dialga", "Palkia", "Darkrai", "Gallade",
  // Gen 5 to 7
  "Zoroark", "Chandelure", "Haxorus", "Hydreigon", "Volcarona", "Excadrill", "Krookodile", "Scrafty",
  "Talonflame", "Aegislash", "Goodra", "Noivern", "Hawlucha", "Pangoro", "Decidueye", "Incineroar",
  "Primarina", "Lycanroc", "Toucannon", "Golisopod", "Mudsdale",
  // Gen 8
  "Dragapult", "Corviknight", "Cinderace", "Rillaboom", "Inteleon", "Toxtricity", "Grimmsnarl",
  "Hatterene", "Alcremie", "Wooloo", "Yamper", "Frosmoth", "Duraludon", "Zacian", "Zamazenta", "Eternatus",
  // Gen 9
  "Meowscarada", "Skeledirge", "Quaquaval", "Tinkaton", "Ceruledge", "Armarouge", "Gholdengo",
  "Kingambit", "Annihilape", "Pawmot", "Maushold", "Palafin", "Clodsire", "Farigiraf", "Dudunsparce",
  "Wiglett", "Lechonk", "Fidough", "Tatsugiri", "Ogerpon", "Terapagos", "Pecharunt", "Glimmora",
  "Baxcalibur", "Garganacl", "Lokix", "Bellibolt", "Revavroom", "Cyclizar", "Orthworm",
];

const POOLS = { 1: FAMOUS, 2: FAMOUS, 3: WELL_KNOWN, 4: WELL_KNOWN, 5: WELL_KNOWN, 6: WELL_KNOWN };

// Used for any level the artwork couldn't supply.
const ZOOM_FALLBACK = {
  1: { prompt: "This Pokémon’s tail has a flame on its tip.", answer: "Charmander", wrong: ["Squirtle", "Bulbasaur", "Pikachu"] },
  2: { prompt: "This Pokémon has a leaf on its head and a seed bulb on its back.", answer: "Bulbasaur", wrong: ["Oddish", "Chikorita", "Sprigatito"] },
  3: { prompt: "This Pokémon’s tail is shaped like a lightning bolt.", answer: "Pikachu", wrong: ["Raichu", "Pichu", "Pawmi"] },
  4: { prompt: "This Gen 9 Pokémon carries a huge hammer it builds from scrap metal.", answer: "Tinkaton", wrong: ["Gholdengo", "Kingambit", "Garganacl"] },
  5: { prompt: "This Pokémon evolves from Bisharp after defeating three Bisharp that hold a Leader’s Crest.", answer: "Kingambit", wrong: ["Gholdengo", "Annihilape", "Tinkaton"] },
};
const PIXEL_FALLBACK = {
  1: { prompt: "This round, yellow Pokémon is the face of the franchise.", answer: "Pikachu", wrong: ["Psyduck", "Jolteon", "Pawmi"] },
  2: { prompt: "This huge, sleepy Pokémon often blocks the road.", answer: "Snorlax", wrong: ["Munchlax", "Wailord", "Slaking"] },
  3: { prompt: "This Gen 9 starter is a Fire-type crocodile that loves to eat.", answer: "Fuecoco", wrong: ["Totodile", "Charmander", "Sobble"] },
  4: { prompt: "This Gen 9 Pokémon is made of 1,000 coins.", answer: "Gholdengo", wrong: ["Gimmighoul", "Meowth", "Perrserker"] },
  5: { prompt: "This Legendary Pokémon is the mascot of Pokémon Scarlet.", answer: "Koraidon", wrong: ["Miraidon", "Terapagos", "Ogerpon"] },
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/** Three wrong answers. Harder levels pick Pokémon that share a type with the answer. */
function wrongNames(answer, level, pool) {
  const me = dexEntry(answer);
  const others = pool.filter((n) => n !== answer);
  if (level <= 2 || !me) return shuffle(others).slice(0, 3);
  const sharesType = (n) => dexEntry(n)?.types.some((t) => me.types.includes(t));
  let near = others.filter(sharesType);
  if (near.length < 3) {
    // Look across the whole Pokédex for fully evolved Pokémon of the same type.
    near = [...near, ...DEX.filter((p) => p[4] === "F" && p[1] !== answer && p[3].split("/").some((t) => me.types.includes(t))).map((p) => p[1])];
  }
  const picked = shuffle([...new Set(near)]).slice(0, 3);
  return picked.length === 3 ? picked : shuffle(others).slice(0, 3);
}

/** Loads an image the host can read pixel by pixel. Resolves to the image, or null. */
function loadImage(src, ms = 5000) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    const done = (v) => { clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => done(null), ms);
    img.onload = () => done(img);
    img.onerror = () => done(null);
    img.src = src;
  });
}

/**
 * Picks the close-up for Zoom In: a window `1/scale` of the picture wide, centred near the
 * edge of the Pokémon's outline far from its middle (where ears, tails, wings and legs are),
 * and showing a fair share of the Pokémon rather than empty background.
 * Returns { x, y } (window centre, 0 to 1).
 */
export function pickCloseUp(img, scale) {
  const N = 160;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = N;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, N, N);
  const alpha = ctx.getImageData(0, 0, N, N).data; // throws if the image isn't readable
  const solid = (x, y) => x >= 0 && y >= 0 && x < N && y < N && alpha[(y * N + x) * 4 + 3] > 60;

  let cx = 0, cy = 0, count = 0;
  const edge = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (!solid(x, y)) continue;
      cx += x; cy += y; count++;
      if (!solid(x + 1, y) || !solid(x - 1, y) || !solid(x, y + 1) || !solid(x, y - 1)) edge.push([x, y]);
    }
  }
  if (count < 50 || !edge.length) return { x: 0.5, y: 0.5 };
  cx /= count; cy /= count;

  // The outline points furthest from the middle are the tips of ears, tails, wings and feet.
  const far = edge
    .map(([x, y]) => ({ x, y, d: Math.hypot(x - cx, y - cy) }))
    .sort((a, b) => b.d - a.d)
    .slice(0, Math.max(10, Math.floor(edge.length * 0.3)));

  const win = 1 / scale;           // window size, as a share of the picture
  const half = win / 2;
  const coverage = (x, y) => {      // share of the window that is Pokémon, not background
    const x0 = Math.floor((x - half) * N), y0 = Math.floor((y - half) * N), w = Math.ceil(win * N);
    let n = 0, t = 0;
    for (let j = 0; j < w; j += 2) for (let i = 0; i < w; i += 2) { t++; if (solid(x0 + i, y0 + j)) n++; }
    return t ? n / t : 0;
  };
  const clamp = (v) => Math.min(1 - half, Math.max(half, v));

  let best = null;
  for (let tries = 0; tries < 40; tries++) {
    const p = pick(far);
    // Step from the tip back toward the middle so the window holds the part, not just its tip.
    const dx = cx - p.x, dy = cy - p.y, len = Math.hypot(dx, dy) || 1;
    const step = win * N * 0.32;
    const x = clamp((p.x + (dx / len) * step) / N);
    const y = clamp((p.y + (dy / len) * step) / N);
    const c = coverage(x, y);
    const score = Math.abs(c - 0.62);
    if (!best || score < best.score) best = { x, y, score };
    if (c >= 0.45 && c <= 0.85) break;
  }
  return { x: Number(best.x.toFixed(3)), y: Number(best.y.toFixed(3)) };
}

/**
 * The picture for a Pokémon in "zoom" or "pixel" mode at a level (1 to 6).
 * Resolves to { src, name, mode, level, scale?, x?, y?, blocks? } or null if the art won't load.
 */
export async function artPicture(name, mode, level) {
  const entry = dexEntry(name);
  if (!entry) return null;
  const src = artUrl(entry.id);
  const img = await loadImage(src);
  if (!img) return null;
  const pic = { src, name: entry.name, mode, level };
  if (mode === "pixel") {
    pic.blocks = PIXEL[level] || PIXEL[3];
  } else {
    pic.scale = ZOOM[level] || ZOOM[3];
    let spot = { x: 0.5, y: 0.5 };
    try { spot = pickCloseUp(img, pic.scale); } catch { /* unreadable image: zoom on the middle */ }
    Object.assign(pic, spot);
  }
  return pic;
}

const PROMPTS = {
  zoom: { 1: "Who’s that Pokémon?", 2: "Who’s that Pokémon?", 3: "Zoom in: whose part is this?", 4: "Zoom in: whose part is this?", 5: "Up close: who’s that Pokémon?" },
  pixel: { 1: "Who’s that Pokémon?", 2: "Who’s that Pokémon?", 3: "Pixel Vision: who’s that Pokémon?", 4: "Pixel Vision: who’s that Pokémon?", 5: "Barely a pixel: who’s that Pokémon?" },
};

async function artQuestion(mode, level, name) {
  const pool = POOLS[level];
  const picture = await artPicture(name, mode, level);
  if (!picture) return null;
  return { level, prompt: PROMPTS[mode][level], answer: picture.name, wrong: wrongNames(picture.name, level, pool), picture };
}

async function buildColumn(mode, name, fallback) {
  // Five different Pokémon, one per level.
  const used = new Set();
  const choose = (level) => {
    const options = POOLS[level].filter((n) => !used.has(n) && dexEntry(n));
    const n = pick(options);
    used.add(n);
    return n;
  };
  const names = [1, 2, 3, 4, 5].map(choose);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), GIVE_UP_MS));
  const made = await Promise.all(names.map((n, i) =>
    Promise.race([artQuestion(mode, i + 1, n).catch(() => null), timeout])));
  const questions = made.map((q, i) => q || { level: i + 1, ...fallback[i + 1] });
  return { name, note: null, questions, fromDatabase: made.filter(Boolean).length };
}

/** This game's Zoom In column. Never throws; takes at most GIVE_UP_MS. */
export const buildZoomCategory = () => buildColumn("zoom", ZOOM_CATEGORY, ZOOM_FALLBACK);
/** This game's Pixel Vision column. Never throws; takes at most GIVE_UP_MS. */
export const buildPixelCategory = () => buildColumn("pixel", PIXEL_CATEGORY, PIXEL_FALLBACK);
