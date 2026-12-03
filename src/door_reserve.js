// door_reserve.js — a bridge keeps part of its incoming pool free for
// newcomers (Connection-Headroom v0.6, axona-docs 06965ef4; Orion a20b9e5b,
// Aster 45f3ba3d CONCUR). Bridge 2.197.0, kernel 4.161.0.
//
// WHY. On 2026-12-02 east's incoming pool sat at I 50 of 50, every channel a
// relay's. Every newcomer's offer was refused 'pool-I' at OPEN, before the
// bind-time make-room could run, and 832 of 867 newcomers bound by route
// switch, where no room was made at all. David 2026-11-20: "A node must
// always have free space for new connections." David 2026-12-02: a bridge
// keeps 20 percent of its incoming slots free.
//
// WHAT. The ledger's class-I TARGET is I − max(1, ceil(I × fraction)) (40 of
// 50 at 0.2). A relay's offer is refused 'target-I' at the target; a door
// offer (a key this bridge's door minted, its current epoch) may open in the
// reserve up to I. The kernel's restore pass retires one channel per 3 s back
// to the target, through the one retirement step every caller shares, never
// a newcomer inside its trial and never a door client that has not reported
// three other usable peers. A capacity refusal carries retryAfterMs.
//
// DEFAULT ON (David 2026-12-03, process change: "From now on the change we
// are building becomes default on"). BRIDGE_DOOR_RESERVE=0 turns it off; a
// fraction in (0, 1) sets it. The reserve ACTS only when its prerequisites
// hold (reserveArming below); when one is missing the bridge says which at
// start and in /healthz, and runs without the reserve.

export const DOOR_RESERVE_ENV = 'BRIDGE_DOOR_RESERVE';
export const DOOR_RESERVE_DEFAULT = 0.2;
/** retryAfterMs a door attempt is told for a capacity refusal (David 2026-12-02: about two seconds). */
export const DOOR_RETRY_MS = 2000;
/** retryAfterMs a relay refused at the target is told (Orion CH3-4): the pass has stopped, a short retry is a refusal. */
export const TARGET_RETRY_MS = 30_000;

const OFF_VALUES = new Set(['0', 'off', 'false', 'no']);

/**
 * Resolve BRIDGE_DOOR_RESERVE. Unset or empty → ON at 0.2 (the default).
 * 0/off/false/no → off. A number in (0, 1) → on at that fraction. Anything
 * else is refused at start: a typo must not silently change capacity.
 */
export function resolveDoorReserve(env = process.env) {
  const raw = env[DOOR_RESERVE_ENV];
  if (raw === undefined || raw === null || String(raw).trim() === '') return { on: true, fraction: DOOR_RESERVE_DEFAULT, source: 'default' };
  const s = String(raw).trim().toLowerCase();
  if (OFF_VALUES.has(s)) return { on: false, fraction: null, source: 'env' };
  const f = Number(s);
  if (!/^\d*\.?\d+$/.test(s) || !Number.isFinite(f) || f <= 0 || f >= 1) {
    throw new TypeError(`${DOOR_RESERVE_ENV}: must be 0/off or a fraction in (0, 1), got ${JSON.stringify(raw)}`);
  }
  return { on: true, fraction: f, source: 'env' };
}

/**
 * Does the reserve ACT on this bridge? Every prerequisite is named, in order:
 *   socket-bootstrap — door keys exist only with it;
 *   mesh sample      — without it a newcomer never reaches three other peers,
 *                      reports paths 0 and is held for ever (Orion BN-2);
 *   pool profile     — the target lives on the ledger's class-I pool;
 *   ledger enforce   — an unenforced ledger counts refusals and refuses none
 *                      (Aster 45f3ba3d: shown present and enforced).
 * @returns {{ active: boolean, why: string|null }}
 */
export function reserveArming({ reserve, socketBootstrap, meshSample, pools, ledgerEnforced }) {
  if (!reserve?.on) return { active: false, why: 'off' };
  if (!socketBootstrap) return { active: false, why: 'socket-bootstrap-off' };
  if (!meshSample) return { active: false, why: 'mesh-sample-off' };
  if (!pools) return { active: false, why: 'no-pool-profile' };
  if (!ledgerEnforced) return { active: false, why: 'ledger-not-enforced' };
  return { active: true, why: null };
}

/**
 * The sdp-reject hint (v0.6 item 2a). A door attempt refused for any
 * capacity reason is told DOOR_RETRY_MS; a relay refused at the target is
 * told TARGET_RETRY_MS; a relay refused 'inbound' or 'phys' is told
 * DOOR_RETRY_MS as a passive not-before time. Anything else: no hint.
 */
export function doorRetryAfter(why, door) {
  if (door) return (why === 'pool-I' || why === 'inbound' || why === 'phys') ? DOOR_RETRY_MS : null;
  if (why === 'target-I') return TARGET_RETRY_MS;
  if (why === 'inbound' || why === 'phys') return DOOR_RETRY_MS;
  return null;
}
