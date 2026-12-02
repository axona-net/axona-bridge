#!/usr/bin/env node
// fence_door_headroom — 2.196.0, pool I leaves room for a newcomer's door
// channel so make-room at bind can run (east 2026-12-02: I 50/50, 22 offers
// refused "pool-I" from 18:37Z, makeRoomRetires 0).
//
//   A. withDoorHeadroom (pure). Unchanged when pools are not armed, when
//      socket-bootstrap is off (provisionalMax null/0), when there is no mesh
//      cap, or when I already covers cap + provisionalMax. Otherwise I is
//      raised to cap + provisionalMax and H to at least M + I; M and every
//      other field untouched; `raised` names both changes.
//   B. THE KERNEL ACCEPTS IT. makePoolProfile takes the raised pools (M + I ≤
//      H holds) and refuses the unraised I with H too small, proving the H
//      raise is required.
//   C. THE MECHANISM. A real kernel ChannelLedger, enforce on, 50 inbound
//      class-I channels charged: with the production pools (I 50) the next
//      inbound reservation is refused "pool-I"; with the raised pools (I 70)
//      it is granted, and the 70th inbound is the last one granted.
//   D. WIRING (statics). buildUplink passes BRIDGE_MESH_POOLS through
//      withDoorHeadroom with doorProvisionalMax and logs the raise; the bridge
//      node passes provisionalMax only when socket-bootstrap is on.
//
// Mutants (each run by hand 2026-12-02, each caught): drop the H raise → A4, A8, B1;
// raise to cap only (no + provisionalMax) → A4, C2; pass doorProvisionalMax
// unconditionally → D2; skip withDoorHeadroom in buildUplink → D1.
import { readFileSync } from 'node:fs';
import { withDoorHeadroom, poolsFromEnv } from '../src/uplink.js';
import { makePoolProfile } from '@axona/protocol/transport/web/pool_profile.js';
import { ChannelLedger } from '@axona/protocol/transport/web/channel_ledger.js';

let passed = 0, failed = 0;
const check = (label, ok, extra = '') => { console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' ' + extra}`); ok ? passed++ : failed++; };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

console.log('fence_door_headroom: pool I leaves room for door channels (2.196.0)');

// The production east row.
const prod = poolsFromEnv({ BRIDGE_MESH_POOLS: 'M=50,I=50,H=100' }, { meshCap: 50, wsCap: 15 });

// ── A. pure ──────────────────────────────────────────────────────────────
{
  check('A1 pools not armed → unchanged', withDoorHeadroom(null, { meshCap: 50, provisionalMax: 20 }).pools === null);
  check('A2 socket-bootstrap off (provisionalMax null or 0) → unchanged, raised null', withDoorHeadroom(prod, { meshCap: 50, provisionalMax: null }).raised === null && withDoorHeadroom(prod, { meshCap: 50, provisionalMax: 0 }).pools === prod);
  check('A3 no mesh cap → unchanged', withDoorHeadroom(prod, { meshCap: 0, provisionalMax: 20 }).raised === null);
  const r = withDoorHeadroom(prod, { meshCap: 50, provisionalMax: 20 });
  check('A4 I 50, cap 50, provisional 20 → I 70, H 120; raised names both', r.pools.I === 70 && r.pools.H === 120 && JSON.stringify(r.raised) === '{"I":[50,70],"H":[100,120]}', JSON.stringify(r));
  check('A5 M and the other fields are untouched; the input is not mutated', r.pools.M === 50 && r.pools.doorSockets === prod.doorSockets && prod.I === 50 && prod.H === 100);
  check('A6 I already ≥ cap + provisional → unchanged', withDoorHeadroom({ ...prod, I: 80, H: 130 }, { meshCap: 50, provisionalMax: 20 }).raised === null);
  const big = withDoorHeadroom({ ...prod, H: 150 }, { meshCap: 50, provisionalMax: 20 });
  check('A7 H already above M + raised I → H kept', big.pools.I === 70 && big.pools.H === 150);
  const noH = withDoorHeadroom({ M: 50, I: 50 }, { meshCap: 50, provisionalMax: 20 });
  check('A8 H absent → derived M + I before the raise, then raised', noH.pools.H === 120 && noH.raised.H[0] === 100);
}

// ── B. the kernel accepts the raised profile ─────────────────────────────
{
  const r = withDoorHeadroom(prod, { meshCap: 50, provisionalMax: 20 }).pools;
  let p = null; try { p = makePoolProfile({ M: r.M, I: r.I, H: r.H }); } catch (e) { p = String(e); }
  check('B1 makePoolProfile accepts M 50 / I 70 / H 120', p && p.armed === true && p.I === 70 && p.H === 120, JSON.stringify(p));
  check('B2 I 70 with H left at 100 is refused (M + I > H): the H raise is required', throws(() => makePoolProfile({ M: 50, I: 70, H: 100 })));
}

// ── C. the mechanism, on a real kernel ledger ─────────────────────────────
{
  const ledgerFor = (pools) => new ChannelLedger({ enforce: true, pools: makePoolProfile({ M: pools.M, I: pools.I, H: pools.H, cInbound: 4 }) });
  const fill = (L, n) => { for (let i = 0; i < n; i++) { const r = L.reserve({ cls: 'I', dir: 'in' }); if (!r.ok) return i; const t = `t${i}`; L.allocate(t, `m${i}`, 'in', r.token); L.negotiating(t); L.open(t); } return n; };
  const before = ledgerFor(prod);
  const filled = fill(before, 50);
  const r51 = before.reserve({ cls: 'I', dir: 'in' });
  check('C1 production pools: 50 inbound charged, the 51st inbound offer is refused "pool-I" (east today)', filled === 50 && r51.ok === false && r51.why === 'pool-I', JSON.stringify(r51));
  const raised = withDoorHeadroom(prod, { meshCap: 50, provisionalMax: 20 }).pools;
  const after = ledgerFor(raised);
  fill(after, 50);
  const a51 = after.reserve({ cls: 'I', dir: 'in' });
  check('C2 raised pools: with the same 50 charged, the newcomer\'s offer is granted', a51.ok === true, JSON.stringify(a51));
  if (a51.ok) after.release(a51.token);
  const upTo = fill(ledgerFor(raised), 100);
  check('C3 raised pools still bound inbound: exactly 70 granted, the 71st refused', upTo === 70, `granted ${upTo}`);
}

// ── D. wiring ────────────────────────────────────────────────────────────
{
  const up = readFileSync(new URL('../src/uplink.js', import.meta.url), 'utf8');
  const bn = readFileSync(new URL('../src/bridge_axona_node.js', import.meta.url), 'utf8');
  check('D1 buildUplink runs BRIDGE_MESH_POOLS through withDoorHeadroom(…, provisionalMax: doorProvisionalMax) and logs the raise',
    /withDoorHeadroom\(poolsFromEnv\(env, \{ meshCap, wsCap \}\), \{ meshCap, provisionalMax: doorProvisionalMax \}\)/.test(up) && /log\('pools-door-headroom'/.test(up));
  check('D2 the bridge node passes provisionalMax only when socket-bootstrap is on',
    /doorProvisionalMax: this\._sb\.on \? this\._sb\.provisionalMax : null/.test(bn));
}

console.log(`\nfence_door_headroom: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
