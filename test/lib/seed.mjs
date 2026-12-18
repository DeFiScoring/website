// Seeded randomness for property tests (#199).
//
// A test that draws random inputs names its default seed here. Set
// TEST_SEED=<integer> to run it with another seed. Every failure detail
// built with `withSeed()` names the seed in use, and `reproduce()` gives
// the command that replays that exact run.
//
//   import { seeded } from "./lib/seed.mjs";
//   const { rnd, seed, withSeed, reproduce } = seeded("ids", 149);
//   check("…", ok, withSeed({ input }));
//
// The generator is mulberry32: small, fast, and identical on every platform.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Parse a seed override. Returns null for absent; throws for anything not a 32-bit integer. */
export function parseSeed(raw) {
  if (raw == null || raw === "") return null;
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(String(raw).trim())) throw new Error(`TEST_SEED must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`TEST_SEED out of range: ${raw}`);
  return n;
}

export function seeded(suite, defaultSeed, env = process.env) {
  const override = parseSeed(env.TEST_SEED);
  const seed = override ?? defaultSeed;
  const rnd = mulberry32(seed);
  const reproduce = () => `TEST_SEED=${seed} node test/${suite}.mjs`;
  const withSeed = (detail) => ({ seed, reproduce: reproduce(), detail });
  return { rnd, seed, overridden: override != null, withSeed, reproduce };
}
