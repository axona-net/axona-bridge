#!/usr/bin/env node
// fence_door_reserve — 2.197.0, Connection-Headroom v0.6 (axona-docs
// 06965ef4; Orion a20b9e5b, Aster 45f3ba3d CONCUR; David 2026-12-03 build
// word, DEFAULT ON). The bridge half; the kernel half is kernel 4.162.0's
// fence_door_reserve.
//
//   A. resolveDoorReserve: unset → ON at 0.2; 0/off/false/no → off; a
//      fraction in (0, 1) → on; anything else refused at start by name.
//   B. reserveArming: each prerequisite named in order — socket-bootstrap,
//      mesh sample (check 9a, Orion BN-2), pool profile, ledger enforce
//      (Aster 45f3ba3d). All present → active.
//   C. doorRetryAfter: door 2000 on pool-I / inbound / phys; relay 30000 on
//      target-I (CH3-4), 2000 on inbound / phys; nothing else.
//   D. WIRING (statics): startUplink resolves the reserve before the build
//      and passes the fraction only when active; uplink puts iTarget on the
//      profile; _wireDoorMesh installs setReservePolicy with the door-key
//      test of THIS epoch and refuses a kernel without it; with the reserve
//      active a door bind makes no room itself and kicks the restore; the
//      switch path kicks it too; /healthz carries doorReserve.
//   E. A real bridge child with default env reports doorReserve on, and
//      names why it is not acting (no socket-bootstrap there).
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDoorReserve, reserveArming, doorRetryAfter, DOOR_RESERVE_DEFAULT, DOOR_RETRY_MS, TARGET_RETRY_MS } from '../src/door_reserve.js';
import { doorReserveTarget } from '@axona/protocol/transport/web/pool_profile.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
let passed = 0, failed = 0;
const check = (label, ok, extra = '') => { console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' ' + extra}`); ok ? passed++ : failed++; };
const throwsWith = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(String(e?.message)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('fence_door_reserve: a bridge keeps 20 percent of its incoming pool for newcomers (2.197.0, default on)');

// ── A ────────────────────────────────────────────────────────────────────
{
  const d = resolveDoorReserve({});
  check('A1 unset → ON at 0.2, source default (David 2026-12-03: default on)', d.on && d.fraction === 0.2 && d.fraction === DOOR_RESERVE_DEFAULT && d.source === 'default');
  check('A2 "0", "off", "false", "no" → off', ['0', 'off', 'false', 'NO'].every((v) => resolveDoorReserve({ BRIDGE_DOOR_RESERVE: v }).on === false));
  check('A3 "0.25" → on at 0.25', resolveDoorReserve({ BRIDGE_DOOR_RESERVE: '0.25' }).fraction === 0.25);
  check('A4 "1", "1.5", "-0.1", "20%", "x" are refused by name', ['1', '1.5', '-0.1', '20%', 'x'].every((v) => throwsWith(() => resolveDoorReserve({ BRIDGE_DOOR_RESERVE: v }), /BRIDGE_DOOR_RESERVE/)));
  check('A5 the target on the production row: I 50 at 0.2 → 40', doorReserveTarget(50, 0.2) === 40);
}

// ── B ────────────────────────────────────────────────────────────────────
{
  const on = { on: true, fraction: 0.2 };
  const all = { reserve: on, socketBootstrap: true, meshSample: true, pools: true, ledgerEnforced: true };
  check('B1 every prerequisite present → active', reserveArming(all).active === true && reserveArming(all).why === null);
  check('B2 reserve off → inactive "off"', reserveArming({ ...all, reserve: { on: false } }).why === 'off');
  check('B3 socket-bootstrap off → "socket-bootstrap-off"', reserveArming({ ...all, socketBootstrap: false }).why === 'socket-bootstrap-off');
  check('B4 (check 9a, BN-2) mesh sample off → refused "mesh-sample-off"', reserveArming({ ...all, meshSample: false }).active === false && reserveArming({ ...all, meshSample: false }).why === 'mesh-sample-off');
  check('B5 no pool profile → "no-pool-profile"', reserveArming({ ...all, pools: false }).why === 'no-pool-profile');
  check('B6 ledger not enforced → "ledger-not-enforced" (Aster 45f3ba3d)', reserveArming({ ...all, ledgerEnforced: false }).why === 'ledger-not-enforced');
}

// ── C ────────────────────────────────────────────────────────────────────
{
  check('C1 door: pool-I, inbound, phys → 2000', ['pool-I', 'inbound', 'phys'].every((w) => doorRetryAfter(w, true) === DOOR_RETRY_MS) && DOOR_RETRY_MS === 2000);
  check('C2 door: target-I (cannot happen for a door) and others → null', doorRetryAfter('target-I', true) === null && doorRetryAfter('shed', true) === null);
  check('C3 relay: target-I → 30000 (CH3-4); inbound, phys → 2000; pool-I → null', doorRetryAfter('target-I', false) === TARGET_RETRY_MS && TARGET_RETRY_MS === 30000 && doorRetryAfter('inbound', false) === 2000 && doorRetryAfter('phys', false) === 2000 && doorRetryAfter('pool-I', false) === null);
}

// ── D ────────────────────────────────────────────────────────────────────
{
  const bn = readFileSync(join(ROOT, 'src', 'bridge_axona_node.js'), 'utf8');
  const up = readFileSync(join(ROOT, 'src', 'uplink.js'), 'utf8');
  const sv = readFileSync(join(ROOT, 'src', 'server.js'), 'utf8');
  const su = bn.slice(bn.indexOf('async startUplink('), bn.indexOf('_meshTransport() {'));
  check('D1 startUplink resolves the reserve and its arming BEFORE the build, and passes the fraction only when active', su.indexOf('reserveArming(') < su.indexOf('buildUplink({') && /doorReserve: this\._doorReserve\?\.active \? this\._doorReserve\.fraction : null/.test(su));
  check('D2 uplink puts iTarget = doorReserveTarget(I, fraction) on the profile, only with pools and a fraction', /if \(meshPools && Number\.isFinite\(doorReserve\) && doorReserve > 0\) \{\s*meshPools = \{ \.\.\.meshPools, iTarget: doorReserveTarget\(meshPools\.I, doorReserve\) \};/.test(up));
  const wire = bn.slice(bn.indexOf('_wireDoorMesh(t) {'), bn.indexOf('_bindPolicy(nodeId, sub, token) {'));
  check('D3 _wireDoorMesh installs setReservePolicy with THIS epoch\'s door-key test and the retry table, and refuses a kernel without it', /isDoorKey: \(k\) => isOwnDoorKey\(k, epoch\)/.test(wire) && /retryAfterMs: \(why, door\) => doorRetryAfter\(why, door\)/.test(wire) && /lacks mesh\.setReservePolicy/.test(wire));
  const bp = bn.slice(bn.indexOf('_bindPolicy(nodeId, sub, token) {'), bn.indexOf('_onRouteToDoor(nodeId, token) {'));
  const resv = bp.slice(bp.indexOf('if (this._doorReserve?.active) {'), bp.indexOf('const cap = this._arming.meshCap'));
  check('D4 with the reserve active a door bind kicks the restore and makes no room itself (no retireForNewcomer, no budget spend)', /mesh\.kickRestore/.test(resv) && !/retireForNewcomer|_sbBudget/.test(resv) && bp.indexOf("if (!pre.admit) return refuse('gate'") < bp.indexOf('if (this._doorReserve?.active) {'));
  const rd = bn.slice(bn.indexOf('_onRouteToDoor(nodeId, token) {'), bn.indexOf('_onRouteToDoor(nodeId, token) {') + 900);
  check('D5 a SWITCH bind kicks the restore too (DH-1 as v0.6 item 4)', /if \(this\._doorReserve\?\.active\) \{ try \{ this\._meshTransport\(\)\?\.mesh\?\.kickRestore\?\.\(\)/.test(rd));
  check('D7 (Orion DRB-2) the policy carries onRetire: the retired identity and its door connection enter the identity cooldown', /onRetire: \(key, nodeHex\) => \{[\s\S]{0,200}this\._sbRetired\?\.markIdentity\(nodeHex\);[\s\S]{0,200}this\._sbRetired\?\.markConn\(vp\.connId\);/.test(wire));
  check('D6 operator /healthz carries doorReserve', /doorReserve: \(\(\) => \{ try \{ return bridgeNode\.doorReserveStatus\?\.\(\) \?\? null; \}/.test(sv));
}

// ── E ────────────────────────────────────────────────────────────────────
{
  const TOKEN = 'fence-door-reserve-token';
  const port = 45210 + Math.floor(Math.random() * 200);
  const lines = [];
  let started = false;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), LOG_LEVEL: 'info', HEALTHZ_TOKEN: TOKEN, BRIDGE_DIRECTORY: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const attach = (s) => { let rest = ''; s.on('data', (c) => { rest += c.toString(); const ls = rest.split('\n'); rest = ls.pop(); for (const l of ls) { lines.push(l); if (l.includes('"event":"listen"')) started = true; } }); };
  attach(child.stdout); attach(child.stderr);
  try {
    const end = Date.now() + 8000;
    while (!started && Date.now() < end && child.exitCode === null) await sleep(25);
    check('E0 a bridge with default env starts', started);
    let h = null;
    for (let i = 0; i < 20 && started; i++) {
      try { h = await (await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { 'X-Healthz-Token': TOKEN } })).json(); } catch { h = null; }
      if (h?.doorReserve && h.doorReserve.why !== 'not-started') break;
      await sleep(150);
    }
    const dr = h?.doorReserve;
    check('E1 /healthz doorReserve is ON by default and names why it is not acting here', !!dr && dr.on === true && dr.fraction === 0.2 && typeof dr.why === 'string', JSON.stringify(dr));
    const pub = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json().catch(() => ({}));
    check('E2 public /healthz carries nothing of it', !('doorReserve' in pub));
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
  }
}

console.log(`\nfence_door_reserve: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
