// fence_obliged_peers.mjs — the mesh's protection resolver must be able to read the peer.
// Uses the KERNEL's own resolver (makeProtectionResolver), not a copy.
//   A. Before the reader is installed, every bound channel reads PROTECTED (the 2.204.0 defect's shape).
//   B. After installObligedPeers, only the peers the reader names are protected.
//   C. A reader that throws reads as protected (fail closed is kept).
//   D. A transport without the hook, or a peer without the reader, is reported false and logged.
//   E. The bridge calls it where the uplink comes up, and reports it in the door reserve status.
import { readFileSync } from 'node:fs';
import { makeProtectionResolver } from '@axona/protocol/transport/web/mesh_degree.js';
import { installObligedPeers } from '../src/obliged_peers.js';

let passed = 0, failed = 0;
const check = (label, ok, extra = '') => { console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' ' + extra}`); ok ? passed++ : failed++; };
const hex = (n) => n.toString(16).padStart(66, '0');

// A stand-in for the uplink's webTransport: the same two surfaces the kernel builds
// (index.js: `let obligedPeersFn`, `composite.setObligedPeers`, and the resolver's provider).
function meshTransport(bindings) {
  let fn = null;
  const t = { nodeIdFor: (meshId) => bindings.get(meshId) ?? null, setObligedPeers: (f) => { fn = (typeof f === 'function') ? f : null; } };
  t.isProtected = makeProtectionResolver({ transport: () => t, provider: () => fn });
  return t;
}
const ids = []; const bindings = new Map();
for (let i = 0; i < 12; i++) { const id = (0x89n << 256n) | BigInt(1000 + i); ids.push(id); bindings.set(`m${i}`, id); }

console.log('A. no reader installed');
{
  const t = meshTransport(bindings);
  check('all 12 bound channels read protected', ids.every((_, i) => t.isProtected(`m${i}`, 1) === true));
}
console.log('B. reader installed');
{
  const t = meshTransport(bindings); const logs = [];
  const peer = { protectedPeers: () => new Set(ids.slice(0, 5).map(hex)) };
  const ok = installObligedPeers(t, peer, (e) => logs.push(e));
  check('install returns true and logs it', ok === true && logs.includes('obliged-peers-installed'), JSON.stringify(logs));
  const prot = ids.map((_, i) => t.isProtected(`m${i}`, 2));
  check('the 5 named peers are protected', prot.slice(0, 5).every((v) => v === true), JSON.stringify(prot));
  check('the other 7 are NOT protected', prot.slice(5).every((v) => v === false), JSON.stringify(prot));
  check('an unbound channel still reads protected', t.isProtected('unknown', 2) === true);
}
console.log('C. a reader that throws');
{
  const t = meshTransport(bindings);
  installObligedPeers(t, { protectedPeers: () => { throw new Error('boom'); } });
  check('every channel reads protected', ids.every((_, i) => t.isProtected(`m${i}`, 3) === true));
}
console.log('D. missing surfaces');
{
  const logs = [];
  check('transport without the hook: false', installObligedPeers({}, { protectedPeers: () => new Set() }, (e, d) => logs.push(`${e}:${d?.why}`)) === false);
  check('peer without the reader: false', installObligedPeers(meshTransport(bindings), {}, (e, d) => logs.push(`${e}:${d?.why}`)) === false);
  check('both are logged with a reason', logs.join(',') === 'obliged-peers-missing:transport-has-no-hook,obliged-peers-missing:peer-has-no-reader', logs.join(','));
}
console.log('E. the bridge wires it');
{
  const src = readFileSync(new URL('../src/bridge_axona_node.js', import.meta.url), 'utf8');
  const up = src.indexOf('this._uplink = built;'); const call = src.indexOf('installObligedPeers(built.transport, this._peer, this._log)');
  check('called right after the uplink is set', up > 0 && call > up && call - up < 600, `${up} ${call}`);
  check('reported as protectionReader in the door reserve status', src.includes('protectionReader: this._obligedInstalled === true'));
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
