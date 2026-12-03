import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { Monitor } from "../src/monitor.js";
import { Notifier } from "../src/notifier.js";
import { Store } from "../src/store.js";
import { Accounts } from "../src/accounts.js";
import { EventLog } from "../src/events.js";
import { MemoryBackend } from "../src/db.js";
import { IpWatch, open, seal, sanitizeSealed } from "../src/ipwatch.js";
import { initData, report, testConfig } from "./helpers.js";

const FAST = { kdf: { N: 1024, r: 8, p: 1 } }; // scrypt cost for tests
const KEY = "correct horse battery";
const snap = (v4, lan = "192.168.1.10") => ({ public: { v4, v6: null }, lan: [{ iface: "eth0", addr: lan }] });

test("records are sealed for the key pair: the server can't read them, only the owners' key can", async () => {
  const store = new Store();
  const ipw = new IpWatch(store, FAST);
  assert.equal(ipw.publicInfo(), null);
  await assert.rejects(ipw.setup("short"), /at least 12/);
  const { pub, kid } = await ipw.setup(KEY);
  await assert.rejects(ipw.setup(KEY), /already/);

  // what's stored: no key, no private key in the clear, nothing readable
  const stored = JSON.stringify(store.data.kv);
  assert.ok(!stored.includes(KEY));
  assert.ok(!stored.includes("PRIVATE"));

  const sealed = seal(pub, snap("203.0.113.7"));
  assert.equal(sealed.kid, kid);
  assert.ok(!JSON.stringify(sealed).includes("203.0.113.7"));
  assert.deepEqual(ipw.add("s1", { sealed, public_changed: true, first: true }), { publicChanged: false }); // first record: no alert
  assert.deepEqual(ipw.add("s1", { sealed: seal(pub, snap("203.0.113.8")), public_changed: true }), { publicChanged: true });
  assert.ok(!JSON.stringify(store.data.kv).includes("203.0.113"));

  await assert.rejects(ipw.read("s1", "wrong key here!"), (e) => e.status === 403);
  const recs = await ipw.read("s1", KEY);
  assert.deepEqual(recs.map((r) => r.public.v4), ["203.0.113.8", "203.0.113.7"]); // newest first
  assert.deepEqual(recs[0].lan, [{ iface: "eth0", addr: "192.168.1.10" }]);

  // a changed byte is noticed
  const bad = { ...sealed, ct: Buffer.from(Buffer.from(sealed.ct, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64") };
  const priv = await ipw.unlock(KEY);
  assert.throws(() => open(priv, Buffer.from(pub, "base64"), bad));

  // junk and records for another key are ignored
  assert.equal(ipw.add("s1", { sealed: { v: 1, kid: "zz" } }), null);
  assert.equal(ipw.add("s1", { sealed: { ...sealed, kid: "0123456789abcdef" } }), null);
  assert.equal(sanitizeSealed({ ...sealed, ct: "<script>" }), null);
  assert.equal(ipw.stats("s1").count, 2);
});

test("change the key: same records; reset: key and records gone; 5 wrong keys lock for 15 minutes", async () => {
  const store = new Store();
  const ipw = new IpWatch(store, FAST);
  const { pub } = await ipw.setup(KEY);
  ipw.add("s1", { sealed: seal(pub, snap("198.51.100.1")) });
  await assert.rejects(ipw.changeKey("nope nope nope", "another long key"), (e) => e.status === 403);
  await ipw.changeKey(KEY, "another long key");
  await assert.rejects(ipw.read("s1", KEY), (e) => e.status === 403);
  assert.equal((await ipw.read("s1", "another long key"))[0].public.v4, "198.51.100.1");
  assert.equal(ipw.publicInfo().pub, pub); // same key pair: sub servers keep going

  const who = ["who:x"];
  for (let i = 0; i < 5; i++) await assert.rejects(ipw.unlock("wrong wrong wrong", who), (e) => e.status === 403);
  await assert.rejects(ipw.unlock("another long key", who), (e) => e.status === 429);
  await ipw.unlock("another long key", ["who:y"]); // others aren't locked out

  ipw.reset();
  assert.equal(ipw.configured, false);
  assert.equal(ipw.stats("s1").count, 0);
  assert.deepEqual(Object.keys(store.data.kv).filter((k) => k.startsWith("ipwatch")), []);
});

// ---------------------------------------------------------------- through the HTTP API
let base, http, mon, store, accounts, events, msgs, origLog;
before(async () => {
  origLog = console.log;
  console.log = () => {};
  const cfg = testConfig();
  store = new Store();
  const notifier = new Notifier(null, cfg, store, { batchMs: 0 });
  events = new EventLog(new MemoryBackend(), 30);
  msgs = [];
  const notify = (text, important = false, meta = {}) => {
    msgs.push({ text, kind: meta.kind });
    events.add({ kind: meta.kind || "main", text, server: meta.server || null, important });
  };
  let broadcast = () => {};
  mon = new Monitor(cfg, store, notify, (m) => broadcast(m));
  mon.ipwatch = new IpWatch(store, FAST);
  accounts = new Accounts(store, cfg, null);
  http = createServer(cfg, mon, notifier, async () => ({ status: "up-to-date" }), { events, accounts, notify, botUsername: () => "test_bot" });
  broadcast = http.broadcast;
  await new Promise((r) => http.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${http.server.address().port}`;
});
after(async () => {
  await http.close();
  clearTimeout(store.timer);
  console.log = origLog;
});
const tg = (id) => ({ "X-Telegram-Init-Data": initData(id), "Content-Type": "application/json" });
const call = async (method, path, body, who = 42) => {
  const r = await fetch(base + path, { method, headers: tg(who), body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const agent = (token, extra = {}) =>
  fetch(`${base}/api/agent/report`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ ...report(), ...extra }) }).then((r) => r.json());

test("API: owners set the key and read with it; sub servers get the public key and their address; staff can't", async () => {
  const { server, token } = mon.addServer("pve-1");
  accounts.create({ username: "staffer", role: "staff", telegramId: 7, servers: [server.id] }, "test");

  // no key yet: sub servers get nothing to encrypt with
  let r = await agent(token);
  assert.equal(r.ipwatch, undefined);
  assert.equal((await call("GET", "/api/web/ipwatch")).json.configured, false);
  assert.equal((await call("POST", "/api/web/ipwatch/setup", { key: KEY }, 7)).status, 403); // staff
  assert.equal((await call("POST", "/api/web/ipwatch/setup", { key: "short" })).status, 400);
  assert.equal((await call("POST", "/api/web/ipwatch/setup", { key: KEY })).json.configured, true);

  r = await agent(token);
  assert.equal(r.ipwatch.seen, "127.0.0.1"); // the address the report came from
  assert.match(r.ipwatch.kid, /^[0-9a-f]{16}$/);

  await agent(token, { ipwatch: { sealed: seal(r.ipwatch.pub, snap("203.0.113.7")), public_changed: true, first: true } });
  assert.equal(msgs.filter((m) => m.kind === "ip_change").length, 0); // first record of this key: quiet
  await agent(token, { ipwatch: { sealed: seal(r.ipwatch.pub, snap("203.0.113.9")), public_changed: true } });
  const note = msgs.filter((m) => m.kind === "ip_change");
  assert.equal(note.length, 1);
  assert.match(note[0].text, /public IP changed/);
  assert.ok(!note[0].text.includes("203.0.113")); // the notification never has the address
  await agent(token, { ipwatch: { sealed: seal(r.ipwatch.pub, snap("203.0.113.9", "192.168.1.99")), public_changed: false } });
  assert.equal(msgs.filter((m) => m.kind === "ip_change").length, 1); // LAN only: recorded, no message

  const sid = encodeURIComponent(server.id);
  assert.deepEqual((await call("GET", `/api/web/servers/${sid}/ipwatch`)).json.count, 3);
  assert.equal((await call("GET", `/api/web/servers/${sid}/ipwatch`, undefined, 7)).status, 403);
  assert.equal((await call("POST", `/api/web/servers/${sid}/ipwatch`, { key: KEY }, 7)).status, 403);
  const wrong = await call("POST", `/api/web/servers/${sid}/ipwatch`, { key: "not the key at all" });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error, "Wrong key");
  const ok = await call("POST", `/api/web/servers/${sid}/ipwatch`, { key: KEY });
  assert.deepEqual(ok.json.records.map((x) => x.public.v4), ["203.0.113.9", "203.0.113.9", "203.0.113.7"]);
  assert.equal(ok.json.records[0].lan[0].addr, "192.168.1.99");
  const log = events.events.filter((e) => e.kind === "audit").map((e) => e.text);
  assert.ok(log.some((t) => /wrong IP-watch key/.test(t)));
  assert.ok(log.some((t) => /opened the IP history of pve-1/.test(t)));
  assert.ok(!events.events.some((e) => e.text.includes("203.0.113"))); // never in the history either

  // change the key, then reset: records gone, sub servers told nothing until a new key
  assert.equal((await call("POST", "/api/web/ipwatch/key", { old_key: KEY, new_key: "second long key!" })).status, 200);
  assert.equal((await call("POST", `/api/web/servers/${sid}/ipwatch`, { key: "second long key!" })).json.records.length, 3);
  assert.equal((await call("POST", "/api/web/ipwatch/reset", {})).status, 400);
  assert.equal((await call("POST", "/api/web/ipwatch/reset", { confirm: true })).json.configured, false);
  assert.equal((await agent(token)).ipwatch, undefined);
  assert.equal((await call("GET", `/api/web/servers/${sid}/ipwatch`)).json.count, 0);

  // removing a server drops its records
  await call("POST", "/api/web/ipwatch/setup", { key: KEY });
  const pub = (await agent(token)).ipwatch.pub;
  await agent(token, { ipwatch: { sealed: seal(pub, snap("203.0.113.1")), first: true } });
  assert.equal(mon.ipwatch.stats(server.id).count, 1);
  mon.removeServer(server.id);
  assert.equal(mon.ipwatch.stats(server.id).count, 0);
});
