// SPDX-License-Identifier: MIT
// Compare the exact views. Cache admission never substitutes for MM validation.
const compare = typeof process !== 'undefined' && process.versions?.node
  ? globalThis.Buffer?.compare : undefined;

export function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  if (compare) return compare(a, b) === 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
