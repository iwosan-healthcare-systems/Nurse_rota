// Three-way merge for repeated setup imports. `base` is what the previous import
// brought in, `theirs` is the new file, `ours` is what this environment has now.
// Anything the file did not change since the previous import keeps this
// environment's value (including edits made here); anything the file changed
// replaces it. With no previous import, the file wins where values differ and
// items only this environment has are kept.
//
// Plain objects merge property by property and lists of identifiable items
// (see keyOf) merge item by item, so one changed shift or ward rule does not
// replace its neighbours. Other values (numbers, strings, plain lists) are taken
// whole.
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function equal(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (!equal(a[k], b[k])) return false;
    return true;
  }
  return false;
}

// keyOf(path, item) returns an item's identity within the list at `path`, or
// null when the list has no identities (it is then merged whole).
//
// A conflict is a value changed both in the file and here since the previous
// import (or removed here and changed in the file). Each is recorded in
// ctx.conflicts as { path, test, live } and decided by ctx.resolve(path):
// "live" keeps this environment's value; anything else takes the file's.
function merge(base, theirs, ours, keyOf = () => null, path = [], ctx = {}) {
  if (equal(theirs, base)) return ours; // unchanged in the file: keep ours
  if (equal(ours, base)) return theirs; // unchanged here, or new in the file
  if (equal(theirs, ours)) return theirs; // changed the same way on both sides
  if (theirs === undefined) return ours; // removed from the file, changed here: keep ours
  if (isObject(theirs) && isObject(ours)) {
    const b = isObject(base) ? base : {};
    const result = {};
    // The file's key order first, then keys only this environment has.
    for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
      const value = merge(b[k], theirs[k], ours[k], keyOf, [...path, k], ctx);
      if (value !== undefined) result[k] = value;
    }
    return result;
  }
  if (Array.isArray(theirs) && Array.isArray(ours)) {
    const b = Array.isArray(base) ? base : [];
    const id = (item) => keyOf(path, item);
    if ([...theirs, ...ours, ...b].every((item) => id(item) != null)) {
      const index = (list) => new Map(list.map((item) => [id(item), item]));
      const [bi, ti, oi] = [index(b), index(theirs), index(ours)];
      const result = [];
      for (const k of new Set([...ti.keys(), ...oi.keys()])) {
        // Removed from the file but changed here since: keep ours.
        const value = ti.has(k)
          ? merge(bi.get(k), ti.get(k), oi.get(k), keyOf, [...path, k], ctx)
          : bi.has(k) && equal(oi.get(k), bi.get(k))
            ? undefined
            : oi.get(k);
        if (value !== undefined) result.push(value);
      }
      return result;
    }
  }
  // Changed on both sides: a conflict for the person importing to decide.
  ctx.conflicts?.push({ path, test: theirs, live: ours === undefined ? null : ours });
  return ctx.resolve?.(path) === "live" ? ours : theirs;
}

// The key a conflict's decision is stored under.
const conflictKey = (path) => JSON.stringify(path);

module.exports = { merge, equal, conflictKey };
