/**
 * MASH — seeded RNG.
 *
 * PURE by contract (AGENTS.md): no DOM, no clock, no Math.random. Everything here is a function of
 * its seed, so a session replays exactly from the seed it printed. Time and seeds are always
 * injected by the caller; main.js owns the Date.now()/location reads.
 *
 * mulberry32 rather than xoshiro128**: same quality for our purposes, 32 bits of state instead of
 * 128, and it can be seeded from a string with a few lines instead of a table. Determinism is the
 * point — a toddler's ?seed=mash must produce the same show every time.
 */

/**
 * xmur3: stable string -> uint32 mixer. Pure arithmetic on char codes, so the same string hashes to
 * the same seed on every engine and every run (unlike anything relying on object key order).
 */
function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^= h >>> 16) >>> 0;
  };
}

/** mulberry32 generator: next() -> float in [0,1). */
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Normalise a seed of any supported shape to a uint32. Non-negative integers pass through. */
export function toSeedNumber(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed) && seed >= 0) {
    return Math.floor(seed) >>> 0;
  }
  if (typeof seed === 'string') return xmur3(seed)();
  if (seed === undefined || seed === null) return 0x9e3779b9;
  return xmur3(String(seed))();
}

/**
 * Pull a seed token out of a query string or fragment, e.g. "?seed=mash", "#mash", "seed=42".
 *
 * Takes the raw string, not `location` — this module never touches the DOM, so the caller does the
 * `location.search` read and hands us the text. Returns null when there is no seed to find.
 */
export function resolveSeed(searchOrHash) {
  if (typeof searchOrHash !== 'string' || searchOrHash === '') return null;
  /* Strip leading ? or #, then any key=value noise, and keep the token after `seed=`. */
  const text = searchOrHash.replace(/^[?#&]+/, '');
  const match = text.match(/(?:^|[?&#])seed(?:=([^&#]*))?/i);
  if (match) {
    const token = (match[1] ?? '').trim();
    if (token === '') return null;
    /* All-digit seeds stay numeric so ?seed=42 replays as 42 and not as a hash of "42". */
    return /^\d+$/.test(token) ? Number(token) >>> 0 : xmur3(token)();
  }
  /*
   * No `seed=` key: only accept a bare token, which is what a `#mash` fragment looks like. A query
   * string of unrelated params (?calm=1&quality=0.5) must NOT become a seed, or every other URL
   * knob would silently change the show and make "same seed, same show" a lie.
   */
  if (/[=?&]/.test(text)) return null;
  const bare = text.trim();
  if (bare === '') return null;
  return /^\d+$/.test(bare) ? Number(bare) >>> 0 : xmur3(bare)();
}

/**
 * Create an RNG stream. `seed` is a non-negative integer or any string (hashed).
 *
 * Returns { next, range, int, pick, chance, fork, seed }. `origin` is kept so fork() is a function
 * of the *seed*, not of how many draws the parent has already made — two components that each fork
 * the same label get the same stream no matter who drew first.
 */
export function createRng(seed) {
  const origin = toSeedNumber(seed);
  const label = typeof seed === 'string' ? seed : String(seed);
  let state = origin;
  const next = mulberry32(state);

  const rng = {
    /** Raw float in [0,1). */
    next,
    /** Uniform float in [a,b). */
    range: (a, b) => a + next() * (b - a),
    /** Uniform integer in [0,n). */
    int: (n) => Math.floor(next() * n),
    /** One element of arr, or undefined for an empty array. */
    pick: (arr) => (arr.length === 0 ? undefined : arr[Math.floor(next() * arr.length)]),
    /** True with probability p (p<=0 is never, p>=1 is always). */
    chance: (p) => next() < p,
    /**
     * An independent, reproducible substream. Ambient attract-mode bursts use this so they never
     * perturb input-burst randomness: the two streams stay independent no matter how they interleave.
     */
    fork: (subLabel) => createRng(`${label}:${subLabel}`),
    /** The seed this stream was created from (the numeric origin, for display/replay). */
    get origin() {
      return origin;
    },
    /** The seed as given, for showing in the parent panel. */
    get label() {
      return label;
    },
  };
  return rng;
}