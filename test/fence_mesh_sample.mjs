#!/usr/bin/env node
// fence_mesh_sample — 2.196.0, the bridge introduces a newcomer to its MESH.
//
//   A. RESOLVER. Off unless BRIDGE_MESH_SAMPLE is on; R ignored then. On: R
//      defaults to 8, must be a positive integer, and may not exceed 16 (the
//      most ids a kernel keeps from one list, AxonaPeer BOOTSTRAP_SAMPLE_MAX).
//   B. SAMPLER. Only lowercase 66-hex outside the 0xFF (bridge) region; never
//      the excluded id; never an id the registry already offered; never a
//      duplicate; at most n; uniform enough; empty pool or n 0 → []. Region
//      (MS-2): up to floor(n/2) region-mates lead. Compose (MS-1): mesh first,
//      registry after, no repeats, cut at 16, fromRegistry counts what stays.
//   C. meshPeerIds. Reads the MESH transport's boundPeers (bigints → 66-hex),
//      [] with no mesh transport, [] when boundPeers throws.
//   D. THROUGH A REAL BRIDGE CHILD, flag on, no mesh: the peer-list carries no
//      `graduated` field (nothing to offer), the operator /healthz reports
//      meshSample on, r, lists ≥ 1, noMesh ≥ 1, and no id; the public body
//      carries nothing of it.
//   E. OFF. Flag off: /healthz meshSample is exactly { on: false } and no
//      list carries `graduated`.
//   F. STATICS. Both peer-list sites take their field from
//      introductionSample; the sample never enters `peers`; the P1.b gate
//      reads only the registry part (fromRegistry); on, the function passes
//      the claimed region and composes under MESH_SAMPLE_MAX.
//
// NOT covered here (needs a bridge with a live mesh): a kernel client
// receiving mesh ids and dialing them through the bridge channel. That is the
// testnet trial named in the review request.
//
// Mutants (each run by hand 2026-12-02, each caught): drop the 0xFF filter
// → B1; drop `taken` → B4; read the door transport instead of the mesh → C1;
// write the sample into `peers` → F2; pass the combined length to
// recordIntroduction → F3; allow R 17 → A5. Revision (Orion e9f81bec): drop
// the region reserve → B10; registry before mesh → B14; drop the cut → B14.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { KERNEL_VERSION, WIRE_VERSION } from '@axona/protocol';
import { resolveMeshSample, sampleMeshPeers, composeIntroduction, isMeshCandidate, MeshSampleStats, MESH_SAMPLE_MAX, MESH_SAMPLE_DEFAULTS } from '../src/mesh_sample.js';
import { BridgeAxonaNode } from '../src/bridge_axona_node.js';

let passed = 0, failed = 0;
const check = (label, ok, extra = '') => { console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' ' + extra}`); ok ? passed++ : failed++; };
const throwsWith = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(String(e && e.message)); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hexN = (n, prefix = '89') => prefix + n.toString(16).padStart(64, '0');
const TOKEN = 'fence-token';

let child = null;
function startBridge(port, extraEnv) {
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), LOG_LEVEL: 'info', MIN_PEER_VERSION: KERNEL_VERSION, HEALTHZ_TOKEN: TOKEN,
      BRIDGE_DIRECTORY: 'off', BRIDGE_NURSERY: 'on', HELLO_TIMEOUT_MS: '3000', IDLE_TIMEOUT_MS: '60000', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let started = false;
  const attach = (stream) => { let rest = ''; stream.on('data', (chunk) => { rest += chunk.toString(); const ls = rest.split('\n'); rest = ls.pop(); for (const l of ls) { if (l.includes('"event":"listen"')) started = true; if (process.env.VERBOSE && l.trim()) console.log(`[bridge] ${l}`); } }); };
  attach(child.stdout); attach(child.stderr);
  return { ready: () => started, exited: () => child.exitCode !== null };
}
async function reap() { const c = child; if (!c || c.exitCode !== null) return; const ex = new Promise(r => c.once('exit', r)); try { c.kill('SIGTERM'); } catch {} await Promise.race([ex, sleep(1500)]); if (c.exitCode === null) { try { c.kill('SIGKILL'); } catch {} await ex; } }
async function waitReady(b, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (b.ready()) return true; if (b.exited()) return false; await sleep(25); } return false; }
async function healthz(port) { const r = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { 'X-Healthz-Token': TOKEN } }); return r.json(); }
async function publicHealthz(port) { const r = await fetch(`http://127.0.0.1:${port}/healthz`); return r.json(); }
function rawPeerList(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`); const t = setTimeout(() => { ws.terminate(); reject(new Error('no peer-list')); }, 4000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'client-hello', version: KERNEL_VERSION, wireVersion: WIRE_VERSION, kernelVersion: KERNEL_VERSION })));
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'peer-list') { clearTimeout(t); ws.terminate(); resolve(m); } });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

(async () => {
  console.log('fence_mesh_sample: the bridge offers its mesh peers in `graduated` (2.196.0)');

  // ── A. resolver ────────────────────────────────────────────────────────
  {
    // 2.197.0: DEFAULT ON (David 2026-12-03 process change; the door reserve needs it, Orion BN-2).
    check('A1 absent → ON at R 8 (2.197.0 default)', resolveMeshSample({}).on === true && resolveMeshSample({}).r === 8);
    check('A2 off ("0") ignores a junk R', resolveMeshSample({ BRIDGE_MESH_SAMPLE: '0', BRIDGE_MESH_SAMPLE_R: 'x' }).on === false);
    const d = resolveMeshSample({ BRIDGE_MESH_SAMPLE: 'on' });
    check('A3 on → R defaults to 8', d.on && d.r === 8 && d.r === MESH_SAMPLE_DEFAULTS.r);
    check('A4 "1"/"YES" on, "0"/"off" off; R 16 accepted', resolveMeshSample({ BRIDGE_MESH_SAMPLE: '1' }).on && resolveMeshSample({ BRIDGE_MESH_SAMPLE: 'YES' }).on && !resolveMeshSample({ BRIDGE_MESH_SAMPLE: '0' }).on && !resolveMeshSample({ BRIDGE_MESH_SAMPLE: 'off' }).on && resolveMeshSample({ BRIDGE_MESH_SAMPLE: '1', BRIDGE_MESH_SAMPLE_R: '16' }).r === 16);
    check('A5 R above the kernel cap (16) refuses by name', MESH_SAMPLE_MAX === 16 && throwsWith(() => resolveMeshSample({ BRIDGE_MESH_SAMPLE: '1', BRIDGE_MESH_SAMPLE_R: '17' }), /BRIDGE_MESH_SAMPLE_R.*exceeds 16/));
    check('A6 R typo / 0 / negative refuses by name', ['x', '0', '-1', '1.5', ''].every(v => throwsWith(() => resolveMeshSample({ BRIDGE_MESH_SAMPLE: '1', BRIDGE_MESH_SAMPLE_R: v }), /BRIDGE_MESH_SAMPLE_R/)));
  }

  // ── B. sampler ─────────────────────────────────────────────────────────
  {
    const relays = Array.from({ length: 20 }, (_, i) => hexN(i + 1));
    const bridges = [hexN(900, 'ff'), hexN(901, 'ff')];
    const junk = ['c17', hexN(0xabcdef).toUpperCase(), hexN(6).slice(1), 42, null];
    const all = [...relays, ...bridges, ...junk, relays[0], relays[1]];
    check('B1 isMeshCandidate: relay yes; bridge, upper-case, short, non-string no', isMeshCandidate(relays[0]) && !isMeshCandidate(bridges[0]) && junk.every(j => !isMeshCandidate(j)));
    const s = sampleMeshPeers(all, 8);
    check('B2 ≤ n, distinct, every id a relay (no 0xFF, no junk)', s.length === 8 && new Set(s).size === 8 && s.every(id => relays.includes(id)), JSON.stringify(s));
    check('B3 never the excluded id', Array.from({ length: 50 }).every(() => !sampleMeshPeers(relays, 19, { exclude: relays[3] }).includes(relays[3])));
    const taken = relays.slice(0, 15);
    const s4 = sampleMeshPeers(relays, 8, { taken });
    check('B4 never an id the registry already offered; returns only what is left', s4.length === 5 && s4.every(id => !taken.includes(id)), JSON.stringify(s4));
    check('B5 n above the pool returns the pool once', sampleMeshPeers(relays, 50).length === 20);
    check('B6 empty pool, null pool, n 0, n non-integer → []', sampleMeshPeers([], 8).length === 0 && sampleMeshPeers(null, 8).length === 0 && sampleMeshPeers(relays, 0).length === 0 && sampleMeshPeers(relays, 2.5).length === 0);
    const counts = new Map(); for (let t = 0; t < 400; t++) for (const h of sampleMeshPeers(relays, 3)) counts.set(h, (counts.get(h) || 0) + 1);
    const vals = [...counts.values()];
    check('B7 uniform enough: every relay drawn, max/min under 2.5 over 400 draws of 3 from 20', counts.size === 20 && Math.max(...vals) / Math.min(...vals) < 2.5, JSON.stringify(vals));
    let k = 0; const rand = () => ((k++ * 7919) % 1000) / 1000;
    const a = sampleMeshPeers(relays, 5, { rand }); k = 0; const b = sampleMeshPeers(relays, 5, { rand });
    check('B8 rand is injectable (same sequence → same sample)', JSON.stringify(a) === JSON.stringify(b));
    // MS-2 (Orion e9f81bec): region-mates first, up to floor(n/2).
    const grizzly = Array.from({ length: 4 }, (_, i) => hexN(500 + i, '80'));
    const mixed = [...relays, ...grizzly];
    const okReserve = Array.from({ length: 200 }).every(() => { const r = sampleMeshPeers(mixed, 8, { region: '80' }); return r.length === 8 && r.slice(0, 4).every(id => id.startsWith('80')) && new Set(r).size === 8; });
    check('B10 region "80": the first floor(8/2)=4 slots are all region-mates (200 draws), 8 distinct', okReserve);
    const oneMate = sampleMeshPeers([...relays, grizzly[0]], 8, { region: '80' });
    check('B11 fewer mates than the reserve: the mate leads, the rest fill uniformly, 8 total', oneMate.length === 8 && oneMate[0] === grizzly[0] && oneMate.slice(1).every(id => relays.includes(id)));
    check('B12 region null / malformed / "ff" → plain uniform draw, no throw', [null, 'zz', '8', 'ff', 42].every(rg => sampleMeshPeers(mixed, 8, { region: rg }).length === 8));
    const reserveCap = sampleMeshPeers(mixed, 3, { region: '80' });
    check('B13 odd n: reserve is floor(3/2)=1 mate, 3 total', reserveCap.length === 3 && reserveCap[0].startsWith('80'));
    // MS-1 (Orion e9f81bec): mesh first, registry after, cut at 16.
    const reg16 = Array.from({ length: 16 }, (_, i) => hexN(700 + i, '89'));
    const mesh8 = relays.slice(0, 8);
    const c1 = composeIntroduction(mesh8, reg16, MESH_SAMPLE_MAX);
    check('B14 compose: 8 mesh + 16 registry → 16 ids, mesh first, fromRegistry 8', c1.ids.length === 16 && JSON.stringify(c1.ids.slice(0, 8)) === JSON.stringify(mesh8) && c1.fromRegistry === 8 && c1.ids.slice(8).every(id => reg16.includes(id)));
    const c2 = composeIntroduction(mesh8.slice(0, 3), [mesh8[0], reg16[0]], 16);
    check('B15 compose: a registry id already offered by the mesh is not repeated nor counted', c2.ids.length === 4 && c2.fromRegistry === 1 && new Set(c2.ids).size === 4);
    check('B16 compose: no mesh → registry alone (all counted); empty both → []', composeIntroduction([], reg16.slice(0, 3)).fromRegistry === 3 && composeIntroduction([], []).ids.length === 0);
    const st = new MeshSampleStats(); st.record(0, 0); st.record(3, 10); st.record(0, 10);
    const ss = st.status();
    check('B9 stats: lists, withSample, idsSent, noMesh, last; no id', ss.lists === 3 && ss.withSample === 1 && ss.idsSent === 3 && ss.noMesh === 1 && ss.lastSize === 0 && ss.lastPool === 10 && !JSON.stringify(ss).match(/[0-9a-f]{66}/));
  }

  // ── C. meshPeerIds ─────────────────────────────────────────────────────
  {
    const ids = [0x89n << 256n | 1n, 0xffn << 256n | 2n];
    const fake = { _meshTransport: () => ({ boundPeers: () => [...ids, 'not-a-bigint'] }), _transport: { boundPeers: () => [0x80n << 256n | 9n] } };
    const out = BridgeAxonaNode.prototype.meshPeerIds.call(fake);
    check('C1 reads the MESH transport (not the door), bigints → lowercase 66-hex', out.length === 2 && out.every(h => /^[0-9a-f]{66}$/.test(h)) && out[0].startsWith('89') && out[1].startsWith('ff') && !out.some(h => h.startsWith('80')), JSON.stringify(out));
    check('C2 no mesh transport → []', BridgeAxonaNode.prototype.meshPeerIds.call({ _meshTransport: () => null }).length === 0);
    check('C3 boundPeers throws → []', BridgeAxonaNode.prototype.meshPeerIds.call({ _meshTransport: () => ({ boundPeers: () => { throw new Error('x'); } }) }).length === 0);
  }

  // ── D. real bridge child, flag on, no mesh ───────────────────────────────
  {
    const port = 44110 + Math.floor(Math.random() * 200);
    const b = startBridge(port, { BRIDGE_MESH_SAMPLE: 'on', BRIDGE_MESH_SAMPLE_R: '4' });
    try {
      check('D0 bridge child listens with the flag on', await waitReady(b));
      const pl = await rawPeerList(port);
      check('D1 no mesh → no `graduated` field; `peers` has no 66-hex id', !('graduated' in pl) && Array.isArray(pl.peers) && pl.peers.every(p => !/^[0-9a-f]{66}$/.test(p)), JSON.stringify(pl));
      await sleep(50);
      const h = await healthz(port);
      const m = h.meshSample;
      check('D2 operator /healthz: on, r 4, lists ≥ 1, noMesh ≥ 1, idsSent 0, no id', m && m.on === true && m.r === 4 && m.lists >= 1 && m.noMesh >= 1 && m.idsSent === 0 && !JSON.stringify(m).match(/[0-9a-f]{66}/), JSON.stringify(m));
      const pub = await publicHealthz(port);
      check('D3 public /healthz carries nothing of it', !('meshSample' in pub) && !JSON.stringify(pub).includes('meshSample'));
    } finally { await reap(); }
  }

  // ── E. off (2.197.0: default ON, so OFF is the explicit BRIDGE_MESH_SAMPLE=0) ──
  {
    const port = 44410 + Math.floor(Math.random() * 200);
    const b = startBridge(port, { BRIDGE_MESH_SAMPLE: '0' });
    try {
      check('E0 bridge child listens with the sample turned off', await waitReady(b));
      const pl = await rawPeerList(port);
      check('E1 no `graduated` field', !('graduated' in pl), JSON.stringify(pl));
      const h = await healthz(port);
      check('E2 operator /healthz meshSample is exactly { on: false }', JSON.stringify(h.meshSample) === '{"on":false}', JSON.stringify(h.meshSample));
    } finally { await reap(); }
  }

  // ── F. statics ─────────────────────────────────────────────────────────
  {
    const src = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    const sites = src.match(/const \{ ids: graduatedSample, fromRegistry \} = introductionSample\(id\);/g) || [];
    check('F1 both peer-list sites take the field from introductionSample', sites.length === 2 && !/graduatedRegistry\.sample\(GRADUATED_SAMPLE\.rSample, \{ exclude: connNodeHex\(id\) \}\)/.test(src), `sites ${sites.length}`);
    check('F2 the sample never enters `peers` (every peer-list frame keeps peers: admittedPeers)', !/peers:\s*graduatedSample/.test(src) && !/admittedPeers\s*=\s*admittedPeers\.concat\(graduatedSample/.test(src) && (src.match(/type: 'peer-list', peers: admittedPeers, graduated: graduatedSample/g) || []).length === 2);
    check('F3 the P1.b gate reads only the registry part', (src.match(/recordIntroduction\(conn, admittedPeers, fromRegistry > 0\)/g) || []).length === 2);
    const fn = src.slice(src.indexOf('function introductionSample('), src.indexOf('\n}\n', src.indexOf('function introductionSample(')));
    check('F4 on: introductionSample passes the claimed region and composes mesh-first under MESH_SAMPLE_MAX', /sampleMeshPeers\(pool, MESH_SAMPLE\.r, \{ exclude, region \}\)/.test(fn) && /claimedRegion/.test(fn) && /return composeIntroduction\(fromMesh, fromRegistry, MESH_SAMPLE_MAX\);/.test(fn) && !/fromRegistry\.concat\(fromMesh\)/.test(fn));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async (e) => { console.error(e); await reap(); process.exit(1); });
