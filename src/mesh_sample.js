// mesh_sample.js — the bridge introduces a newcomer to its MESH, not only to
// its door (2.196.0, David 2026-12-02 "Draft the bridge change for review").
//
// WHY. Since socket-is-bootstrap (2.152.0) and Close a Retired Socket
// (kernel 4.136.0) every client retires its socket as soon as its WebRTC
// channel to the bridge binds. The door then holds no one: on 2026-12-02
// 17:32Z both production bridges reported `connections 0`, `boundSockets 0`,
// while east held 48 open mesh channels (the relay fleet) and west 8. The
// nursery introduces from the door's socket table, so a newcomer's peer-list
// carried exactly one entry, the bridge's reserved id. The newcomer bound that
// one channel, was released (4200), and stayed at ONE peer: pex off, fill
// unarmed, no relay dials a newcomer. Probes from two hosts through both
// bridges held one peer for 240 s.
//
// WHAT. Behind BRIDGE_MESH_SAMPLE (default off), every peer-list also carries
// up to R node ids drawn from the bridge's OPEN MESH CHANNELS, in the
// existing `graduated` field. A kernel ≥ 4.135.0 reads that field with
// Bootstrap Sample Dial (AxonaPeer._bootstrapSampleOffer, on by default,
// fill unarmed): it keeps at most 16 lowercase 66-hex ids, skips itself and
// any held peer, and dials each at most twice through a bound peer — the
// bridge channel — using mesh-relayed signalling. An armed client nominates
// the same ids as source `directory`. No client change.
//
// WHAT IT EXCLUDES. Any id in the 0xFF pseudo-region (a bridge; David
// 2026-11-12: no node selects the 0xFF region for anything that would make a
// bridge carry load it should not), the newcomer's own id when the bridge
// knows it, anything that is not lowercase 66-hex.
//
// ORDER AND BOUND (Orion e9f81bec, MS-1 and MS-2). Mesh ids come FIRST, then
// the P1.a registry sample, and the whole field is cut at MESH_SAMPLE_MAX: a
// kernel keeps the first 16, and a live open channel beats a historical door
// graduate. Inside the mesh sample, up to floor(R/2) slots go to ids in the
// newcomer's claimed region, listed first (the kernel dials in order), as the
// nursery orders same-region first (#362); the rest are uniform over the pool.
//
// Nothing here sends a frame or reads a socket: the server supplies the ids.

export const MESH_SAMPLE_ENVS = Object.freeze({
  on: 'BRIDGE_MESH_SAMPLE',
  r:  'BRIDGE_MESH_SAMPLE_R',
});

// The kernel keeps at most BOOTSTRAP_SAMPLE_MAX = 16 ids from one offered
// list (AxonaPeer.js 176). A larger R sends ids the newcomer drops.
export const MESH_SAMPLE_MAX = 16;
export const MESH_SAMPLE_DEFAULTS = Object.freeze({ r: 8 });

const OFF_VALUES = new Set(['0', 'off', 'false', 'no']);
const HEX66 = /^[0-9a-f]{66}$/;
const BRIDGE_REGION_PREFIX = 'ff';

/**
 * Resolve the mesh-sample configuration. OFF unless BRIDGE_MESH_SAMPLE is
 * 1/on/true/yes; off, BRIDGE_MESH_SAMPLE_R is ignored and no frame changes.
 * On, R must be a positive integer no larger than MESH_SAMPLE_MAX (a typo or
 * an R the kernel would truncate refuses at start, not at the first list).
 */
export function resolveMeshSample(env = process.env) {
  // DEFAULT ON (2.197.0, David 2026-12-03 process change; the door reserve
  // needs it, Orion BN-2). 0/off/false/no turns it off.
  const raw = env[MESH_SAMPLE_ENVS.on];
  const off = typeof raw === 'string' && OFF_VALUES.has(raw.trim().toLowerCase());
  if (off) return { on: false };
  const rRaw = env[MESH_SAMPLE_ENVS.r];
  let r = MESH_SAMPLE_DEFAULTS.r;
  if (rRaw !== undefined) {
    if (typeof rRaw !== 'string' || !/^[0-9]+$/.test(rRaw)) throw new TypeError(`${MESH_SAMPLE_ENVS.r}: must be a positive integer, got ${JSON.stringify(rRaw)}`);
    r = parseInt(rRaw, 10);
    if (!Number.isSafeInteger(r) || r <= 0) throw new TypeError(`${MESH_SAMPLE_ENVS.r}: must be a positive integer, got ${JSON.stringify(rRaw)}`);
  }
  if (r > MESH_SAMPLE_MAX) throw new TypeError(`${MESH_SAMPLE_ENVS.r}: ${r} exceeds ${MESH_SAMPLE_MAX}, the most ids a kernel keeps from one list`);
  return { on: true, r };
}

/** True for a lowercase 66-hex id outside the 0xFF (bridge) pseudo-region. */
export function isMeshCandidate(v) {
  return typeof v === 'string' && HEX66.test(v) && !v.startsWith(BRIDGE_REGION_PREFIX);
}

/** Partial Fisher–Yates in place: the first min(n, a.length) slots are a uniform sample. */
function drawInPlace(a, n, rand) {
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (a.length - i));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a.slice(0, k);
}

/**
 * Draw up to `n` ids without replacement from `ids`, keeping only mesh
 * candidates, never `exclude`, never an id already in `taken`, never a
 * duplicate. With `region` (a two-hex region byte, the newcomer's claim), up
 * to floor(n/2) slots go first to ids of that region, drawn uniformly among
 * them, and they lead the result; the remaining slots are drawn uniformly from
 * everything not yet chosen. `rand` is injectable for the fence.
 * @param {Iterable<string>} ids
 * @param {number} n
 * @param {{ exclude?: string|null, taken?: Iterable<string>, region?: string|null, rand?: () => number }} [opts]
 * @returns {string[]}
 */
export function sampleMeshPeers(ids, n, { exclude = null, taken = [], region = null, rand = Math.random } = {}) {
  if (!Number.isInteger(n) || n <= 0) return [];
  const skip = new Set(taken);
  if (exclude) skip.add(exclude);
  const pool = [];
  const seen = new Set();
  for (const id of ids ?? []) {
    if (!isMeshCandidate(id) || skip.has(id) || seen.has(id)) continue;
    seen.add(id); pool.push(id);
  }
  const reg = (typeof region === 'string' && /^[0-9a-f]{2}$/.test(region) && region !== BRIDGE_REGION_PREFIX) ? region : null;
  if (!reg) return drawInPlace(pool, n, rand);
  const mates = pool.filter(id => id.startsWith(reg));
  const first = drawInPlace(mates, Math.floor(n / 2), rand);
  const chosen = new Set(first);
  const rest = pool.filter(id => !chosen.has(id));
  return first.concat(drawInPlace(rest, n - first.length, rand));
}

/**
 * The `graduated` field for one peer-list when the mesh sample is on: mesh ids
 * first, then registry ids not already present, cut at `cap`. Returns the
 * field and how many of its ids came from the registry (the P1.b gate reads
 * only that part).
 * @param {string[]} fromMesh
 * @param {string[]} fromRegistry
 * @param {number} cap
 * @returns {{ ids: string[], fromRegistry: number }}
 */
export function composeIntroduction(fromMesh, fromRegistry, cap = MESH_SAMPLE_MAX) {
  const ids = []; const seen = new Set(); let reg = 0;
  for (const id of fromMesh ?? []) { if (ids.length >= cap) break; if (!seen.has(id)) { seen.add(id); ids.push(id); } }
  for (const id of fromRegistry ?? []) { if (ids.length >= cap) break; if (!seen.has(id)) { seen.add(id); ids.push(id); reg++; } }
  return { ids, fromRegistry: reg };
}

/** Counters for the operator /healthz. Sizes only; never an id. */
export class MeshSampleStats {
  constructor() { this.lists = 0; this.withSample = 0; this.idsSent = 0; this.lastSize = 0; this.lastPool = 0; this.noMesh = 0; }
  record(sent, pool) {
    this.lists++;
    this.lastSize = sent; this.lastPool = pool;
    if (pool === 0) this.noMesh++;
    if (sent > 0) { this.withSample++; this.idsSent += sent; }
  }
  status() { return { lists: this.lists, withSample: this.withSample, idsSent: this.idsSent, lastSize: this.lastSize, lastPool: this.lastPool, noMesh: this.noMesh }; }
}
