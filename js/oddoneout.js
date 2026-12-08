// "Odd One Out": four Pokémon, one doesn't belong. Built from the Pokédex data each game, so
// every answer is checked against real types, regions and evolutions. The reveal explains why.
import { DEX, dexEntry, artUrl } from "./pokedex.js";
import { FAMOUS, WELL_KNOWN } from "./artwork.js";
import { shuffle } from "./game.js";

export const ODD_CATEGORY = "Odd One Out";
const REGIONS = { 1: "Kanto", 2: "Johto", 3: "Hoenn", 4: "Sinnoh", 5: "Unova", 6: "Kalos", 7: "Alola", 8: "Galar", 9: "Paldea" };

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const entries = (names) => names.map(dexEntry).filter(Boolean);
// Legendaries only appear in the Legendary rule, so "it's Legendary" is never a second answer.
const famous = () => entries(FAMOUS).filter((p) => !isLegendary(p));
const known = () => entries([...FAMOUS, ...WELL_KNOWN]).filter((p) => !isLegendary(p));
const legendsKnown = () => entries([...FAMOUS, ...WELL_KNOWN]).filter(isLegendary);
const everyone = () => DEX.map((p) => dexEntry(p[1])).filter((p) => p.flag !== "B");
const canEvolve = (p) => p.flag === "" || p.flag === "B";
function isLegendary(p) { return p.flag === "L" || p.flag === "M"; }
const isLegend = isLegendary;

/** Three from `same` plus one from `odd`, all different Pokémon. Null if either is too small. */
function draw(same, odd) {
  const three = shuffle([...same]).slice(0, 3);
  const one = shuffle(odd.filter((p) => !three.some((t) => t.id === p.id)))[0];
  return three.length === 3 && one ? { three, one } : null;
}

// One rule per level, easiest first. Each returns { three, one, why } or null.
const RULES = {
  // 100: three share a type, one doesn't. Famous Pokémon from the same generation.
  1: () => {
    for (let i = 0; i < 30; i++) {
      const pool = famous();
      const type = pick(pick(pool).types);
      const got = draw(pool.filter((p) => p.types.includes(type)), pool.filter((p) => !p.types.includes(type)));
      if (got) return { ...got, why: `${got.one.name} isn’t ${type} type. The other three are.` };
    }
    return null;
  },
  // 200: three from one region, one from another. They all share a type so type won't help.
  2: () => {
    for (let i = 0; i < 40; i++) {
      const pool = known();
      const type = pick(pick(pool).types);
      const typed = pool.filter((p) => p.types.includes(type));
      const gen = pick(typed).gen;
      const got = draw(typed.filter((p) => p.gen === gen), typed.filter((p) => p.gen !== gen));
      if (got) return { ...got, why: `${got.one.name} is from ${REGIONS[got.one.gen]}. The others are from ${REGIONS[gen]}.` };
    }
    return null;
  },
  // 300: three Legendary or Mythical, one strong-looking Pokémon that isn't.
  3: () => {
    const legends = legendsKnown();
    const tough = known().filter((p) => !isLegend(p) && p.flag === "F");
    const got = draw(legends, tough);
    return got && { ...got, why: `${got.one.name} isn’t a Legendary or Mythical Pokémon. The other three are.` };
  },
  // 400: three can still evolve, one can't (or the other way round).
  // All four from one region, so the region can't be the reason.
  4: () => {
    for (let i = 0; i < 40; i++) {
      const gen = pick([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const pool = known().filter((p) => p.gen === gen);
      const flip = Math.random() < 0.5;
      const done = pool.filter((p) => !canEvolve(p) && !isLegend(p));
      const got = flip ? draw(done, pool.filter(canEvolve)) : draw(pool.filter(canEvolve), done);
      if (got) return { ...got, why: flip ? `${got.one.name} can still evolve. The other three can’t.` : `${got.one.name} can’t evolve any further. The other three can.` };
    }
    return null;
  },
  // 500: three have two types, one has only one (or the other way round). Same region.
  5: () => {
    for (let i = 0; i < 40; i++) {
      const pool = everyone().filter((p) => p.flag === "F");
      const gen = pick([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const inGen = pool.filter((p) => p.gen === gen && known().some((k) => k.id === p.id));
      const flip = Math.random() < 0.5;
      const dual = inGen.filter((p) => p.types.length === 2), single = inGen.filter((p) => p.types.length === 1);
      const got = flip ? draw(single, dual) : draw(dual, single);
      if (got) {
        return { ...got, why: flip
          ? `${got.one.name} has two types (${got.one.types.join("/")}). The other three have just one.`
          : `${got.one.name} has just one type (${got.one.types[0]}). The other three have two.` };
      }
    }
    return null;
  },
};

// Used if a rule can't find four Pokémon (it shouldn't happen with the lists as they are).
const FALLBACK = {
  1: { names: ["Squirtle", "Psyduck", "Gyarados", "Pikachu"], answer: "Pikachu", why: "Pikachu isn’t Water type. The other three are." },
  2: { names: ["Charmander", "Vulpix", "Arcanine", "Fuecoco"], answer: "Fuecoco", why: "Fuecoco is from Paldea. The others are from Kanto." },
  3: { names: ["Mewtwo", "Lugia", "Rayquaza", "Dragonite"], answer: "Dragonite", why: "Dragonite isn’t a Legendary or Mythical Pokémon. The other three are." },
  4: { names: ["Bulbasaur", "Eevee", "Magikarp", "Snorlax"], answer: "Snorlax", why: "Snorlax can’t evolve any further. The other three can." },
  5: { names: ["Charizard", "Gyarados", "Gengar", "Arcanine"], answer: "Arcanine", why: "Arcanine has just one type (Fire). The other three have two." },
};

function asQuestion(level, three, one, why) {
  const four = shuffle([...three, one]);
  const names = four.map((p) => p.name);
  return {
    level,
    prompt: "Which one is the odd one out?",
    answer: one.name,
    wrong: three.map((p) => p.name),
    inOrder: names, // answers stay in the same order as the pictures
    why,
    picture: { mode: "four", srcs: four.map((p) => artUrl(p.id)), names },
  };
}

/** This game's Odd One Out column. Works offline: only the pictures need the internet. */
export async function buildOddCategory() {
  const questions = [1, 2, 3, 4, 5].map((level) => {
    let made = null;
    try { made = RULES[level](); } catch { made = null; }
    if (made) return asQuestion(level, made.three, made.one, made.why);
    const f = FALLBACK[level];
    const all = entries(f.names);
    return asQuestion(level, all.filter((p) => p.name !== f.answer), all.find((p) => p.name === f.answer), f.why);
  });
  return { name: ODD_CATEGORY, note: "Think types, regions, Legendaries and evolutions.", questions };
}
