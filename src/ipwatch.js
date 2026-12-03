// IP watch: each sub server reports its public and LAN IP addresses when they change, encrypted
// so that only someone with the owners' key can read them — not the database, not this server.
//
//   • The key pair is X25519. Sub servers get the public key with every report answer and seal
//     each record with it (ephemeral X25519 + HKDF-SHA256 + AES-256-GCM): this server stores
//     records it cannot open.
//   • The private key is stored only wrapped with AES-256-GCM under scrypt(owners' key). The owners'
//     key itself is never stored; a wrong key fails the GCM check.
//   • Viewing: an owner sends the key, the private key is unwrapped in memory for that one request,
//     the records are opened and the key is dropped. Forgetting the key = the records are lost
//     (reset makes a new key pair and deletes them).
import crypto from "node:crypto";

export const MIN_KEY = 12;
const MAX_KEY = 256;
const INFO = "watchdog-ipwatch-v1";
const KV_KEY = "ipwatch:key";
const RECORDS = "ipwatch-rec:";
const kvRecords = (serverId) => RECORDS + serverId;
const DEFAULT_KDF = { N: 2 ** 17, r: 8, p: 1 }; // ~128 MB, a few hundred ms
const FAIL_WINDOW_MS = 15 * 60_000;
const MAX_FAILS = 5;

const b64 = (buf) => Buffer.from(buf).toString("base64");
const unb64 = (s) => Buffer.from(String(s || ""), "base64");
const fail = (status, message) => Object.assign(new Error(message), { status });

const rawPublic = (key) => Buffer.from(key.export({ format: "jwk" }).x, "base64url");
const publicFromRaw = (raw) => crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
export const keyId = (raw) => crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);

function scrypt(pass, salt, { N, r, p }) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(String(pass).normalize("NFKC"), salt, 32, { N, r, p, maxmem: 256 * N * r + 32 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))),
  );
}
function aesSeal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv: b64(iv), ct: b64(ct), tag: b64(c.getAuthTag()) };
}
function aesOpen(key, box, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, unb64(box.iv));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(unb64(box.tag));
  return Buffer.concat([d.update(unb64(box.ct)), d.final()]); // throws if the key or data is wrong
}
const boxKey = (shared, epk, rpk) => Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.concat([epk, rpk]), INFO, 32));

/** Encrypt an object for the holder of the private key (what a sub server does). */
export function seal(publicKeyB64, obj) {
  const rpk = unb64(publicKeyB64);
  const eph = crypto.generateKeyPairSync("x25519");
  const epk = rawPublic(eph.publicKey);
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(rpk) });
  const kid = keyId(rpk);
  return { v: 1, kid, epk: b64(epk), ...aesSeal(boxKey(shared, epk, rpk), Buffer.from(JSON.stringify(obj)), `${INFO}|${kid}`) };
}

/** Open a sealed record with the private key. @throws if it isn't for this key or was changed */
export function open(privateKey, publicRaw, blob) {
  const epk = unb64(blob.epk);
  const shared = crypto.diffieHellman({ privateKey, publicKey: publicFromRaw(epk) });
  return JSON.parse(aesOpen(boxKey(shared, epk, publicRaw), blob, `${INFO}|${blob.kid}`).toString("utf8"));
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A sealed record from a sub server, or null if it doesn't look like one. */
export function sanitizeSealed(x) {
  if (!x || typeof x !== "object" || x.v !== 1) return null;
  const ok = (s, min, max) => typeof s === "string" && s.length >= min && s.length <= max && B64.test(s);
  if (typeof x.kid !== "string" || !/^[0-9a-f]{16}$/.test(x.kid)) return null;
  if (!ok(x.epk, 40, 48) || !ok(x.iv, 16, 16) || !ok(x.tag, 24, 24) || !ok(x.ct, 4, 16384)) return null;
  return { v: 1, kid: x.kid, epk: x.epk, iv: x.iv, ct: x.ct, tag: x.tag };
}

export class IpWatch {
  /** @param o.kdf scrypt cost (tests use a small one); o.maxRecords per server */
  constructor(store, { kdf = DEFAULT_KDF, maxRecords = 200 } = {}) {
    this.store = store;
    this.kdf = kdf;
    this.maxRecords = maxRecords;
    this.fails = new Map();
  }

  get keyRecord() {
    return this.store.getKv(KV_KEY);
  }
  get configured() {
    return Boolean(this.keyRecord);
  }
  /** What sub servers need to encrypt: { pub, kid }, or null while no key is set. */
  publicInfo() {
    const k = this.keyRecord;
    return k ? { pub: k.pub, kid: k.kid } : null;
  }

  checkNewKey(key) {
    key = String(key ?? "");
    if ([...key].length < MIN_KEY) throw fail(400, `The key needs at least ${MIN_KEY} characters`);
    if (key.length > MAX_KEY) throw fail(400, "The key is too long");
    return key;
  }

  async wrap(privateKey, key) {
    const salt = crypto.randomBytes(16);
    const der = privateKey.export({ format: "der", type: "pkcs8" });
    const wrapped = aesSeal(await scrypt(key, salt, this.kdf), der, `${INFO}|private`);
    return { kdf: { alg: "scrypt", ...this.kdf, salt: b64(salt) }, priv: wrapped };
  }

  /** First key: make the key pair. */
  async setup(key) {
    if (this.configured) throw fail(409, "IP watch already has a key");
    key = this.checkNewKey(key);
    const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
    const raw = rawPublic(publicKey);
    const now = Date.now() / 1000;
    this.store.setKv(KV_KEY, { v: 1, pub: b64(raw), kid: keyId(raw), ...(await this.wrap(privateKey, key)), created: now, changed: now });
    return this.publicInfo();
  }

  // ---------------------------------------------------------------- wrong keys: 5 per 15 min
  blocked(who) {
    const now = Date.now();
    const list = (this.fails.get(who) || []).filter((t) => now - t < FAIL_WINDOW_MS);
    if (list.length) this.fails.set(who, list);
    else this.fails.delete(who);
    return list.length >= MAX_FAILS;
  }
  failed(who) {
    const list = this.fails.get(who) || [];
    list.push(Date.now());
    this.fails.set(who, list);
  }

  /**
   * Unwrap the private key with the owners' key. @param who [account/ip keys] for the attempt limit
   * @returns {Promise<crypto.KeyObject>} @throws 403 wrong key, 429 too many wrong keys
   */
  async unlock(key, who = []) {
    const k = this.keyRecord;
    if (!k) throw fail(409, "IP watch has no key yet");
    if (who.some((w) => this.blocked(w))) throw fail(429, "Too many wrong keys. Try again in 15 minutes.");
    try {
      const { N, r, p, salt } = k.kdf;
      const der = aesOpen(await scrypt(String(key ?? ""), unb64(salt), { N, r, p }), k.priv, `${INFO}|private`);
      return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    } catch {
      for (const w of who) this.failed(w);
      throw fail(403, "Wrong key");
    }
  }

  /** New owners' key, same key pair: the records stay readable. */
  async changeKey(oldKey, newKey, who = []) {
    newKey = this.checkNewKey(newKey);
    const priv = await this.unlock(oldKey, who);
    this.store.setKv(KV_KEY, { ...this.keyRecord, ...(await this.wrap(priv, newKey)), changed: Date.now() / 1000 });
  }

  /** Forgot the key: drop it and every record (they can't be opened any more). */
  reset() {
    delete this.store.data.kv[KV_KEY];
    for (const id of Object.keys(this.store.data.kv)) if (id.startsWith(RECORDS)) delete this.store.data.kv[id];
    this.store.save();
  }

  // ---------------------------------------------------------------- records
  records(serverId) {
    return this.store.getKv(kvRecords(serverId), []);
  }
  /** Count and time of the last record (no key needed). */
  stats(serverId) {
    const list = this.records(serverId);
    return { count: list.length, last: list.length ? list[list.length - 1].ts : null };
  }

  /**
   * A record from a sub server: { sealed, public_changed, first }.
   * @returns {{ publicChanged: boolean } | null} null = ignored (bad, or not for the current key)
   */
  add(serverId, raw, now = Date.now() / 1000) {
    const k = this.keyRecord;
    const blob = sanitizeSealed(raw?.sealed);
    if (!k || !blob || blob.kid !== k.kid) return null;
    const list = this.records(serverId).slice();
    list.push({ ts: now, ...blob });
    while (list.length > this.maxRecords) list.shift();
    this.store.setKv(kvRecords(serverId), list);
    return { publicChanged: Boolean(raw.public_changed) && !raw.first };
  }

  /** Open every record of a server (newest first). @throws like unlock */
  async read(serverId, key, who = []) {
    const priv = await this.unlock(key, who);
    const raw = unb64(this.keyRecord.pub);
    return this.records(serverId)
      .map((r) => {
        try {
          return { ts: r.ts, ...cleanSnapshot(open(priv, raw, r)) };
        } catch {
          return { ts: r.ts, error: "can't be opened" };
        }
      })
      .reverse();
  }

  removeServer(serverId) {
    this.store.setKv(kvRecords(serverId), null);
  }
}

/** What the website shows from a record (the sub server's content is not trusted blindly). */
function cleanSnapshot(o) {
  const str = (s, n = 64) => (typeof s === "string" ? s.slice(0, n) : null);
  const pub = o && typeof o.public === "object" && o.public ? o.public : {};
  const lan = Array.isArray(o?.lan) ? o.lan.slice(0, 64) : [];
  return {
    public: { v4: str(pub.v4), v6: str(pub.v6) },
    lan: lan.filter((x) => x && typeof x === "object").map((x) => ({ iface: str(x.iface, 32) || "?", addr: str(x.addr) || "?" })),
  };
}
