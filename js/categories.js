// Every category the host can put on the board: the hand-written ones in questions.js plus
// the ones built fresh each game. The host picks MIN_COLUMNS to MAX_COLUMNS of them in the
// lobby's Customize screen.
import { BANK } from "./questions.js";
import { pickDeck, MIN_COLUMNS, MAX_COLUMNS } from "./game.js";
import { buildCardCategory, buildPriceCategory } from "./generated.js";
import { buildZoomCategory, buildPixelCategory } from "./artwork.js";
import { buildOddCategory } from "./oddoneout.js";

// Built from online databases each game. `build` resolves to { name, note, questions }.
export const GENERATED = [
  { id: "zoom-in", name: "Zoom In", blurb: "A close-up of one part of a Pokémon: an ear, a tail, a wing. Higher values zoom in closer.", build: buildZoomCategory },
  { id: "pixel", name: "Pixel Vision", blurb: "Name the Pokémon from big square pixels. Higher values have fewer, bigger pixels.", build: buildPixelCategory },
  { id: "odd-one-out", name: "Odd One Out", blurb: "Four Pokémon, one doesn’t belong: type, region, Legendary or evolution. The reveal says why.", build: buildOddCategory },
  { id: "card-spotter", name: "Card Spotter", blurb: "Real cards: name the Pokémon, the series, the set or the artist.", build: buildCardCategory },
  { id: "price-check", name: "Price Check", blurb: "Guess what a real card sells for, raw, from live market prices.", build: buildPriceCategory },
];

/** Every category: { id, name, blurb, generated }. Hand-written first, in questions.js order. */
export function catalog() {
  return [
    ...BANK.categories.map((c) => ({ id: c.id || c.name, name: c.name, blurb: c.blurb || "", generated: false })),
    ...GENERATED.map(({ id, name, blurb }) => ({ id, name, blurb, generated: true })),
  ];
}

// What a new room starts with.
export const DEFAULT_CATEGORIES = ["zoom-in", "odd-one-out", "new-games", "modern-tcg", "graded-sealed", "pixel", "price-check"];

// Older names for categories, so saved settings keep working.
const RENAMED = { blur: "pixel" };

/** The settings' category ids, cleaned up: known ids only, at most MAX_COLUMNS, board order. */
export function selectedCategories(settings) {
  const all = catalog();
  const known = new Set(all.map((c) => c.id));
  const wanted = Array.isArray(settings?.categories)
    ? settings.categories.map((id) => RENAMED[id] || id).filter((id) => known.has(id))
    : [];
  const ids = wanted.length >= MIN_COLUMNS ? wanted : DEFAULT_CATEGORIES.filter((id) => known.has(id));
  return all.filter((c) => ids.includes(c.id)).slice(0, MAX_COLUMNS).map((c) => c.id);
}

/**
 * Builds this game's deck for the chosen categories: one question per level from each.
 * Generated columns are built in parallel; each falls back to hand-written questions
 * on its own, so this never fails.
 */
export async function buildDeck(ids) {
  const parts = await Promise.all(ids.map(async (id) => {
    const gen = GENERATED.find((g) => g.id === id);
    if (gen) return gen.build();
    const cat = BANK.categories.find((c) => (c.id || c.name) === id);
    return cat ? pickDeck([cat])[0] : null;
  }));
  return parts.filter(Boolean);
}
