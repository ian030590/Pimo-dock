import { inspect } from 'node:util';

export interface Rng {
  int(min: number, max: number): number;
  pick<T>(values: readonly T[]): T;
}

export async function check<T>(options: {
  seed?: number; runs: number; generate(rng: Rng): T;
  shrink?(value: T): Iterable<T>;
}, predicate: (value: T) => void | boolean | Promise<void | boolean>) {
  const seed = Number(process.env.PIMO_TEST_SEED ?? options.seed ?? 501);
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(options.runs) || options.runs < 1) throw Error('invalid seed or run count');
  let state = seed >>> 0;
  const rng: Rng = {
    int(min, max) {
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) throw Error('invalid range');
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return min + Math.floor((state / 2 ** 32) * (max - min + 1));
    },
    pick(values) { return values[this.int(0, values.length - 1)]; }
  };
  async function evaluate(input: T) {
    if (await predicate(input) === false) throw new Error('predicate returned false');
  }
  const origin = (error: Error) => error.stack?.split('\n').find(line => line.trimStart().startsWith('at '));
  const describe = (input: T) => inspect(input, {depth: null, maxArrayLength: null, maxStringLength: null});
  for (let index = 0; index < options.runs; index++) {
    const original = options.generate(rng);
    try { await evaluate(original); }
    catch (error) {
      let shrunk = original, failure = error, attempts = 0;
      while (options.shrink && attempts < 100) {
        let improved = false;
        for (const candidate of options.shrink(shrunk)) {
          if (++attempts > 100) break;
          try { await evaluate(candidate); }
          catch (cause) {
            if (cause instanceof Error && error instanceof Error && cause.name === error.name &&
                origin(cause) === origin(error)) {
              shrunk = candidate; failure = cause; improved = true; break;
            }
          }
        }
        if (!improved) break;
      }
      throw new Error(`seed=${seed} case=${index} original=${describe(original)} shrunk=${describe(shrunk)}`, { cause: failure });
    }
  }
}
