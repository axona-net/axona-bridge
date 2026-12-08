// =====================================================================
// Axona Bridge — Phase 2
//
// A WebSocket server that brokers introductions between axona-peer
// browser clients.  In Phase 1 the bridge only echoed pings back; in
// Phase 2 it adds the signaling-server role that lets peers discover
// each other and set up WebRTC DataChannels for direct peer-to-peer
// communication.  The bridge is still a participant (peers ping it
// directly, it pongs back), but the peer-to-peer ping/pong traffic
// flows over WebRTC, not through here.
//
// The bridge does not yet speak the Axona protocol.  Phase 3 will
// drop the protocol on top of the same transport seams.
//
// Configuration via env vars (see .env.example):
//   PORT       — TCP port to listen on (default 8080)
//   LOG_LEVEL  — 'info' | 'debug' (default 'info'; debug logs every msg)
//
// ── Wire format (Phase 2) ────────────────────────────────────────────
//
//   client → bridge:
//     { type: 'ping',   t: <client epoch ms> }
//     { type: 'signal', to: <peerId>, payload: <opaque-SDP-or-ICE> }
//
//   bridge → client (own connection):
//     { type: 'welcome',    connId, serverT }          (once on connect)
//     { type: 'peer-list',  peers:  [<peerId>, ...] }  (once on connect)
//     { type: 'pong',       t: <echoed>, serverT }     (per ping)
//     { type: 'signal',     from: <peerId>, payload }  (relayed from peer)
//
//   bridge → all other clients (broadcast):
//     { type: 'peer-joined', peerId, serverT }         (when someone joins)
//     { type: 'peer-left',   peerId, serverT }         (when someone leaves)
//
// The `signal` payload is opaque to the bridge — it's the bytes that
// the WebRTC negotiation needs to cross, and the bridge's only job is
// to put a `from` field on it and forward to `to`.
// =====================================================================

import { WebSocketServer } from 'ws';
import { bootMeshMode, bootstrapSocketVerdict, CLOSE_RETIRED_MIN_KERNEL_DEFAULT } from './socket_bootstrap.js';
import crypto from 'crypto';
import http   from 'http';
import net    from 'node:net';

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname }         from 'node:path';
import { join as pathJoin } from 'node:path';
import { BridgeAxonaNode } from './bridge_axona_node.js';
import { startDirectoryPublisher } from './bridge_directory.js';
import { BridgeBookStore } from './bridge_book_store.js';
import { idToHex }         from './identity.js';
import { selectAnchors, orderSameRegionFirst, claimedRegion } from './anchor_select.js';
import { selectGraduate }  from './graduation_select.js';
import { resolveGraduatedSample, GraduatedRegistry, noteCheckIn, CHECK_IN_GRACE_MS } from './graduated_registry.js';
import { resolveMeshSample, sampleMeshPeers, composeIntroduction, MeshSampleStats, MESH_SAMPLE_MAX } from './mesh_sample.js';
import { installKernelLog, kernelLogOn, latTraceOn, safeContext } from './kernel_log.js';
import { KERNEL_VERSION, makeNonce } from '@axona/protocol';
// The discharge threshold a role's lastReplicaAgeMs is read against. Shipped on
// /diag beside the ages because an age without its threshold is not a reading —
// an operator would have to know a kernel constant to interpret the field.
import { BACKUP_EVICT_MS } from '@axona/protocol/pubsub/constants.js';

// Derive from package.json so /healthz never drifts from the deployed build
// (the hardcoded literal lagged twice — showed 2.18.0 then 2.19.0 while
// package.json was already a version ahead).
const VERSION   = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PORT      = Number.parseInt(process.env.PORT ?? '8080', 10);
// Bind address. Default 0.0.0.0 keeps the container/Docker path working (Caddy
// reaches the bridge over the compose network). Behind nginx on the SAME host
// (the systemd path), set HOST=127.0.0.1 so the raw bridge port is NOT
// world-reachable — all traffic must arrive through nginx (TLS, logging,
// X-Forwarded-For, rate limits). See G-7 in the security punch list.
const HOST      = process.env.HOST ?? '0.0.0.0';
// Operator token gating the FULL /healthz body and the /diag endpoint (G-8).
// Unauthenticated callers get a minimal /healthz (status + version only) and no
// /diag at all, so the public surface doesn't hand out topology, the
// `uplink.connected` seed tell, per-connection IPs, or node ids. Set it in the
// bridge env and pass `X-Healthz-Token: <value>` for the full readout. If unset,
// the full body/diag are simply unavailable (closed by default).
const HEALTHZ_TOKEN = process.env.HEALTHZ_TOKEN ?? null;

/**
 * Operator-token check, CONSTANT TIME (B2, 2026-07-28).
 *
 * Both call sites used `header === HEALTHZ_TOKEN`, which short-circuits on the
 * first differing byte and therefore leaks the token prefix-by-prefix to anyone
 * who can time the response. That was already true; B2 puts roles, capacity and
 * refusal counts behind this token — placement-relevant information (E-1) — so
 * the value of what it guards went up and the comparison had to catch up.
 *
 * Fails CLOSED: no token configured ⇒ nobody is authorised.
 */
function operatorAuthed(req) {
  if (!HEALTHZ_TOKEN) return false;
  const got = req.headers['x-healthz-token'];
  if (typeof got !== 'string') return false;
  const a = Buffer.from(got), b = Buffer.from(HEALTHZ_TOKEN);
  // timingSafeEqual throws on length mismatch, which would itself be a length
  // oracle — compare a fixed-size digest instead so every path costs the same.
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';

// Version gate.  Browsers running an older peer can't be trusted to
// participate in pub/sub (no mountPubsub handler → silently drops
// 'pubsub:deliver' AND fails to forward, creating a black hole in the
// gossip graph) or anything else we add to the wire protocol.  We
// reject sub-minimum peers with a custom close code at handshake time
// and the peer-side UI shows a "please reload" banner.
//
// Bump MIN_PEER_VERSION whenever a non-backwards-compatible wire
// change ships in the peer.  Override via the environment when you
// need to temporarily relax the gate (eg. emergency rollback).
// 0.13.0 is the first peer build that sends the client-hello frame.
// Lower values can never admit (they always hit the hello timeout) —
// keep this in sync with the version that introduced client-hello on
// the peer side.
// 0.14.0 is the first peer build that uses AxonaManager pubsub
// (replacing the flood-publish overlay).  Older peers send
// 'pubsub:deliver' notifications the new bridge doesn't handle, and
// don't send the K-closest 'pubsub:subscribe-k' / 'pubsub:publish-k'
// frames the new path expects — so they'd be silent in the new
// topology.  Block them at the gate instead.
// I5 / v1.0 cutover: gate is bumped to 1.0.0 — the new wire format
// (264-bit hex node IDs, kernel-driven AxonaPeer + AxonaManager,
// public-mode topics, signed envelopes via Ed25519) is incompatible
// with anything pre-1.0.  Old peers get UPGRADE_REQUIRED (close 4426).
// v1.1 cutover: completes the 264-bit migration so peer IDs really
// occupy the same 264-bit address space as topic IDs (axona-peer/-bridge
// previously truncated to 64 bits at the identity layer, making K-closest
// XOR distance meaningless against topics).  Wire format now carries
// 66-char hex nodeIds in every hello/hello-ack/peer-list/tunneled-direct
// envelope; 1.0.x peers send 16-char ids and get UPGRADE_REQUIRED.
const MIN_PEER_VERSION   = process.env.MIN_PEER_VERSION ?? '1.1.0';
// STRICT_VERSION island: when set, reject any client whose client-hello
// `kernelVersion` is missing or below this floor (close 4426). Unlike
// MIN_PEER_VERSION (gates the app's own `version`, inconsistent across apps) and
// the legacy MIN_KERNEL_VERSION flag-day floor below (only applies to major<3
// nodes), this gates the EXACT kernel build reported in the hello, so an operator
// can isolate a single-kernel island (e.g. 4.8.1+) from older 4.x nodes that
// can't serve as pub/sub roots. Unset (default) = no gate.
const STRICT_MIN_KERNEL = process.env.STRICT_MIN_KERNEL ?? null;
const HELLO_TIMEOUT_MS   = Number.parseInt(process.env.HELLO_TIMEOUT_MS ?? '5000', 10);
const CLOSE_UPGRADE_REQUIRED = 4426;   // mirrors HTTP 426 "Upgrade Required"
// Distinct from 4426. A hello-timeout means the client sent NOTHING within the
// window — almost always a suspended / slow-waking tab, not an out-of-date
// build. Closing it with 4426 made the kernel print "UPGRADE REQUIRED — update
// @axona/protocol", a false diagnosis a sleep/wake triggers routinely. This code
// carries no version verdict: the kernel's web-transport close handler doesn't
// recognize it and so treats it as a plain disconnect and reconnects with
// backoff — exactly right for a client that just needs to re-dial. A genuine
// version/wire/kernel mismatch still closes 4426 (terminal, see the admission
// gate), so the two meanings no longer share a code.
const CLOSE_HELLO_TIMEOUT    = 4408;   // mirrors HTTP 408 "Request Timeout"
// An ADMITTED socket that has not bound an identity (the authenticated
// hello/hello-ack over this socket) within BRIDGE_UNBOUND_KICK_MS is closed
// with this code. Like 4408 it carries no version verdict: the kernel treats it
// as a plain disconnect and reconnects with backoff. 2026-10-08, east: sixteen
// sockets from one host, kernel 4.84.0, admitted and never bound for forty
// minutes, pinging so the idle sweep never saw them; they were the anchors.
const CLOSE_UNAUTHENTICATED  = 4401;   // mirrors HTTP 401

// ── Flag-day floors for the v2.9.0 envelope format (findings C-2/E-4) ──────
// The signed-envelope format changed (per-publisher `seq` + freshness window +
// signature domain separation), so a pre-2.9.0 client and a ≥2.9.0 client can't
// verify each other's publishes — a hard flag-day.  Without a gate, an old
// (often browser-CACHED) tab is admitted and then fails *silently* at the
// envelope layer, which reads to the user as "my publish isn't delivered."
// Reject it here instead, with a clear UPGRADE_REQUIRED (close 4426) that the
// kernel surfaces to the user.
//
// Clients report `version` in TWO namespaces, so one threshold can't separate
// them (2.9.0 < 3.9.0):
//   - the kernel example/demo reports its KERNEL version → major 2.x
//   - the axona.net peer app reports its APP   version   → major 3.x
// Gate each namespace at the first build that vendors kernel ≥ 2.9.0:
//   demo kernel 2.9.0  ·  peer app 3.14.0.  Both env-overridable.
// 2026-06 NETWORK PARTITION flag-day. The kernel bumped AUTH_PROTO axona/4→5 and
// WIRE_VERSION 1.0→2.0, so a pre-bump (kernel ≤2.16) node can NEVER form an
// authenticated channel with a post-bump node — the partition is hermetic at the
// auth layer. These floors make the refusal happen cleanly at admission with a
// clear UPGRADE_REQUIRED instead of a silent post-admit auth failure: gate each
// namespace at the first build that vendors kernel ≥ 2.28.0: demo kernel 2.28.0,
// and peer app 3.25.0 (the post-partition release — one bump above the deployed
// 3.24.0, so every pre-partition app is below the floor). Both env-overridable
// for staged rollout / rollback.
// 2026-06 v0.3 IDENTITY/AUTHORSHIP flag-day. The kernel moved to the 3.x line
// (KERNEL_VERSION 3.0.0) and WIRE_VERSION 2.0 → 3.0 (the signed envelope now
// carries a topic DESCRIPTOR object, wire-incompatible with 2.x). The hermetic
// partition gate is now REQUIRED_WIRE_MAJOR = 3 below — every old-network peer
// (wire major 2) is rejected there regardless of its reported version. These
// version floors are therefore no longer load-bearing for the partition; they
// are kept only so the reported semver still surfaces cleanly. The old
// major-version *namespace* heuristic in flagDayFloor is now degenerate (kernel
// 3.0.0 and peer-app 3.x both land in the "peer-app" bucket), so MIN_PEER_APP
// is relaxed to 3.0.0 to admit BOTH the demo (reports kernel 3.0.0) and the
// peer app (reports its app 3.x) — the wire-major gate blocks any stale 3.x
// peer that still vendors a 2.x kernel. Both env-overridable for rollback.
const MIN_KERNEL_VERSION   = process.env.MIN_KERNEL_VERSION   ?? '3.15.0';
const MIN_PEER_APP_VERSION = process.env.MIN_PEER_APP_VERSION ?? '3.15.0';

// Wire-format major the new network speaks (kernel WIRE_VERSION '4.0' as of the
// 2026-06 4.x routing-only flag-day; was '3.0' at the v0.3 flag-day). The
// client-hello carries `wireVersion`; the gate rejects any peer whose major
// differs — OR (pre-flag-day peers) that omits it entirely — so only
// current-network peers are admitted. This is the load-bearing, hermetic
// partition gate. Bridge-local (NOT the vendored kernel's WIRE_VERSION) so it
// stays correct even before the bridge re-vendors.
// Env-overridable for staged rollout / rollback.
const REQUIRED_WIRE_MAJOR  = process.env.REQUIRED_WIRE_MAJOR  ?? '4';

/** Three-component numeric semver compare; returns true iff a >= b. */
function gteVersion(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const ai = pa[i] ?? 0, bi = pb[i] ?? 0;
    if (ai > bi) return true;
    if (ai < bi) return false;
  }
  return true;
}

/** Select the flag-day floor for a reported client `version`, by its
 *  major-version namespace (kernel-2.x vs peer-app-3.x).  Returns
 *  `{ floor, ns }`.  Major ≥ 3 → peer-app namespace; otherwise kernel. */
function flagDayFloor(version) {
  const major = parseInt(String(version).split('.')[0], 10) || 0;
  return major >= 3
    ? { floor: MIN_PEER_APP_VERSION, ns: 'peer-app' }
    : { floor: MIN_KERNEL_VERSION,   ns: 'kernel' };
}
const startTs   = Date.now();

// ── TURN credential minting ─────────────────────────────────────────
//
// We mint short-lived (username, credential) pairs for each connecting
// peer using the scheme from draft-uberti-rtcweb-turn-rest, which is
// what coturn's `use-auth-secret` mode validates against:
//
//   username   = "<expiry-unix-seconds>:<ephemeral-random-token>"
//   credential = base64( HMAC-SHA1( secret, username ) )
//
// The username's second field is an EPHEMERAL per-session random token,
// NOT the peer's node id (G-5). coturn's use-auth-secret mode only parses
// the expiry prefix and validates the HMAC over the whole string — the
// suffix is opaque to it — so a random token works identically while
// denying a TURN operator (which may be a separate party from the
// signaling bridge) a stable per-peer handle to correlate relay sessions
// across time. The secret is shared with coturn out-of-band (both read it
// from the same value — coturn from its conf file, the bridge from this
// env var). Peers never see the secret; they get a derived credential
// that expires in TURN_TTL_SECONDS.
const TURN_AUTH_SECRET = process.env.TURN_AUTH_SECRET ?? null;
const TURN_TTL_SECONDS = 60 * 60 * 2;   // 2h — longer than any realistic session
// ADVERTISE ONLY WHAT IS SERVED. The default carried `turns:turn.axona.net:5349`
// and nothing has ever listened there on the Docker deployment — docker-compose.yml
// says so in its own comment ("coturn here serves turn:// (3478) only; turns://
// needs the cert shared with coturn"). Every client was handed a dead ICE server
// and spent gathering time on it, and #344 ("offer TCP/TLS TURN fallback") read
// as partly done when the TLS half was never up. Measured 2026-09-08 against the
// live bridge with raw STUN/TURN Allocate: udp 3478 GRANTED, tcp 3478 GRANTED,
// tls 5349 ECONNREFUSED.
//
// A deployment that DOES terminate TLS (deploy/install.sh with ENABLE_TURNS=1)
// sets TURN_URLS itself; the override is unchanged. What changed is that the
// fallback no longer promises a port this compose file does not open.
const TURN_URLS        = (process.env.TURN_URLS ?? 'turn:turn.axona.net:3478')
  .split(',').map(s => s.trim()).filter(Boolean);

/**
 * Probe every advertised TURN URL at startup and say which ones answer.
 *
 * The bug above was silent for as long as it existed: the bridge asserted a
 * relay endpoint, the client believed it, and nothing on either side ever
 * checked. This does not DROP an unreachable URL — a transient refusal during
 * boot would then strip a working relay for the process's whole life, which is
 * worse than the disease. It makes the mismatch loud, once, at the moment
 * someone could act on it.
 *
 * TCP-connect only: it proves something is listening, which is exactly the
 * property that was false. It is not an allocation test and does not speak to
 * credentials — coturn answers a STUN challenge before any of that.
 */
function probeTurnUrls(urls) {
  const seen = new Set();
  for (const url of urls) {
    // turn:host:port[?transport=tcp] / turns:host:port
    const m = /^turns?:([^:?]+):(\d+)/.exec(url);
    if (!m) { logErr('turn-url-unparseable', { url }); continue; }
    const [, host, port] = m;
    const key = `${host}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const socket = new net.Socket();
    const done = (ok, reason) => {
      socket.destroy();
      if (ok) log('turn-url-reachable', { url, host, port: Number(port) });
      // LOUD: an advertised relay nobody is listening on is a client-visible
      // defect, not a warning about our own housekeeping.
      else logErr('turn-url-UNREACHABLE', {
        url, host, port: Number(port), reason,
        impact: 'clients are being handed an ICE server that will not answer',
      });
    };
    socket.setTimeout(5000);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false, 'timeout'));
    socket.once('error',   (e) => done(false, e.code || e.message));
    socket.connect(Number(port), host);
  }
}

function makeTurnCredential(_peerId) {
  if (!TURN_AUTH_SECRET) return null;
  const expiry   = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
  // Ephemeral per-session token, not the peer's node id (G-5): no stable
  // handle for a TURN operator to correlate sessions by. coturn validates
  // the HMAC over the whole username regardless of the suffix.
  const token    = crypto.randomBytes(9).toString('base64url');
  const username = `${expiry}:${token}`;
  const credential = crypto
    .createHmac('sha1', TURN_AUTH_SECRET)
    .update(username)
    .digest('base64');
  return { urls: TURN_URLS, username, credential, ttlSeconds: TURN_TTL_SECONDS };
}

// Idle-timeout sweep.  Peers ping at 1Hz; anything that's gone more
// than IDLE_TIMEOUT_MS without sending us a single message is treated
// as dead and forcibly terminated.  This is what kills "ghost peers"
// — connections where the underlying TCP socket dropped without a
// WebSocket close frame, so the OS never told us the peer left.  Set
// generously enough (15s = 15 missed pings) that brief network
// hiccups don't false-positive.
// Env-overridable so the loop-stall smoke can compress the idle window;
// production runs the defaults.
const IDLE_TIMEOUT_MS         = Number.parseInt(process.env.IDLE_TIMEOUT_MS ?? '15000', 10);
const IDLE_CHECK_INTERVAL_MS  = Number.parseInt(process.env.IDLE_CHECK_INTERVAL_MS ?? '5000', 10);
// How long an admitted socket may stay without a bound identity before it is
// closed (CLOSE_UNAUTHENTICATED). A current kernel binds within a second of
// `welcome` (0.2–0.3 s observed on 2026-10-08); 120 s absorbs a loop stall and
// a slow-waking tab. 0 = never. Swept on the idle sweep's cadence.
const UNBOUND_KICK_MS         = Number.parseInt(process.env.BRIDGE_UNBOUND_KICK_MS ?? '120000', 10);

let connSeq = 0;
/** @type {Map<string, {ws: any, ip: string, since: number, lastSeenAt: number, pings: number, pongs: number, signalsRelayed: number, ua: string, meshBound: number|null, meshBoundAt: number}>} */
const connections = new Map();

// ── Event-loop stall detection ──────────────────────────────────────
// Prod finding (2026-07-08): under soak churn the bridge process's event loop
// stalled for 15s+ — inbound WS frames (client-hellos AND pings) sat unread in
// socket buffers, then every timer fired at once on resumption. Result:
// `client-hello-timeout` closes for clients whose hello was ALREADY BUFFERED,
// and same-millisecond batches of `idle-kick` against clients that had sent
// dozens of on-schedule pings (lastPings 40-57 — provably not idle). Rule: a
// client must never be judged by time the loop wasn't listening. The sampler
// below measures loop lag (1s heartbeat drift); a stall ≥ STALL_MIN_MS is
// logged LOUDLY with heap/rss (this is diagnosis, not masking — the stall
// itself is the disease and its source is the open investigation), and the
// hello/idle judgments grant one stall-aware grace round so buffered frames
// get processed before anyone is kicked.
const STALL_MIN_MS      = 2_000;      // heartbeat drift that counts as a stall
const STALL_SAMPLE_MS   = 1_000;      // heartbeat cadence
let   lastHeartbeatAt   = Date.now();
let   lastStallEndAt    = 0;          // when the most recent stall ended (loop resumed)
let   lastStallMs       = 0;
let   maxStallMs        = 0;
let   stallCount        = 0;
setInterval(() => {
  const now = Date.now();
  const lag = now - lastHeartbeatAt - STALL_SAMPLE_MS;
  lastHeartbeatAt = now;
  if (lag >= STALL_MIN_MS) {
    stallCount++;
    lastStallMs    = lag;
    lastStallEndAt = now;
    if (lag > maxStallMs) maxStallMs = lag;
    const mu = process.memoryUsage();
    logErr('loop-stall', {
      lagMs:      lag,
      heapUsedMB: Math.round(mu.heapUsed / 1048576),
      rssMB:      Math.round(mu.rss / 1048576),
      externalMB: Math.round((mu.external || 0) / 1048576),
      connections: connections.size,
    });
  }
}, STALL_SAMPLE_MS);
// A judgment window is tainted if a stall ended inside it — the peer's frames
// for that window may have been buffered, not absent.
const stallTaintedSince = (sinceTs) => lastStallEndAt >= sinceTs;
// Timer-ordering hazard: on loop resumption Node fires expired timers in
// due-time order, so a hello timer or the idle sweep can run BEFORE the
// sampler's tick has recorded the stall — stallTaintedSince would then read a
// stale lastStallEndAt and judge anyway. A judgment site must therefore also
// check for a stall the sampler hasn't seen yet: heartbeat drift beyond the
// stall threshold means we are inside that gap right now.
const stallPending = (now) => now - lastHeartbeatAt - STALL_SAMPLE_MS >= STALL_MIN_MS;
// Test hook (scripts/smoke-loop-stall.js): lets the smoke reproduce the prod
// stall on demand via GET /__test/stall — a synchronous busy-wait that blocks
// this very event loop, exactly the condition the grace paths above defend
// against (kernel invariant I-5: a client is never judged by time the server
// wasn't listening). Dead unless the operator sets BRIDGE_TEST_STALL=on;
// never set it in a deployed environment.
const TEST_STALL_ON = process.env.BRIDGE_TEST_STALL === 'on';

// ── W2 bridge bootstrap-nursery ────────────────────────────────────────
// Instead of handing every newcomer the full admitted peer-list, introduce
// it to a BOUNDED, curated, load-spread, keyspace-diverse anchor set (the
// newcomer self-expands into the rest of the mesh via mesh-relayed signalling,
// proven bridgeless). Sim-validated in dht-sim (results/w2). Reversible:
// BRIDGE_NURSERY=off restores the full-list behaviour; and selection auto-falls
// back to the full list whenever fewer than k anchors are eligible (cold/small
// network), so bootstrap never starves.
const NURSERY_ON            = (process.env.BRIDGE_NURSERY ?? 'on') !== 'off';
const ANCHOR_K              = parseInt(process.env.BRIDGE_ANCHOR_K ?? '8', 10);
const ANCHOR_MIN_UPTIME_MS  = parseInt(process.env.BRIDGE_ANCHOR_MIN_UPTIME_MS ?? '15000', 10);
// Bounding only engages once the eligible pool is comfortably larger than k
// (default 3·k). Below this the bridge hands the full list — so the nursery is
// inert on small networks (a 9-relay testnet never bounds) and auto-engages only
// at scale. Prevents dropping critical nodes on a network too small to have
// redundancy (which broke cross-region delivery when k≈network size).
const ANCHOR_MIN_POOL       = parseInt(process.env.BRIDGE_ANCHOR_MIN_POOL ?? String(ANCHOR_K * 3), 10);
let   nurseryIntros   = 0;   // curated introductions served
let   nurseryFellBack = 0;   // introductions that fell back to the full list

// ── Graduation (bridge is a bootstrap node, not a supernode) ─────────
// The bridge holds at most MAX_PEERS admitted connections. Once a newcomer
// pushes the count past the cap, the bridge GRADUATES established, mesh-capable
// peers off (close code 4200): they keep their WebRTC mesh and free the scarce
// bridge slot for whoever actually needs bootstrap. A graduated client that
// wasn't truly meshed self-corrects by reconnecting (kernel boundPeers floor),
// so the bridge graduates optimistically on uptime + version, never needing to
// know the client's real mesh size. Disabled with BRIDGE_NURSERY=off.
const MAX_PEERS = parseInt(process.env.BRIDGE_MAX_PEERS ?? '32', 10);
// A peer must be at least this old to be graduated — time to form its mesh.
const GRADUATION_MIN_UPTIME_MS = parseInt(process.env.BRIDGE_GRADUATION_MIN_UPTIME_MS ?? '30000', 10);
// Only graduate clients new enough to honour the 4200 close code; older kernels
// would just reconnect-storm. Set to the kernel release that ships graduation
// handling (webTransport GRADUATED_CLOSE_CODE). Non-flag-day: old clients count
// toward the cap but are never force-dropped.
// Floor to honour the 4200 graceful-close: below this a client would just
// reconnect-storm, so it's never force-dropped. UNCHANGED by vitality work —
// 4.35–4.37 clients graduate fine (they just use the uptime fallback below).
const GRADUATION_MIN_KERNEL = process.env.BRIDGE_GRADUATION_MIN_KERNEL ?? '4.35.0';
// Vitality-based graduation (#374). A peer reports its live mesh size
// (`meshBound`) on the heartbeat (kernel ≥4.38); the bridge graduates the
// BEST-meshed peer in the most over-represented region — the node the mesh can
// most afford to lose — instead of guessing from uptime. The vitality path is
// gated on the PRESENCE of a fresh report, not a version string, so peers that
// don't report (older kernels, or not-yet-pinged) transparently fall back to
// the uptime proxy and a mixed fleet degrades gracefully.
// Minimum reported meshBound to be graduation-eligible. One above the client
// floor (graduationMeshFloor=3) so a graduate keeps ≥3 even if one channel
// drops concurrently with the freed bridge slot.
const GRADUATION_SAFE_FLOOR  = parseInt(process.env.BRIDGE_GRADUATION_SAFE_FLOOR ?? '4', 10);
// A meshBound report older than this is stale → treated as unknown (fall back
// to the uptime proxy for that peer). ~2× the client ping interval.
const GRADUATION_VITALITY_TTL_MS = parseInt(process.env.BRIDGE_GRADUATION_VITALITY_TTL_MS ?? '20000', 10);
// Hard uptime ceiling: a peer that has held its slot this long is graduated on
// the uptime proxy even if it never reported a graduatable meshBound — bounds
// the one-slot capacity cost of a peer that under-reports to keep its slot.
// Still never drops a region to its last representative.
const GRADUATION_MAX_NURSERY_MS = parseInt(process.env.BRIDGE_GRADUATION_MAX_NURSERY_MS ?? '600000', 10);
/** Close code the client reads as "graduated — stay meshed, don't reconnect". */
const CLOSE_GRADUATED = 4200;
// Anti-storm pacing. Graduating many peers at once thins the mesh (they all lose
// their bridge signalling path together) → they re-dial → get re-graduated → a
// storm. So: only start graduating above cap+SLACK (hysteresis), graduate at
// most ONE peer per INTERVAL (rate-limit, lets the mesh absorb each departure),
// and don't re-graduate the same nodeId within COOLDOWN (breaks re-dial loops).
const GRADUATION_SLACK       = parseInt(process.env.BRIDGE_GRADUATION_SLACK ?? '2', 10);
const GRADUATION_INTERVAL_MS = parseInt(process.env.BRIDGE_GRADUATION_INTERVAL_MS ?? '3000', 10);
const GRADUATION_COOLDOWN_MS = parseInt(process.env.BRIDGE_GRADUATION_COOLDOWN_MS ?? '60000', 10);
const CLOSE_GRADUATED_HIGH   = MAX_PEERS + GRADUATION_SLACK;
let   graduatedTotal  = 0;
let   unboundKicked   = 0;   // admitted sockets closed for never binding an identity (CLOSE_UNAUTHENTICATED)
let   turnRefreshOnlyTotal = 0;   // 2.155.0: credential-only re-dials served (welcome + 4200, no peer-list)
// How long after the welcome a credential-only socket is released: long enough
// for the frame to be written and read, short enough that the socket never
// counts as a door seat (it is never announced and holds no identity).
const TURN_REFRESH_RELEASE_MS = Number.parseInt(process.env.BRIDGE_TURN_REFRESH_RELEASE_MS ?? '250', 10);
// R5 (Routed-Walk-Terminals v0.6, 2.158.0): relayed signals are METERED per
// socket per window. Above BRIDGE_SIGNAL_RATE in a window the excess is
// dropped and logged once per window; the socket is NOT closed — a node that
// cannot complete an offer is not a fault to punish, it is one that should
// cost others less. 0 turns the meter off. The number comes from the 2026-10-11
// east door: Chrome tabs ran 150–250 signals an hour, one Safari tab 5699.
const SIGNAL_RATE      = Number.parseInt(process.env.BRIDGE_SIGNAL_RATE ?? '600', 10);
const SIGNAL_WINDOW_MS = Number.parseInt(process.env.BRIDGE_SIGNAL_WINDOW_MS ?? '60000', 10);
let   signalRateLimitedTotal = 0;   // relayed signals dropped by the meter (all sockets)
let   lastGraduationAt = 0;
const graduatedRecently = new Map();   // nodeId hex → ts of last graduation (cooldown)
// P1.a (axona-docs c7b0230, "The introduction represents the mesh, not the
// socket" v0.1; David 2026-11-02 "Proceed with Q1-Q4"): the bridge REMEMBERS
// the ids it graduated for L_reg, bounded at M_reg, and every peer-list
// carries R_sample of them in a field of its own, `graduated`, never in
// `peers`. Resolved here so a typo refuses at start, not at the first list.
// Off (default): no registry is kept and no frame changes — 2.175.0 bytes.
const GRADUATED_SAMPLE = resolveGraduatedSample(process.env);
const graduatedRegistry = GRADUATED_SAMPLE.on ? new GraduatedRegistry({ lRegMs: GRADUATED_SAMPLE.lRegMs, mReg: GRADUATED_SAMPLE.mReg }) : null;
function noteGraduated(nh, now) { if (graduatedRegistry && nh) graduatedRegistry.note(nh, now); }
let checkInsNoted = 0;   // 2.200.0: nodes recorded because their channel outlived their socket (a return)
// 2.196.0 (mesh_sample.js): every peer-list also offers up to R ids from the
// bridge's OPEN MESH CHANNELS in `graduated`, after the registry sample. Off
// (default): no frame changes. Resolved here so a bad R refuses at start.
const MESH_SAMPLE = resolveMeshSample(process.env);
const meshSampleStats = MESH_SAMPLE.on ? new MeshSampleStats() : null;
/**
 * The `graduated` field for one peer-list. Off: the registry sample alone
 * (P1.a, unchanged). On (Orion e9f81bec MS-1/MS-2): up to MESH_SAMPLE.r mesh
 * ids first, region-mates of the newcomer's claimed region leading, then the
 * registry ids not already present, the whole field cut at MESH_SAMPLE_MAX
 * (16, what a kernel keeps). Returns { ids, fromRegistry } so the P1.b gate
 * keeps reading only the registry's part.
 */
function introductionSample(connId) {
  const exclude = connNodeHex(connId);
  const fromRegistry = graduatedRegistry ? graduatedRegistry.sample(GRADUATED_SAMPLE.rSample, { exclude }) : [];
  if (!MESH_SAMPLE.on) return { ids: fromRegistry, fromRegistry: fromRegistry.length };
  let pool = [];
  try { pool = bridgeNode.meshPeerIds?.() ?? []; } catch { pool = []; }
  const region = connections.get(connId)?.claimedRegion ?? null;
  const fromMesh = sampleMeshPeers(pool, MESH_SAMPLE.r, { exclude, region });
  meshSampleStats.record(fromMesh.length, pool.length);
  return composeIntroduction(fromMesh, fromRegistry, MESH_SAMPLE_MAX);
}
// P1.b (same packet): the GRADUATION GATE. A newcomer is graduated on
// vitality or uptime only if its introduction REACHED outside its cohort: an
// anchor admitted more than T_cohort before it, or a `graduated` id on its
// list, or (door on) a bound channel to this bridge. Failing all three it is
// held until the nursery ceiling, then graduated anyway with a
// `graduated-cohort-only` line naming the cohort's size. Own flag, default
// off; no kernel change, no wire change. T_cohort 60 s is Q3's value.
const GRADUATION_GATE_ON = ['1', 'on', 'true', 'yes'].includes(String(process.env.BRIDGE_GRADUATION_GATE ?? '').trim().toLowerCase());
const COHORT_MS = (() => { const raw = process.env.BRIDGE_COHORT_MS; if (raw === undefined) return 60000; if (!/^[0-9]+$/.test(raw) || parseInt(raw, 10) <= 0) throw new TypeError(`BRIDGE_COHORT_MS: must be a positive integer, got ${JSON.stringify(raw)}`); return parseInt(raw, 10); })();
let   gateHeldTotal = 0;          // graduation candidates skipped because their introduction never left their cohort
let   cohortOnlyGraduated = 0;    // graduated at the ceiling with a cohort-only introduction
/** The bridge's own record of what it introduced this connection to. */
function recordIntroduction(conn, admittedPeers, graduatedListed) {
  let older = false;
  for (const aid of admittedPeers) {
    const ac = connections.get(aid);
    if (ac && ac.admitted && conn.since - ac.since > COHORT_MS) { older = true; break; }
  }
  const prev = conn.intro || { anchorsOlderThanCohort: false, graduatedListed: false };
  conn.intro = { anchorsOlderThanCohort: prev.anchorsOlderThanCohort || older, graduatedListed: prev.graduatedListed || graduatedListed };
}
/** True when the connection's introduction reached outside its own window. */
function introducedOutsideCohort(connId, conn) {
  const i = conn.intro;
  if (i && (i.anchorsOlderThanCohort || i.graduatedListed)) return true;
  if (bridgeNode.socketBootstrapOn?.() && bridgeNode.doorChannelBound?.(connId)) return true;
  return false;
}
/** How many admitted connections arrived within T_cohort of this one, itself included. */
function cohortSizeOf(conn) {
  let n = 0;
  for (const c of connections.values()) if (c.admitted && Math.abs(c.since - conn.since) <= COHORT_MS) n++;
  return n;
}

// ── Structured JSON logging ──────────────────────────────────────────
function log(event, extra = {}) {
  process.stdout.write(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'info',
    event,
    ...extra,
  }) + '\n');
}
function logErr(event, extra = {}) {
  process.stderr.write(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'error',
    event,
    ...extra,
  }) + '\n');
}
function logDebug(event, extra = {}) {
  if (LOG_LEVEL !== 'debug') return;
  process.stdout.write(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'debug',
    event,
    ...extra,
  }) + '\n');
}

// ── Send helpers ─────────────────────────────────────────────────────
//
// BigInt-aware JSON: the Axona wire protocol uses BigInt node IDs
// throughout (path[], queried set, fromId, etc.).  Native
// JSON.stringify throws on BigInts; we use a replacer that emits
// "<digits>n" suffixed strings, mirrored by an inverse reviver on
// the receive side.  This is a transitional convention while the
// canonical hex-encoding from the wire spec is rolled out across
// every field.
function bigintReplacer(_key, value) {
  if (typeof value === 'bigint') return value.toString() + 'n';
  if (value instanceof Set)      return [...value];
  return value;
}

function bigintReviver(_key, value) {
  if (typeof value === 'string' && /^-?\d+n$/.test(value)) {
    return BigInt(value.slice(0, -1));
  }
  return value;
}

function sendTo(peerId, msg) {
  const conn = connections.get(peerId);
  if (!conn) return false;
  try {
    conn.ws.send(JSON.stringify(msg, bigintReplacer));
    return true;
  } catch (err) {
    logErr('send-failed', { connId: peerId, type: msg.type, err: err.message });
    return false;
  }
}

/** Broadcast to every peer except `exceptId` (typically the originator).
 *  Skips connections that haven't completed the client-hello version
 *  check — they should never appear in peer-list or get peer-joined
 *  notifications. */
function broadcast(msg, exceptId = null) {
  let count = 0;
  for (const [id, conn] of connections) {
    if (id === exceptId)  continue;
    if (!conn.admitted)   continue;
    try {
      conn.ws.send(JSON.stringify(msg, bigintReplacer));
      count++;
    } catch (err) {
      logErr('broadcast-send-failed', { connId: id, type: msg.type, err: err.message });
    }
  }
  return count;
}

/** Graduate established, mesh-capable peers off the bridge when the admitted
 *  count exceeds MAX_PEERS. Keeps the bridge a bootstrap/signaling node rather
 *  than a supernode. Selection favours KEEPING a keyspace-diverse anchor set:
 *  we graduate from the most over-represented regions first, oldest (most
 *  time to mesh) first within a region, and never drop a region to its last
 *  representative on the bridge. The graduated client keeps its mesh; if it
 *  wasn't truly meshed it reconnects (kernel boundPeers floor). */
/** Keyspace region (top nodeId byte) of an admitted, bound connection — the
 *  real diversity axis. null when the connection hasn't bound a nodeId yet
 *  (still handshaking) — such a peer isn't graduation-eligible anyway. */
function connRegion(connId) {
  try {
    const nid = bridgeNode.transport?.nodeIdFor?.(connId);
    return nid == null ? null : idToHex(nid).slice(0, 2);
  } catch { return null; }
}
function connNodeHex(connId) {
  try {
    const nid = bridgeNode.transport?.nodeIdFor?.(connId);
    return nid == null ? null : idToHex(nid);
  } catch { return null; }
}
/** The peer's live mesh size (vitality) IF it reported one recently, else null.
 *  A stale or absent report → null → the caller falls back to the uptime proxy. */
function freshMeshBound(c, now) {
  return (c.meshBound != null && (now - c.meshBoundAt) < GRADUATION_VITALITY_TTL_MS)
    ? c.meshBound : null;
}

function maybeGraduate() {
  if (!NURSERY_ON) return;                          // shares the nursery kill-switch
  const now = Date.now();
  if (now - lastGraduationAt < GRADUATION_INTERVAL_MS) return;   // rate-limit: ≤1 per interval

  const admitted = [];
  for (const [cid, c] of connections) if (c.admitted) admitted.push([cid, c]);
  if (admitted.length <= CLOSE_GRADUATED_HIGH) return;           // hysteresis: only above cap+slack

  // Resolve each admitted connection into a pure descriptor, then let the
  // keyspace-balance + vitality selection (graduation_select.js) pick the winner.
  const candidates = admitted.map(([cid, c]) => {
    const nh  = connNodeHex(cid);
    const gAt = graduatedRecently.get(nh);
    return {
      id:         cid,
      region:     connRegion(cid),                                             // nodeId keyspace region (null = unbound)
      since:      c.since,
      meshBound:  freshMeshBound(c, now),                                      // measured vitality, or null
      kernelOk:   gteVersion(c.kernelVersion || c.peerVersion || '0.0.0', GRADUATION_MIN_KERNEL),
      inCooldown: gAt != null && (now - gAt) < GRADUATION_COOLDOWN_MS,
    };
  });

  // P1.b: a candidate whose introduction never left its cohort is HELD until
  // the nursery ceiling (the ceiling basis is exempt); it is not a candidate
  // for vitality or uptime graduation. The gate reads the bridge's own
  // records only (recordIntroduction, the door's bound mark).
  const cohortOnly = new Set();
  const gated = !GRADUATION_GATE_ON ? candidates : candidates.filter(cand => {
    const c = connections.get(cand.id);
    if (!c || introducedOutsideCohort(cand.id, c)) return true;
    cohortOnly.add(cand.id);
    if (now - c.since >= GRADUATION_MAX_NURSERY_MS) return true;   // ceiling: graduates anyway, logged below
    gateHeldTotal++;
    return false;
  });

  const pick = selectGraduate(gated, {
    now,
    safeFloor:    GRADUATION_SAFE_FLOOR,
    minUptimeMs:  GRADUATION_MIN_UPTIME_MS,
    maxNurseryMs: GRADUATION_MAX_NURSERY_MS,
  });
  if (!pick) return;

  const c  = connections.get(pick.id);
  if (!c) return;
  const nh = connNodeHex(pick.id);
  try { c.ws.close(CLOSE_GRADUATED, 'graduated — you are meshed; freeing the bridge slot'); } catch { /* dying */ }
  if (nh) graduatedRecently.set(nh, now);
  noteGraduated(nh, now);
  lastGraduationAt = now;
  graduatedTotal++;
  log('peer-graduated', { connId: pick.id, uptimeMs: now - c.since, kernelVersion: c.kernelVersion, region: pick.region, meshBound: pick.meshBound, basis: pick.basis, admitted: admitted.length });
  if (cohortOnly.has(pick.id)) { cohortOnlyGraduated++; log('graduated-cohort-only', { connId: pick.id, cohort: cohortSizeOf(c), uptimeMs: now - c.since, basis: pick.basis }); }
  // Prune the cooldown map so it can't grow without bound.
  if (graduatedRecently.size > 1000) for (const [k, t] of graduatedRecently) if (now - t > GRADUATION_COOLDOWN_MS) graduatedRecently.delete(k);
}
// Drain a persistent overage even when no new peer arrives to trigger the
// on-admit check — one graduation per interval until back within band.
setInterval(maybeGraduate, GRADUATION_INTERVAL_MS).unref?.();

/**
 * Socket-is-bootstrap v0.5 (axona-docs 7a27d24), RULE 4: once a newcomer's
 * WebRTC channel to THIS bridge has bound and its last heartbeat report of
 * its mesh size is fresh and at or above the safe floor, the socket is
 * closed with 4200 — the same evidence and the same close vitality
 * graduation uses. A client below its own floor reconnects (a fresh
 * bootstrap); one whose report is stale or absent keeps its socket until the
 * report qualifies or ordinary graduation takes it. Off unless the bridge
 * node runs with the flag. Called on every heartbeat.
 */
const CLOSE_RETIRED_MIN_KERNEL = process.env.BRIDGE_CLOSE_RETIRED_MIN_KERNEL ?? CLOSE_RETIRED_MIN_KERNEL_DEFAULT;
let bootstrapSocketsClosed = 0;
function maybeCloseBootstrapSocket(connId) {
  if (!bridgeNode.socketBootstrapOn?.()) return false;
  const c = connections.get(connId);
  if (!c || !c.admitted) return false;
  const now = Date.now();
  const mb = freshMeshBound(c, now);
  // Close a Retired Socket (2.189.0; David 2026-11-12): the decision is the
  // pure bootstrapSocketVerdict. A client on a kernel at or above
  // CLOSE_RETIRED_MIN_KERNEL has its retired socket closed whatever its mesh
  // size; an older one keeps the floor rule.
  const verdict = bootstrapSocketVerdict({
    kernelVersion: c.kernelVersion || c.peerVersion || '0.0.0',
    retired: bridgeNode.socketRetired?.(connId) === true,
    doorBound: bridgeNode.doorChannelBound?.(connId) === true,
    meshBound: mb, clientBound: c.bridgeBound, safeFloor: GRADUATION_SAFE_FLOOR,
    graduationMinKernel: GRADUATION_MIN_KERNEL, closeRetiredMinKernel: CLOSE_RETIRED_MIN_KERNEL,
  });
  if (!verdict.close) return false;
  const nh = connNodeHex(connId);
  try { c.ws.close(CLOSE_GRADUATED, 'bootstrap complete — your channel to this bridge is bound; freeing the socket'); } catch { /* dying */ }
  if (nh) graduatedRecently.set(nh, now);
  noteGraduated(nh, now);
  bootstrapSocketsClosed++;
  bridgeNode.noteBootstrapSocketClosed?.(connId);
  log('socket-released-bootstrap', { connId, uptimeMs: now - c.since, meshBound: mb, kernelVersion: c.kernelVersion, why: verdict.why });
  return true;
}

// ── Embedded Axona peer (Phase 3) ────────────────────────────────────
//
// The bridge runs its own AxonaPeer as a server-class highway node.
// Its WebSocket transport piggybacks on the existing browser-bridge
// WebSocket connections; no node-webrtc dependency.  See
// `bridge_axona_node.js` and `ws_transport.js` for the wire shape.
const bridgeNode = new BridgeAxonaNode({
  sendToConn: (connId, msg) => sendTo(connId, msg),
  isConnOpen: (connId) => connections.has(connId),
  // axona/4 — close a connection with the Upgrade-Required code when its
  // peer can't complete the authenticated handshake (e.g. it speaks the
  // legacy axona/3 hello).  This is the clean, proto-level upgrade
  // signal: the peer's kernel prints "[axona] UPGRADE REQUIRED …" on a
  // 4426 close.  (The WS-level version gate can't separate v3 from v4
  // because the peer app version is already numerically above any kernel
  // threshold; the proto at the hello layer is the real boundary.)
  closeConn: (connId, reason) => {
    const conn = connections.get(connId);
    if (conn?.ws) { try { conn.ws.close(CLOSE_UPGRADE_REQUIRED, reason); } catch { /* dying */ } }
  },
  log: (event, detail) => logDebug(`axona:${event}`, detail),
});
await bridgeNode.start();
// Bridge fill v0.8: the directory feed's source — every admitted socket that has
// bound an identity, plus every peer graduated off this door recently (it left
// the socket to live in the mesh; it is exactly a peer the bridge knows of and
// is not connected to). The kernel's cache refuses identities it already holds,
// so the bound ones cost one refused nomination each. No-op when not armed.
bridgeNode.setDirectorySource?.(() => {
  const out = [];
  for (const [cid, c] of connections) { if (c.admitted) { const nh = connNodeHex(cid); if (nh) out.push(nh); } }
  for (const nh of graduatedRecently.keys()) out.push(nh);
  return out;
});
log('axona-ready', {
  nodeId: idToHex(bridgeNode.nodeId),
  region: bridgeNode.identity.region.label,
});

// ── O1: kernel events into this bridge's log (BRIDGE_KERNEL_LOG=on) ──
// Registration and reads only — see kernel_log.js for why that is checkable
// rather than asserted. Installed immediately after start() so the manager
// exists and no decision made after this line goes unlogged. With the flag
// unset nothing is registered and the process is byte-identical to before.
const kernelLog = installKernelLog({
  peer:         bridgeNode.peer,
  axonaManager: bridgeNode.axon,
  sink: (level, event, fields) => (level === 'error' ? logErr : log)(event, fields),
});
log('kernel-log', {
  armed:     kernelLog.installed,
  reason:    kernelLog.reason,
  intakes:   kernelLog.intakes,
  latTrace:  latTraceOn(),          // the kernel's own gate, read at ITS construction
  requested: kernelLogOn(),
});

// ── Bridge directory + federation ────────────────────────────────────
// Advertise this bridge on the public directory topic so clients discover it
// and fail over to it, AND bootstrap this bridge INTO the live mesh as a node
// (outbound uplink) so it's one shared connectome and the directory federates.
// The testnet bridge opts out via BRIDGE_DIRECTORY=off (independent fleet).
const DIRECTORY_ON = String(process.env.BRIDGE_DIRECTORY ?? 'on').toLowerCase() !== 'off';
const SELF_URL = process.env.BRIDGE_PUBLIC_URL || null;
// Fail-closed federation (see uplink_policy.js). ON: dial only BRIDGE_UPSTREAMS,
// never the bridge book or the built-in prod bridges, and exit before advertising
// or listening if none answers.
const UPSTREAMS_ONLY = String(process.env.BRIDGE_UPSTREAMS_ONLY ?? 'off').toLowerCase() === 'on';

/** Minimal file-backed { get, set } for the DURABLE AUTHOR key (never the transport id). */
function fileAuthorStore(path) {
  const read = () => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } };
  return {
    get: (k) => read()[k] ?? null,
    set: (k, v) => {
      const o = read(); o[k] = v;
      try { mkdirSync(dirname(path), { recursive: true }); } catch { /* exists */ }
      writeFileSync(path, JSON.stringify(o, null, 2), { mode: 0o600 });
    },
  };
}

let bridgeBook = null;
if (DIRECTORY_ON && SELF_URL) {
  const bookPath = process.env.BRIDGE_BOOK_PATH
    || (process.env.STATE_DIRECTORY ? pathJoin(process.env.STATE_DIRECTORY, 'bridges.json') : 'bridges.json');
  bridgeBook = new BridgeBookStore({
    path:    bookPath,
    selfUrl: SELF_URL,
    self:    { lat: bridgeNode.identity.region.lat, lng: bridgeNode.identity.region.lng },
    log:     (event, detail) => log(`book:${event}`, detail),
  });
}

// The bridge's AUTHOR key is durable (I-ID: durable WHO, ephemeral WHERE) so a
// client can tell the same bridge announced again, rather than trusting the URL
// alone. It sits beside bridges.json in the same state dir, and it is the ONLY
// key a bridge persists — the transport identity is still minted fresh per start.
const authorPath = process.env.BRIDGE_AUTHOR_PATH
  || (process.env.STATE_DIRECTORY ? pathJoin(process.env.STATE_DIRECTORY, 'author.json') : 'author.json');
const authorStore = (DIRECTORY_ON && SELF_URL) ? fileAuthorStore(authorPath) : null;

// ── ISOLATION GATE (BRIDGE_UPSTREAMS_ONLY=on) ────────────────────────
// Runs BEFORE the directory publisher starts and BEFORE httpServer.listen (far
// below), and it is awaited, not backgrounded: a bridge in this mode either has
// its uplink to an explicitly named upstream, or the process ends here with a
// non-zero code, having advertised nothing and accepted nothing. It does not
// depend on BRIDGE_DIRECTORY or BRIDGE_PUBLIC_URL, so an isolated bridge can run
// with the directory off. The bridge book is not passed: in this mode it is never
// a source of candidates (uplink_policy.js), and passing null makes that plain.
// Default mode (flag unset) is untouched: the background block below still runs.
if (UPSTREAMS_ONLY) {
  let upstream = null;
  try {
    upstream = await bridgeNode.startUplink({ book: null, selfUrl: SELF_URL });
  } catch (err) {
    logErr('uplink-isolation-gate-error', { err: err?.message });
  }
  if (!upstream) {
    logErr('uplink-isolation-gate-failed', {
      reason: 'BRIDGE_UPSTREAMS_ONLY=on and no BRIDGE_UPSTREAMS seed reachable — exiting before directory and listen',
      seeds: String(process.env.BRIDGE_UPSTREAMS || '').split(',').map((s) => s.trim()).filter(Boolean),
    });
    process.exit(1);
  }
  log('uplink-up', { upstream, mode: 'upstreams-only' });
}

const directory = startDirectoryPublisher({
  peer:     bridgeNode.peer,
  identity: bridgeNode.identity,
  version:  VERSION,
  book:     bridgeBook,
  authorStore,
  log:      (event, detail) => log(`directory:${event}`, detail),
});

// Bootstrap into the mesh as a node (non-fatal, background). Once the uplink
// integrates, re-publish so this bridge's entry lands on the SHARED mesh.
// Skipped in upstreams-only mode: the isolation gate above already owns the uplink.
// 2.187.0: with socket-is-bootstrap on and no federation, the bridge still gets
// a mesh (or the flag has nothing to switch a newcomer onto), and that mesh is
// built with NO upstream and without consulting the upstream planner, whose
// fallback seeds are the production bridges. See bootMeshMode.
const BOOT_MESH = bootMeshMode({ upstreamsOnly: UPSTREAMS_ONLY, directoryOn: DIRECTORY_ON, selfUrl: SELF_URL, socketBootstrapOn: bridgeNode.socketBootstrapOn?.() === true });
if (BOOT_MESH) {
  bridgeNode.startUplink({ book: BOOT_MESH === 'federated' ? bridgeBook : null, selfUrl: SELF_URL, noUpstream: BOOT_MESH === 'mesh-only' })
    .then((upstream) => {
      if (upstream) { log('uplink-up', { upstream }); directory.republish?.('post-uplink'); }
      else if (BOOT_MESH === 'mesh-only') { log('uplink-none', { reason: 'mesh-only: socket-is-bootstrap on, no upstream dialled or planned' }); }
      else          { log('uplink-none', { reason: 'no reachable upstream — running as seed' }); }
    })
    .catch((err) => logErr('uplink-failed', { err: err.message }));
}

// ── HTTP server: /healthz + WebSocket upgrade host ───────────────────
const httpServer = http.createServer((req, res) => {
  // CORS — /healthz and /diag are read-only diagnostic endpoints that
  // peers fetch from their browser console (axona.net origin) to
  // introspect bridge state.  Permissive Access-Control-Allow-Origin
  // is safe here because the data is non-sensitive (no credentials,
  // no per-user info) and any peer that connects to the bridge could
  // already infer it from its own state.  GET only; we also handle the
  // pre-flight OPTIONS so browsers don't reject the simple request.
  const cors = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age':       '86400',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  // ── /__test/stall — deliberately block the event loop (smoke only) ─
  // Gated on BRIDGE_TEST_STALL=on (see TEST_STALL_ON above); 404s otherwise.
  if (TEST_STALL_ON && req.url?.startsWith('/__test/stall')) {
    const ms = Math.min(15_000, Number.parseInt(
      new URL(req.url, 'http://localhost').searchParams.get('ms') ?? '3500', 10));
    logErr('test-stall-begin', { ms });
    const until = Date.now() + ms;
    while (Date.now() < until) { /* synchronous busy-wait — the stall IS the point */ }
    const body = JSON.stringify({ stalledMs: ms });
    res.writeHead(200, {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...cors,
    });
    res.end(body);
    return;
  }

  if (req.url === '/healthz') {
    // G-8: minimal by default; full topology only with the operator token.
    const authed = operatorAuthed(req);
    // ── The public health SIGNAL (B2, 2026-07-28) ─────────────────────
    // `status` used to be the string 'ok', unconditionally, forever. A bridge
    // whose event loop was missing hello deadlines — or which had latched
    // `saturated` off a single stall (F6/N1) — still said ok, so the two worst
    // findings of the 4.48.0 review were invisible on our own infrastructure.
    //
    // The detail (roles, capacity, refusal counts) stays behind the operator
    // token: it is placement-relevant targeting information and does not belong
    // on an open endpoint. What is public is ONE derived bit. That bit is not
    // free — it tells an observer this bridge is under pressure right now — but
    // a health endpoint that cannot say "unwell" is worse than a coarse one that
    // can, and a monitor has no other way to know.
    //
    // Deliberately still HTTP 200: a saturated bridge is still a perfectly good
    // transport (a bridge never roots), and returning 5xx would invite a load
    // balancer to pull a working bridge out of rotation. The body carries the
    // verdict; the status line carries reachability.
    const adm = bridgeNode.getAdmission?.() ?? null;
    // null ⇒ UNKNOWN (manager not up / older kernel), never silently "healthy".
    const degraded = adm ? adm.saturated === true : false;
    const publicStatus = adm === null ? 'unknown' : (degraded ? 'degraded' : 'ok');
    let body;
    if (!authed) {
      // Unauthenticated liveness only — enough for clients/monitors to read the
      // deployed version and see that this bridge is in trouble, nothing that
      // fingerprints topology or names the seed.
      body = JSON.stringify({ status: publicStatus, version: VERSION, kernelVersion: KERNEL_VERSION });
    } else {
      // Count admitted vs pending so operators can see how many
      // connections passed the version gate.
      let admittedCount = 0, pendingCount = 0;
      for (const c of connections.values()) {
        if (c.admitted) admittedCount++; else pendingCount++;
      }
      body = JSON.stringify({
        status:         publicStatus,
        connections:    connections.size,
        admitted:       admittedCount,
        pending:        pendingCount,
        minPeerVersion:    MIN_PEER_VERSION,
        minKernelVersion:  MIN_KERNEL_VERSION,
        minPeerAppVersion: MIN_PEER_APP_VERSION,
        uptimeS:        Math.floor((Date.now() - startTs) / 1000),
        version:        VERSION,
        kernelVersion:  KERNEL_VERSION,
        nursery: {
          on:        NURSERY_ON,
          k:         ANCHOR_K,
          minPool:   ANCHOR_MIN_POOL,   // eligible pool needed before bounding engages
          intros:    nurseryIntros,
          fellBack:  nurseryFellBack,   // intros that used the full list (small net / below minPool)
          bounded:   nurseryIntros - nurseryFellBack,
          maxPeers:  MAX_PEERS,
          graduated: graduatedTotal,    // established peers released to free bridge slots
          unboundKickMs: UNBOUND_KICK_MS,
          unboundKicked,                // admitted sockets closed 4401 for never binding an identity
          turnRefreshOnly: turnRefreshOnlyTotal,   // 2.155.0: credential-only re-dials served
        },
        signals: {                                  // R5 (2.158.0): the per-socket relay meter
          rateLimit:   SIGNAL_RATE,                 // relayed signals allowed per socket per window; 0 = off
          windowMs:    SIGNAL_WINDOW_MS,
          rateLimited: signalRateLimitedTotal,      // dropped by the meter since start, all sockets
        },
        // P1.a / P1.b (axona-docs c7b0230): the registry's SIZE and counters,
        // never an id (v0.1 § Privacy); the gate's counters. Operator-only.
        graduatedSample: graduatedRegistry
          ? { on: true, rSample: GRADUATED_SAMPLE.rSample, ...graduatedRegistry.status(), checkIns: checkInsNoted }
          : { on: false },
        // 2.196.0: sizes and counters of the mesh sample, never an id. Operator-only.
        meshSample: meshSampleStats
          ? { on: true, r: MESH_SAMPLE.r, ...meshSampleStats.status() }
          : { on: false },
        // 2.197.0: the door reserve (Connection-Headroom v0.6). Sizes and counters only.
        doorReserve: (() => { try { return bridgeNode.doorReserveStatus?.() ?? null; } catch { return null; } })(),
        graduationGate: { on: GRADUATION_GATE_ON, cohortMs: COHORT_MS, held: gateHeldTotal, cohortOnlyGraduated },
        axona: {
          nodeId:         idToHex(bridgeNode.nodeId),
          region:         bridgeNode.identity.region.label,
          synaptomeSize:  bridgeNode.getSynaptome().length,
        },
        directory: {
          enabled: directory.enabled,
          url:     directory.url,
          known:   bridgeBook ? bridgeBook.count : 0,
        },
        uplink: bridgeNode.uplinkStatus(),
        // The WebRTC side of the degree cap. Null when no uplink or no cap —
        // which is different from a cap that is configured and idle.
        meshDegree: bridgeNode.meshDegree?.() ?? null,
        // Bridge fill v0.8 (axona-docs 9b1ed08): the embedded peer's fill —
        // armed or not, its cap, the kernel's last tick report, and the four
        // counters read separately (admitted identities, bound sockets, open
        // mesh channels, pending allocations). Operator-only like the rest.
        fill: bridgeNode.fillStatus?.() ?? null,
        // Axonic admission + measured capacity (B2). OPERATOR-ONLY: role counts,
        // saturation and refusal tallies say where and when placement pressure
        // would succeed, which is precisely what E-1 asks us not to publish.
        //
        // Read `capacity.helloPressure` with `capacity.tickLagWindow` in hand:
        // from kernel 4.49.0 `tickLagMaxMs` is a ROLLING max over that many
        // ticks, and `tickLagPeakMs` is the all-time worst kept for diagnosis
        // only. On a kernel below 4.49.0 the window fields are absent and
        // tickLagMaxMs is an all-time ratchet — see F6/N1.
        admission: adm,
        // Event-loop health — the smoking gun for admission drops under load.
        // A counter that silently reads zero is worse than no counter; these
        // are live gauges from the stall sampler.
        loop: {
          stalls:       stallCount,
          maxStallMs,
          lastStallMs,
          lastStallAgoS: lastStallEndAt ? Math.floor((Date.now() - lastStallEndAt) / 1000) : null,
        },
      });
    }
    res.writeHead(200, {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control':  'no-store',
      ...cors,
    });
    res.end(body);
    return;
  }
  // ── /diag — per-connection diagnostic snapshot ─────────────────────
  // Returns enough state to chase "why doesn't peer X receive my publishes":
  //   - is their conn admitted (client-hello passed)?
  //   - is their nodeId bound to a connId in WSTransport?
  //   - is that nodeId actually in the bridge's NH-1 synaptome?
  //     (if NOT, the bridge's pubsub fan-out skips them — root cause)
  //   - how long since we heard from them
  if (req.url === '/diag') {
    // G-8: /diag exposes per-connection IPs, node ids, and UAs — operator-only.
    // Closed by default (404, so the endpoint isn't even advertised) unless the
    // operator token is set and presented.
    if (!operatorAuthed(req)) {
      res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
      res.end('{"error":"not found"}');
      return;
    }
    const synaptome    = bridgeNode.getSynaptome();
    const synaptomeIds = new Set(synaptome.map(s => s.peerId));   // BigInts
    const now = Date.now();

    const conns = [];
    for (const [connId, conn] of connections) {
      const boundNodeId = bridgeNode.transport?.nodeIdFor?.(connId) ?? null;
      conns.push({
        connId,
        admitted:     conn.admitted,
        peerVersion:  conn.peerVersion,
        ageS:         Math.floor((now - conn.since)      / 1000),
        lastSeenAgoS: Math.floor((now - conn.lastSeenAt) / 1000),
        nodeId:       boundNodeId ? idToHex(boundNodeId) : null,
        inSynaptome:  boundNodeId ? synaptomeIds.has(boundNodeId) : false,
        // Round-trip measurement (2.191.0): the client's reported round trip on this socket, smoothed; null when none.
        rtt:          (() => { try { const r = boundNodeId ? bridgeNode.transport?.getRtt?.(boundNodeId) : null; return r ? { srtt: r.srtt, rttvar: r.rttvar, last: r.last, min: r.min, max: r.max, samples: r.samples, ageMs: r.ageMs } : null; } catch { return null; } })(),
        ip:           conn.ip,
        ua:           (conn.ua ?? '').slice(0, 80),
      });
    }

    // Axon roles the bridge currently holds.  Each entry shows the
    // topicId, whether the bridge created this role (root vs sub),
    // how many children (subscribers) are registered, and the
    // current cache size (how many messages are sitting in
    // replayCache waiting for late-arriving subscribers).  This is
    // the critical observability surface for debugging
    // publish-before-subscribe replay failures.
    // ROLES COME FROM THE KERNEL'S OWN ACCESSOR, not from hand-reading the role
    // objects. This block used to build its own row per role and read THREE
    // FIELD NAMES THAT DO NOT EXIST: `role.replayCache` (the field is `cache`;
    // replayCacheSize is only a constructor OPTION), `role.roleCreatedAt` (it is
    // `createdAt`) and `role.emptiedAt` (no such field anywhere in the kernel).
    // So cacheSize read 0 for every role and both ages read null, for as long as
    // this endpoint has existed — and on 2026-09-24 I used that zero to argue in
    // public that a production bridge was holding "141 roles with zero cached
    // messages". The number was a missing property, not a measurement.
    // `inspectRoles()` is maintained beside the role shape and already carries
    // nature (ROOT|BACKUP|CHILD), holder (this node's own sub/host intent),
    // subscribers and a real cache size. fence_diag_role_fields pins it.
    const axon = bridgeNode.axon;
    const axonRoles = (typeof axon?.inspectRoles === 'function')
      ? axon.inspectRoles().map((r) => ({
          topic:       r.topicId,
          isRoot:      r.isRoot,
          nature:      r.nature,               // ROOT | BACKUP | CHILD — a BACKUP is a pushed replica
          holder:      r.holder,               // this node's own peer.sub()/peer.host() intent
          subscribers: r.subscribers,          // seated subscriber COUNT (children is a subset)
          children:    r.children.length,      // a COUNT: inspectRoles returns child node ids and
                                               // /diag does not record node ids.
          cacheSize:   r.replayCacheSize,      // real: r.cache.length inside the kernel
          // Only becomeBackup() STAMPS this (rootClaim.js:283) — but nothing
          // CLEARS it. retireBackup() drops backupOf and _backupTopics and
          // leaves the stamp where it is, so a role that has finished its
          // standby life keeps ageing a clock nobody winds. On 2026-09-27 a
          // production row read nature=child with an age of 28.7 h against a
          // 60 s window, and the obvious reading — a standby stale for over a
          // day — was exactly backwards: it was a RETIRED backup, i.e. the
          // discharge path having WORKED. So read this field ONLY on rows where
          // nature === 'backup'; on any other nature it is a fossil of an
          // earlier life and means nothing about now. The backupsFresh /
          // backupsStale / backupsNever rollups below already filter that way,
          // which is why they can disagree with a raw scan of these rows.
          // null age = NEVER stamped, a different state from a large age and it
          // must not read as one. Compare against backupEvictMs below: past it,
          // a re-homed subscriber-less backup is dischargeable
          // (repairPlane.js:196). Undefined on a kernel older than 4.99.0.
          //
          // NOTE the window cannot fire under a LIVING principal: a root
          // re-arms full replication every ROOT_REPLICATE_FULL_MS (60 s) and
          // BACKUP_EVICT_MS is also 60 s, so a standby reads fresh for as long
          // as its root breathes — including when that root's cache is empty
          // and there is nothing left to stand by for. See axona-protocol#72.
          lastReplicaAt:    r.lastReplicaAt,
          lastReplicaAgeMs: r.lastReplicaAgeMs,
        }))
      : [];

    // The reap counters, lifted out of `admission` to the top level. The
    // question an operator asks of a climbing role count is "is the reaper
    // firing at all", and the answer should not be three levels down. Null on a
    // kernel older than 4.93.0, which is different from zero.
    const reaped = (() => {
      try { const a = axon?.inspectAdmission?.(); return a?.reaped ? { ...a.reaped } : null; } catch { return null; }
    })();

    const body = JSON.stringify({
      version:        VERSION,
      kernelVersion:  KERNEL_VERSION,
      minPeerVersion:    MIN_PEER_VERSION,
      minKernelVersion:  MIN_KERNEL_VERSION,
      minPeerAppVersion: MIN_PEER_APP_VERSION,
      bridge: {
        nodeId:        idToHex(bridgeNode.nodeId),
        region:        bridgeNode.identity.region.label,
        synaptomeSize: synaptome.length,
      },
      // O1, read-only. `admission` is the kernel's own counter block
      // (inspectAdmission): roles held against the ceiling, seated, saturated,
      // neverRoot, remaining grace, and the per-reason refusal tallies. On a
      // bridge neverRoot is true, so this is where "how often did something ask
      // this bridge to root, and what did it answer" becomes a number instead of
      // an inference from the previous hop. `kernelLog` reports whether the log
      // intake is armed and how many rows it has dropped to its own rate cap —
      // a gap in the log must be visible as a count, never as silence.
      // safeContext, not the raw block: /diag serializes with a plain
      // JSON.stringify, and one BigInt anywhere under this key would turn a
      // diagnostic endpoint into a 500 during the run that needed it.
      admission: (() => {
        try { const a = axon?.inspectAdmission?.(); return a ? safeContext(a) : null; } catch { return null; }
      })(),
      kernelLog: { ...kernelLog.stats(), armed: kernelLog.installed, intakes: kernelLog.intakes, latTrace: latTraceOn() },
      // The WebRTC half of this bridge's degree. `counts.connections` is the
      // INBOUND WebSocket half; the two are separate populations governed by
      // separate mechanisms, and reading one as the node's degree is how the
      // mesh side went unbounded unnoticed.
      meshDegree: bridgeNode.meshDegree?.() ?? null,
      fill: bridgeNode.fillStatus?.() ?? null,   // bridge fill v0.8
      // The connections list shows BOTH admitted & pending so we can
      // see peers stuck in the client-hello race or post-admit but
      // pre-handshake.
      counts: {
        connections: connections.size,
        admitted:    conns.filter(c => c.admitted).length,
        pending:     conns.filter(c => !c.admitted).length,
        inSynaptome: conns.filter(c => c.inSynaptome).length,
        // boundButNotInSynaptome is the "I told you so" bucket — the
        // bridge can't pubsub-forward to these.
        boundButNotInSynaptome:
          conns.filter(c => c.nodeId && !c.inSynaptome).length,
        axonRoles:   axonRoles.length,
        // The discriminator for role accrual. A role with NO subscribers and an
        // empty cache is reapable on sight (4.92.0); one with subscribers waits
        // out ROLE_IDLE_TTL_MS. Reading the two counts beside the reap counters
        // says which of those a standing role count is made of, without pulling
        // the whole role list.
        axonRolesSubscribed:   axonRoles.filter(r => r.subscribers > 0).length,
        axonRolesUnsubscribed: axonRoles.filter(r => r.subscribers === 0).length,
        axonSubscribers:       axonRoles.reduce((n, r) => n + r.subscribers, 0),
        axonRolesCaching:      axonRoles.filter(r => r.cacheSize > 0).length,
        // The standby population split by whether its principal has spoken
        // inside the discharge window. NEVER-stamped is counted apart from
        // STALE: a backup that has heard nothing at all and one whose root has
        // gone quiet are different states, and collapsing them is what made the
        // question unanswerable in the first place. Undefined ages (pre-4.99.0
        // kernel) fall in none of the three.
        backupsFresh:  axonRoles.filter(r => r.nature === 'backup' && r.lastReplicaAgeMs != null && r.lastReplicaAgeMs <= BACKUP_EVICT_MS).length,
        backupsStale:  axonRoles.filter(r => r.nature === 'backup' && r.lastReplicaAgeMs != null && r.lastReplicaAgeMs >  BACKUP_EVICT_MS).length,
        backupsNever:  axonRoles.filter(r => r.nature === 'backup' && r.lastReplicaAt === 0).length,
      },
      backupEvictMs: BACKUP_EVICT_MS,   // the threshold the ages above are read against
      reaped,
      axonRoles,
      connections: conns,
    }, null, 2);

    res.writeHead(200, {
      'Content-Type':   'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control':  'no-store',
      ...cors,
    });
    res.end(body);
    return;
  }

  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`axona-bridge ${VERSION}\n`);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
});

// ── WebSocket server ─────────────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws, req) => {
  const id = `c${(++connSeq).toString(36)}`;
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
          ?? req.socket.remoteAddress
          ?? 'unknown';
  const ua = req.headers['user-agent'] ?? '';
  const since = Date.now();

  // Snapshot the *existing* peer set BEFORE adding the new one — this
  // is what we'll send back as `peer-list`.  If we registered first,
  // the new peer would see itself in its own list.
  const existingPeers = [...connections.keys()];

  const conn = {
    ws, ip, since,
    lastSeenAt: since,
    pings: 0, pongs: 0, signalsRelayed: 0,
    ua,
    admitted: false,      // flipped to true after client-hello version check
    helloTimer: null,
    peerVersion: null,
    claimedRegion: null,  // top byte of the nodeId the client-hello CLAIMS (untrusted selection/order hint, anchor_select.claimedRegion). Kernels at 4.102.0 send none → null

    meshBound: null,      // last reported live mesh size (vitality); null until first ping carries it
    meshBoundAt: 0,       // freshness stamp for meshBound
  };
  connections.set(id, conn);

  log('connect', { connId: id, ip, total: connections.size, ua: ua.slice(0, 80) });

  // 1. Tell the peer the version gate exists *before* we close.  This
  //    isn't a `welcome` — peer-list / peer-joined / hello are
  //    deferred until client-hello passes.  The peer side sends
  //    'client-hello' immediately after open; if nothing arrives
  //    within HELLO_TIMEOUT_MS, we close with the upgrade-required
  //    code so old clients trying to ride through get an obvious
  //    failure mode instead of a silent ghost connection.
  sendTo(id, {
    type:           'version-gate',
    minPeerVersion: MIN_PEER_VERSION,
    serverT:        Date.now(),
  });

  const onHelloTimeout = () => {
    if (conn.admitted) return;
    // Stall-aware grace: if the event loop stalled during this connection's
    // hello window, the client's hello may be sitting UNREAD in the socket
    // buffer — closing now would punish it for our stall (the prod failure
    // mode). Re-arm once; the buffered hello is normally processed as the
    // loop drains, well before the retry fires.
    if (!conn.helloRetried && (stallTaintedSince(conn.since) || stallPending(Date.now()))) {
      conn.helloRetried = true;
      log('client-hello-grace', { connId: id, stallMs: lastStallMs });
      conn.helloTimer = setTimeout(onHelloTimeout, HELLO_TIMEOUT_MS);
      return;
    }
    logErr('client-hello-timeout', { connId: id, ms: HELLO_TIMEOUT_MS });
    try {
      // NON-terminal: no client-hello arrived, which is a stalled/suspended
      // socket far more often than an old build. Close 4408 (not 4426) so the
      // client reconnects instead of being falsely told to upgrade. No version
      // clause here — a timeout is not a version verdict.
      ws.close(CLOSE_HELLO_TIMEOUT,
        `client-hello not received within ${HELLO_TIMEOUT_MS}ms`);
    } catch {}
  };
  conn.helloTimer = setTimeout(onHelloTimeout, HELLO_TIMEOUT_MS);

  function admitConnection() {
    clearTimeout(conn.helloTimer);
    conn.helloTimer = null;
    conn.admitted = true;

    // 1a. Mint a short-lived TURN credential (2h expiry) bundled
    //     into welcome so peer JS never sees a long-term secret.
    const turn = makeTurnCredential(id);
    // axona/4 — mint a fresh per-connection nonce; it (with the connId)
    // is the channel-binding value the peer folds into its signed hello,
    // and we fold into ours.  A hello captured on one connection can't
    // be replayed onto another.
    const serverNonce = makeNonce();
    conn.serverNonce = serverNonce;
    sendTo(id, {
      type:          'welcome',
      connId:        id,
      serverT:       Date.now(),
      version:       VERSION,
      kernelVersion: KERNEL_VERSION,
      serverNonce,
      turn,
    });

    // 1b. 2.155.0: credential-only re-dial — the welcome above carried the
    //     fresh TURN credential; that is the whole exchange. No peer-list, no
    //     announce, no bootstrap hello. Release the socket with the graduation
    //     code once the welcome has been written (the client, meshed above its
    //     floor, keeps its mesh and does not reconnect).
    if (conn.turnRefreshOnly) {
      turnRefreshOnlyTotal++;
      log('client-hello-turn-refresh', { connId: id, peerVersion: conn.peerVersion });
      setTimeout(() => {
        try { conn.ws.close(CLOSE_GRADUATED, 'turn credential refreshed — returning to graduated'); } catch { /* dying */ }
      }, TURN_REFRESH_RELEASE_MS);
      return;
    }

    // 2. Introduce the newcomer to a BOUNDED, curated anchor set (W2 nursery)
    //    rather than the full admitted list — it self-expands via the mesh.
    //    BRIDGE_NURSERY=off, or too few eligible anchors, → full list.
    // Row 2 (Hold-and-Fill v0.5, axona-docs 4334504): regions come from the
    // BOUND nodeId (connRegion, as graduation already does), never from the
    // connection handle, whose first two characters are a sequence number.
    // The newcomer's own region is the client-hello claim, or null.
    const newcomerRegion = conn.claimedRegion;
    let admittedPeers;
    if (NURSERY_ON) {
      const cands = [];
      for (const [otherId, oc] of connections) {
        cands.push({ id: otherId, admitted: oc.admitted, since: oc.since, anchorUses: oc.anchorUses || 0, region: connRegion(otherId) });
      }
      const sel = selectAnchors(cands, {
        newId: id, newRegion: newcomerRegion, now: Date.now(), k: ANCHOR_K,
        minUptimeMs: ANCHOR_MIN_UPTIME_MS, minPool: ANCHOR_MIN_POOL,
      });
      admittedPeers = sel.anchors;
      // Record usage so the anti-concentration penalty spreads future intros.
      for (const aid of admittedPeers) {
        const ac = connections.get(aid);
        if (ac) ac.anchorUses = (ac.anchorUses || 0) + 1;
      }
      nurseryIntros++;
      if (sel.fellBack) nurseryFellBack++;
    } else {
      admittedPeers = [];
      for (const [otherId, otherConn] of connections) {
        if (otherId === id) continue;
        if (!otherConn.admitted) continue;
        admittedPeers.push(otherId);
      }
    }
    // SAME-REGION FIRST (#362): the kernel dials the list in order and only
    // the first few ICE negotiations complete inside the connect window, so
    // list order decides which mesh links actually form. A newcomer that
    // never links its region-mates can't recruit an in-region cohort or
    // resolve an in-region heir — its sole-copy topics die with it or strand
    // on out-of-region holders routed reads never find (the alert-bot loss).
    // Stable partition: region-mates keep their relative order up front, the
    // rest follow unchanged. Regions by bound nodeId (row 2); with the
    // newcomer's region unknown the list keeps its order.
    admittedPeers = orderSameRegionFirst(admittedPeers, connRegion, newcomerRegion);
    // Socket-is-bootstrap v0.5, RULE 1: the bridge introduces ITSELF, first,
    // under its reserved connection id — to a client whose kernel carries the
    // route rule and the attempt id (reservedIdFor decides; null otherwise).
    // The client dials it as it dials any peer-list entry (mesh.js:706).
    const selfRid = bridgeNode.reservedIdFor?.(conn) ?? null;
    if (selfRid) admittedPeers = [selfRid, ...admittedPeers];
    // P1.a: the sample of the graduated rides in ITS OWN field; `peers` stays
    // connection handles. The newcomer's own id is excluded when the bridge
    // already knows it (a list sent before the hello binds cannot exclude).
    // 2.196.0: the mesh sample rides in the same field, after the registry's.
    const { ids: graduatedSample, fromRegistry } = introductionSample(id);
    recordIntroduction(conn, admittedPeers, fromRegistry > 0);
    sendTo(id, graduatedSample.length
      ? { type: 'peer-list', peers: admittedPeers, graduated: graduatedSample, serverT: Date.now() }
      : { type: 'peer-list', peers: admittedPeers, serverT: Date.now() });

    // 3. Tell existing admitted peers that someone new arrived.
    const announcedTo = broadcast(
      { type: 'peer-joined', peerId: id, serverT: Date.now() },
      id,
    );
    log('peer-announce', { connId: id, peers: admittedPeers.length, announcedTo });

    // 4. Axona bootstrap-offer.  The peer's BridgeTransport replies
    //    with an authenticated hello-ack proving its nodeId; that's
    //    when our bridge node admits this browser into its synaptome.
    bridgeNode.sendHello(id, serverNonce);

    // 5. Bootstrap-nursery: the newcomer took a slot; if we're now over the
    //    cap, graduate an established, mesh-capable peer to free one. Deferred a
    //    tick so this newcomer's own peer-list/mesh negotiation starts first.
    setTimeout(maybeGraduate, 0);
  }

  ws.on('message', (data, isBinary) => {
    // Any inbound bytes — even a malformed payload — count as proof
    // the peer is still alive.  Stamping liveness before parse means
    // a peer that briefly sends junk doesn't get kicked for being
    // idle on top of that.
    conn.lastSeenAt = Date.now();

    if (isBinary) {
      logDebug('binary-dropped', { connId: id, bytes: data.length });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString(), bigintReviver);
    } catch (err) {
      logErr('bad-json', { connId: id, err: err.message });
      return;
    }

    // Version gate.  Before client-hello passes, the ONLY message we
    // accept is client-hello itself.  Everything else (ping, signal,
    // axona, etc.) is silently dropped so we don't leak state — and
    // never relay axona-protocol frames from un-validated peers.
    if (!conn.admitted) {
      if (msg.type !== 'client-hello') {
        logDebug('pre-hello-message-dropped', { connId: id, type: msg.type });
        return;
      }
      const peerVersion = typeof msg.version === 'string' ? msg.version : null;
      conn.peerVersion = peerVersion;
      conn.kernelVersion = typeof msg.kernelVersion === 'string' ? msg.kernelVersion : null;
      // Row 2 (Hold-and-Fill v0.5): the newcomer's keyspace region is wanted
      // for the peer-list sent on admission, and the bridge binds the
      // authenticated nodeId only on hello-ack, which comes AFTER that list.
      // A client-hello that carries `nodeId` supplies the region as a CLAIM:
      // an untrusted selection/order hint. It chooses the claimant's anchors
      // and orders the claimant's list; through those anchors' shared
      // anchorUses counters it shifts later newcomers' scores, and it steers
      // introductions toward the claimed region (Aster c771508b). It is never
      // a binding, an authentication, a graduation region or a custody
      // authority; those read the bound identity (connRegion). Kernels at
      // 4.102.0 send no nodeId; the claim is then null and no same-region
      // affinity applies to that newcomer (before this change the affinity
      // grouped by the connection handle's first two characters, a sequence
      // number).
      conn.claimedRegion = claimedRegion(msg);
      // 2.155.0: a graduated client back for a TURN credential only (kernel
      // 4.108.0 sends `intent: 'turn-refresh'`). It gets welcome with the
      // credential and nothing else: no peer-list, no announce, no bootstrap
      // hello, and the socket is released with 4200 once the welcome is
      // written. Before this every graduate re-dialled as a newcomer every
      // TTL − safety and dialled anchors it already held.
      conn.turnRefreshOnly = (msg.intent === 'turn-refresh');
      if (!peerVersion) {
        logErr('client-hello-missing-version', { connId: id });
        try {
          ws.close(CLOSE_UPGRADE_REQUIRED,
            `client-hello must include 'version' (min v${MIN_PEER_VERSION})`);
        } catch {}
        return;
      }
      // Wire-format major gate (2026-06 partition). The new network speaks
      // wire major REQUIRED_WIRE_MAJOR; a peer that sends a different major — or
      // (a pre-flag-day peer) omits wireVersion entirely — belongs to the old
      // network and is refused here, before any frame is relayed. This is the
      // clean early half of the partition; the auth-proto bump is the hermetic
      // backstop even if a peer reaches the channel layer.
      const peerWireMajor = (typeof msg.wireVersion === 'string')
        ? msg.wireVersion.split('.')[0] : null;
      if (peerWireMajor !== REQUIRED_WIRE_MAJOR) {
        logErr('client-hello-wire-mismatch', {
          connId: id, peerVersion, peerWire: msg.wireVersion ?? null, requiredMajor: REQUIRED_WIRE_MAJOR,
        });
        try {
          ws.close(CLOSE_UPGRADE_REQUIRED,
            `wire ${msg.wireVersion ?? 'legacy'} incompatible (need major ${REQUIRED_WIRE_MAJOR}); ` +
            `reload axona.net / the demo to upgrade`);
        } catch {}
        return;
      }
      // Kernel-version floor (STRICT_VERSION island): isolate older kernels
      // that can't serve as pub/sub roots. Gated on the optional STRICT_MIN_KERNEL
      // env; the client-hello carries `kernelVersion` (kernel ≥ 4.8.1). A missing
      // field means a pre-4.8.1 build → rejected when the floor is set.
      if (STRICT_MIN_KERNEL) {
        const peerKernel = typeof msg.kernelVersion === 'string' ? msg.kernelVersion : null;
        if (!peerKernel || !gteVersion(peerKernel, STRICT_MIN_KERNEL)) {
          logErr('client-hello-kernel-too-old', {
            connId: id, peerVersion, peerKernel, minKernel: STRICT_MIN_KERNEL,
          });
          try {
            ws.close(CLOSE_UPGRADE_REQUIRED,
              `kernel v${peerKernel ?? 'legacy'} below minimum v${STRICT_MIN_KERNEL}; reload to upgrade`);
          } catch {}
          return;
        }
      }
      // Two-stage gate: the absolute floor (MIN_PEER_VERSION) AND the
      // namespace-aware flag-day floor for the v2.9.0 envelope (C-2/E-4).
      // Report whichever bound actually binds (the higher of the two), so
      // the close reason names the version the client must reach.
      const { floor, ns } = flagDayFloor(peerVersion);
      const effectiveMin = gteVersion(floor, MIN_PEER_VERSION) ? floor : MIN_PEER_VERSION;
      if (!gteVersion(peerVersion, MIN_PEER_VERSION) || !gteVersion(peerVersion, floor)) {
        logErr('client-hello-too-old', {
          connId: id, peerVersion, ns, floor, minPeerVersion: MIN_PEER_VERSION, effectiveMin,
        });
        try {
          ws.close(CLOSE_UPGRADE_REQUIRED,
            `peer v${peerVersion} below minimum v${effectiveMin} (${ns}); ` +
            `reload axona.net / the demo to upgrade`);
        } catch {}
        return;
      }
      log('client-hello-admitted', {
        connId: id, peerVersion, ns, floor, minPeerVersion: MIN_PEER_VERSION,
      });
      admitConnection();
      return;
    }

    switch (msg.type) {
      // Mesh re-warm bootstrap (kernel #332, facet 2): an established peer
      // whose WebRTC mesh dissolved has an empty routing table, so its
      // self-integration can't find anyone — the join-time peer-list was a
      // one-shot. On request, resend the current admitted peer-list; the
      // client's mesh layer re-initiates to everyone it lacks. Rate-limited
      // client-side (kernel MESH_REWARM_COOLDOWN_MS); harmless if repeated.
      case 'peer-list-request': {
        if (!conn.admitted) break;
        const admittedPeers = [];
        for (const [otherId, otherConn] of connections) {
          if (otherId === id) continue;
          if (!otherConn.admitted) continue;
          admittedPeers.push(otherId);
        }
        // Socket-is-bootstrap v0.5: a re-warm list carries the reserved id too
        // (the client's mesh skips an id it already holds).
        const selfRid = bridgeNode.reservedIdFor?.(conn) ?? null;
        if (selfRid) admittedPeers.unshift(selfRid);
        const { ids: graduatedSample, fromRegistry } = introductionSample(id);
        recordIntroduction(conn, admittedPeers, fromRegistry > 0);
        sendTo(id, graduatedSample.length
          ? { type: 'peer-list', peers: admittedPeers, graduated: graduatedSample, serverT: Date.now() }
          : { type: 'peer-list', peers: admittedPeers, serverT: Date.now() });
        log('peer-list-rerequest', { connId: id, peers: admittedPeers.length, graduated: graduatedSample.length });
        break;
      }

      case 'ping': {
        conn.pings++;
        // Vitality-based graduation (#374): the client piggybacks its live mesh
        // size on the heartbeat. Record it (with a freshness stamp) so
        // maybeGraduate() releases the best-meshed peer on evidence, not a
        // uptime guess. Ignore malformed values (old clients omit the field).
        // Round-trip measurement (2.191.0): a 4.148.0+ client carries its own
        // measured round trip to this bridge. Recorded for the connection it
        // arrived on; an older client omits the field. Measurement only.
        if (typeof msg.rtt === 'number') {
          try { bridgeNode.transport?.recordRtt?.(id, msg.rtt); } catch { /* measurement only */ }
        }
        if (Number.isInteger(msg.meshBound) && msg.meshBound >= 0) {
          conn.meshBound   = msg.meshBound;
          conn.meshBoundAt = Date.now();
          // Two-sided release (2.190.0): the client's OWN view of its channel
          // to this bridge, from the same heartbeat as the mesh report. A
          // boolean from kernel 4.137.0+; anything else is "did not say".
          conn.bridgeBound = (typeof msg.bridgeBound === 'boolean') ? msg.bridgeBound : undefined;
          // Socket-is-bootstrap v0.5, rule 4: a fresh qualifying report on a
          // connection whose channel to this bridge has bound releases the socket.
          if (maybeCloseBootstrapSocket(id)) break;
        }
        try {
          ws.send(JSON.stringify({
            type:    'pong',
            t:       msg.t,                // echo client timestamp unchanged
            serverT: Date.now(),
          }));
          conn.pongs++;
          logDebug('pong', { connId: id, n: conn.pings });
        } catch (err) {
          logErr('pong-send-failed', { connId: id, err: err.message });
        }
        break;
      }

      case 'turn-refresh': {
        // In-band TURN credential refresh (kernel 4.60.0). A long-lived meshed
        // client whose 2h credential is about to lapse asks for a fresh one over
        // its existing socket, so it never closes a healthy connection to
        // re-welcome (which would reject in-flight bridge requests). Mint a new
        // credential and return it in a `turn` frame. Admitted peers only.
        if (!conn.admitted) break;
        const turn = makeTurnCredential(id);
        if (turn) sendTo(id, { type: 'turn', turn, serverT: Date.now() });
        logDebug('turn-refresh', { connId: id, minted: !!turn });
        break;
      }

      case 'axona': {
        // Axona wire frame from the peer.  The transport unpacks
        // req/res/ntf, dispatches to handlers, and writes the
        // response back through the same connection.
        if (msg.payload && typeof msg.payload === 'object') {
          bridgeNode.handleAxonaFrame(id, msg.payload);
        }
        break;
      }

      case 'signal': {
        // Relay opaque SDP / ICE between peers.  The bridge does not
        // inspect `payload` — it only validates that `to` is connected
        // and rewrites the addressing so the recipient knows who sent it.
        const to = msg.to;
        if (typeof to !== 'string') {
          logErr('signal-missing-to', { connId: id });
          break;
        }
        // Socket-is-bootstrap v0.5, RULE 2: a signal addressed to the bridge's
        // own reserved id is neither relayed nor dropped — it enters the
        // bridge's mesh under the door key for THIS connection (the sender is
        // known only by its connection id; no node id is used before the
        // channel's handshake). Answers come back over this socket through
        // the door sink. Only an admitted connection may negotiate with us.
        if (conn.admitted && bridgeNode.isReservedId?.(to)) {
          if (bridgeNode.deliverDoorSignal(id, msg.payload)) { conn.signalsToBridge = (conn.signalsToBridge || 0) + 1; break; }
        }
        if (!connections.has(to)) {
          // Recipient is gone — silently drop.  This is a normal race:
          // a peer-left event raced past the signaling message.  We
          // don't surface an error to the sender because the sender
          // will receive `peer-left` and clean up on its own.
          logDebug('signal-drop-unknown-to', { connId: id, to });
          break;
        }
        // R5: the per-socket meter, counted on every relay attempt to a
        // present recipient (door signals above and unknown recipients are not
        // relays). One log line per window when the limit is first crossed.
        if (SIGNAL_RATE > 0) {
          const nowMs = Date.now();
          if (!conn.sigWinStart || nowMs - conn.sigWinStart >= SIGNAL_WINDOW_MS) { conn.sigWinStart = nowMs; conn.sigWinCount = 0; conn.sigWinLogged = false; }
          conn.sigWinCount = (conn.sigWinCount | 0) + 1;
          if (conn.sigWinCount > SIGNAL_RATE) {
            signalRateLimitedTotal++;
            conn.signalsRateLimited = (conn.signalsRateLimited | 0) + 1;
            if (!conn.sigWinLogged) { conn.sigWinLogged = true; log('signal-rate-limited', { connId: id, limit: SIGNAL_RATE, windowMs: SIGNAL_WINDOW_MS, dropped: 1 }); }
            break;
          }
        }
        const delivered = sendTo(to, {
          type:    'signal',
          from:    id,
          payload: msg.payload,
        });
        if (delivered) {
          conn.signalsRelayed++;
          logDebug('signal-relay', { from: id, to, n: conn.signalsRelayed });
        }
        break;
      }

      default:
        logDebug('unknown-type', { connId: id, type: msg.type });
    }
  });

  ws.on('close', (code, reason) => {
    const lifeS = Math.floor((Date.now() - since) / 1000);
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    connections.delete(id);

    // Departure hint (#364-B, TEMPORARY testnet-era crutch): capture the
    // authenticated nodeId bound to this connection BEFORE handleConnClosed
    // clears the binding, and include it in the peer-left broadcast. Peers
    // use it to purge the departed node's pub/sub ghosts (beacons, table
    // entries) immediately instead of waiting hours for natural forgetting.
    // Today every node holds its bridge socket for its whole session, so a
    // socket close ≈ the node is gone. Once nodes graduate and legitimately
    // drop their bridge socket while remaining valid mesh members, this hint
    // becomes inaccurate — receivers therefore ignore it whenever they hold
    // a live channel to the subject, which keeps it safe to leave in place.
    let departedNodeId = null;
    try {
      const bound = bridgeNode.transport?.nodeIdFor?.(id);
      if (typeof bound === 'bigint') departedNodeId = bound.toString(16).padStart(66, '0');
      else if (typeof bound === 'string') departedNodeId = bound;
    } catch { /* unbound (pre-hello) connection — no hint to give */ }

    // 2.200.0 A RETURN IS A CHECK-IN: read the node BEFORE the binding is
    // cleared; a few seconds on, a node this bridge still holds a mesh channel
    // to is recorded in the registry (graduated_registry.js noteCheckIn).
    const checkInHex = graduatedRegistry ? connNodeHex(id) : null;
    // Let the embedded Axona node clean up its bindings + reject any
    // pending requests to this peer.
    bridgeNode.handleConnClosed(id);
    if (checkInHex) {
      const tm = setTimeout(() => {
        try { if (noteCheckIn(graduatedRegistry, checkInHex, bridgeNode.meshPeerIds?.() ?? [], Date.now())) checkInsNoted++; } catch { /* best-effort */ }
      }, CHECK_IN_GRACE_MS);
      if (typeof tm.unref === 'function') tm.unref();
    }

    // Tell everyone remaining that this peer is gone.  They'll tear
    // down their RTCPeerConnection for this id (and, when nodeId is
    // present, purge the departed node's pub/sub ghosts).
    const notifiedCount = broadcast(
      { type: 'peer-left', peerId: id, nodeId: departedNodeId ?? undefined, serverT: Date.now() },
      null,   // peer is already removed from the registry
    );

    log('disconnect', {
      connId:    id,
      nodeId:    departedNodeId ? departedNodeId.slice(0, 12) : null,   // departure-hint subject (#364-B)
      code,
      reason:    reason?.toString() ?? '',
      lifeS,
      pings:     conn.pings,
      pongs:     conn.pongs,
      signals:   conn.signalsRelayed,
      notified:  notifiedCount,
      remaining: connections.size,
    });
  });

  ws.on('error', (err) => {
    logErr('ws-error', { connId: id, err: err.message });
  });
});

// ── Idle-timeout sweep ───────────────────────────────────────────────
//
// Scan every IDLE_CHECK_INTERVAL_MS for connections that haven't sent
// us anything in IDLE_TIMEOUT_MS.  Forcibly terminate them.  This is
// the cure for ghost peers: a peer whose underlying TCP socket gets
// silently dropped (radio off mid-flight, OS kills backgrounded tab,
// upstream router NATs out an idle binding) never sends a WebSocket
// close frame, so without this sweep the connection sits in our map
// forever and everyone else keeps trying to reach a corpse.
//
// terminate() rather than close() because close() blocks waiting for
// the dead peer's close-frame reply, which by definition will never
// arrive.  terminate() rips the socket and fires the 'close' event
// with code 1006 — our existing close handler then broadcasts the
// peer-left to the rest of the mesh.
function sweepIdleConnections() {
  const now = Date.now();
  // Stall-aware grace: if the event loop stalled inside this idle window, the
  // liveness stamps are stale because WE weren't reading — pings were arriving
  // (prod capture: kicked clients showed lastPings 40-57). Skip the sweep
  // until the stall is outside the idle window; drained frames re-stamp
  // liveness in the meantime, and genuinely-dead peers are kicked as soon as
  // sweeps resume (≤ IDLE_TIMEOUT_MS + one check interval after the stall).
  if (stallTaintedSince(now - IDLE_TIMEOUT_MS) || stallPending(now)) {
    log('idle-sweep-skipped', { reason: 'loop-stall', stallMs: lastStallMs });
    return;
  }
  const toKick = [];
  const unbound = [];
  for (const [id, conn] of connections) {
    const idleMs = now - conn.lastSeenAt;
    if (idleMs > IDLE_TIMEOUT_MS) { toKick.push({ id, conn, idleMs }); continue; }
    // Unbound kick: admitted, older than the deadline, and no identity bound
    // to this socket. The idle sweep cannot see these — they pong.
    if (UNBOUND_KICK_MS > 0 && conn.admitted && (now - conn.since) > UNBOUND_KICK_MS && !boundNodeIdOf(id)) {
      unbound.push({ id, conn, ageMs: now - conn.since });
    }
  }
  // Close after the iteration so the close-handler's connections.delete()
  // doesn't mutate the map mid-walk.
  for (const { id, conn, ageMs } of unbound) {
    unboundKicked++;
    log('unbound-kick', { connId: id, ageMs, peerVersion: conn.peerVersion, pongs: conn.pongs });
    try { conn.ws.close(CLOSE_UNAUTHENTICATED, `no identity bound within ${UNBOUND_KICK_MS} ms of admission`); }
    catch (err) { logErr('unbound-kick-close-failed', { connId: id, err: err.message }); }
  }
  if (toKick.length === 0) return;
  for (const { id, conn, idleMs } of toKick) {
    log('idle-kick', { connId: id, idleMs, lastPings: conn.pings });
    try { conn.ws.terminate(); }
    catch (err) { logErr('terminate-failed', { connId: id, err: err.message }); }
  }
}
/** The authenticated nodeId bound to connection `id` by the transport, or null. */
function boundNodeIdOf(id) {
  try { const b = bridgeNode.transport?.nodeIdFor?.(id); return (b === undefined || b === null) ? null : b; }
  catch { return null; }
}
const idleSweepTimer = setInterval(sweepIdleConnections, IDLE_CHECK_INTERVAL_MS);

// ── Boot ─────────────────────────────────────────────────────────────
httpServer.listen(PORT, HOST, () => {
  log('listen', {
    host:                  HOST,
    port:                  PORT,
    logLevel:              LOG_LEVEL,
    version:               VERSION,
    idleTimeoutMs:         IDLE_TIMEOUT_MS,
    idleCheckIntervalMs:   IDLE_CHECK_INTERVAL_MS,
    turnMinting:           TURN_AUTH_SECRET ? 'enabled' : 'disabled (no TURN_AUTH_SECRET)',
    turnUrls:              TURN_AUTH_SECRET ? TURN_URLS : [],
    turnTtlSeconds:        TURN_AUTH_SECRET ? TURN_TTL_SECONDS : 0,
  });
  // Say which advertised relays actually answer. Advertising one that does
  // not is a client-visible defect and used to be invisible from here.
  if (TURN_AUTH_SECRET) probeTurnUrls(TURN_URLS);
});

// ── Graceful shutdown ────────────────────────────────────────────────
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutdown-begin', { signal, connections: connections.size });
  clearInterval(idleSweepTimer);
  directory.stop();

  // Graceful departure (kernel ≥2.13.0).  The bridge is super-central —
  // in every peer's synaptome and XOR-close to every us-east/* topic, so
  // it's a root axon for most topics.  A hard `systemctl restart` drops
  // all sockets at once and wipes those in-memory roots; peers only
  // re-anchor on their next refreshTick (≤10 s), which is when pub/sub
  // visibly stalls mesh-wide.  Announcing `peer-leaving` over the
  // still-open sockets first lets every peer evict the bridge and
  // re-anchor their subscriptions/roles immediately — a proactive
  // sub-second handoff instead of a reactive stall.  Bounded so a slow
  // or dead peer can't wedge the shutdown.
  try {
    const peer = bridgeNode?.peer;
    if (peer && typeof peer.leave === 'function') {
      await Promise.race([
        peer.leave({ drain: true, notify: true, timeoutMs: 1000 }),
        new Promise(resolve => setTimeout(resolve, 1500)),
      ]);
      log('shutdown-peer-left', {});
    }
  } catch (err) {
    logErr('shutdown-peer-leave-failed', { err: err.message });
  }

  for (const [id, { ws }] of connections) {
    try { ws.close(1001, 'server shutting down'); }
    catch (err) { logErr('close-failed', { connId: id, err: err.message }); }
  }

  httpServer.close(() => {
    log('shutdown-complete', {});
    process.exit(0);
  });

  // Force exit after 5s if hangouts won't release.
  setTimeout(() => {
    logErr('shutdown-forced', {});
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logErr('uncaught', { err: err.message, stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  logErr('unhandled-rejection', { reason: String(reason) });
});
