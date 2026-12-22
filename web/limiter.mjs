// Slows down password guessing with token buckets: one per client address, and a larger one
// for everybody together. Only the login form uses it, so existing sessions never notice.
const PER_ADDRESS = { size: 5, refillMs: 60 * 1000 };
const OVERALL = { size: 30, refillMs: 5 * 1000 };

class Bucket {
  constructor({ size, refillMs }, now) {
    Object.assign(this, { size, refillMs, tokens: size, at: now });
  }
  fill(now) {
    this.tokens = Math.min(this.size, this.tokens + (now - this.at) / this.refillMs);
    this.at = now;
    return this.tokens;
  }
  wait() {
    return Math.max(1, Math.ceil(((1 - this.tokens) * this.refillMs) / 1000));
  }
}

// One IPv6 customer has at least a /64 to pick addresses from.
export function addressKey(address) {
  const v4 = address.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1];
  if (!address.includes(":")) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export class AttemptLimiter {
  constructor(now) {
    this.now = now;
    this.overall = new Bucket(OVERALL, now());
    this.byAddress = new Map();
  }

  // Pays for an attempt up front, so parallel guesses can't slip through together.
  // { wait } is the number of seconds to wait when there is none left, else 0.
  take(address) {
    const now = this.now();
    for (const [k, b] of this.byAddress) if (b.fill(now) >= b.size) this.byAddress.delete(k);
    const key = addressKey(address);
    const own = this.byAddress.get(key) || new Bucket(PER_ADDRESS, now);
    if (own.tokens < 1) return { wait: own.wait() };
    if (this.overall.fill(now) < 1) return { wait: this.overall.wait() };
    own.tokens -= 1;
    this.overall.tokens -= 1;
    this.byAddress.set(key, own);
    return { wait: 0 };
  }

  succeed(address) {
    this.byAddress.delete(addressKey(address));
    this.overall.tokens = Math.min(this.overall.size, this.overall.tokens + 1);
  }
}
