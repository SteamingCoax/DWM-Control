// What a remote connection may do, as a set of named switches the owner controls.
//
// Reading is always allowed while remote access is on. Everything else belongs to a
// category the app defines ("relays", "presets", ...), and every category is off until
// the owner turns it on, one by one or all at once.

const READ = 'read';

// definition: { keys: ['a', 'b'], labels: { a: 'doing a', b: 'doing b' } }
// A label is a gerund phrase ("switching relays") completing the sentence
// "Not allowed from a remote connection: <label> is turned off on the host."
function createPermissionSet(definition = {}) {
  const keys = Object.freeze([...(definition.keys || [])]);
  for (const key of keys) {
    if (typeof key !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(key) || key === READ || key === 'allowAll') {
      throw new Error(`Invalid permission key: ${key}`);
    }
  }
  const labels = Object.freeze({ ...(definition.labels || {}) });

  function normalize(input) {
    const src = input && typeof input === 'object' ? input : {};
    const out = { allowAll: src.allowAll === true };
    for (const key of keys) out[key] = src[key] === true;
    return out;
  }

  // Per-category view with "allow everything" folded in: what a client is shown.
  function effective(input) {
    const perms = normalize(input);
    const out = {};
    for (const key of keys) out[key] = perms.allowAll || perms[key];
    return out;
  }

  function isAllowed(input, category) {
    if (!category || category === READ) return true;
    const perms = normalize(input);
    if (perms.allowAll) return true;
    return keys.includes(category) && perms[category] === true;
  }

  // The first category in `categories` that is refused, or null.
  function firstRefused(input, categories) {
    for (const category of categories) {
      if (!isAllowed(input, category)) return category;
    }
    return null;
  }

  function refusalMessage(category) {
    const what = labels[category] || 'this action';
    return `Not allowed from a remote connection: ${what} is turned off on the host.`;
  }

  function changed(a, b) {
    const [x, y] = [normalize(a), normalize(b)];
    return ['allowAll', ...keys].some((key) => x[key] !== y[key]);
  }

  return Object.freeze({ keys, labels, normalize, effective, isAllowed, firstRefused, refusalMessage, changed });
}

module.exports = { createPermissionSet, READ };
