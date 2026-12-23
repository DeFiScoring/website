// Synthetic module for the INT-009 coverage tests. Line numbers matter.
export function classify(n) {
  if (n > 10) {
    return "big";
  }
  return "small";
}

export function unused() {
  return "never called";
}

/* a block comment
   spanning lines */
export const half = (n) => n / 2;
