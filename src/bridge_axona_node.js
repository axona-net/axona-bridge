// =====================================================================
// bridge_axona_node.js — orchestrates the bridge's embedded AxonaPeer.
//
// Analogous to axona-peer/src/axona_node.js (AxonaNode), but on the
// server side:
//   - Uses BridgeEngine (server flavor, MAX_SYNAPTOME=256)
//   - Uses WebSocketTransport over the bridge's existing WebSocket
//     connections (browser ↔ bridge), not WebRTC
//   - Identity is loaded from disk (persistent across restarts)
//
// Public class: BridgeAxonaNode.  Construct, call start(),
// then use the methods exposed below to feed bridge events
// (sendToConn, isConnOpen, handleConnClosed, handleIncoming) so the
// transport can reach the bridge's WebSocket pool.
//
// The hello / hello-ack handshake is the same envelope shape the
// browser uses on its WebRTC mesh:
//   bridge → browser:  { k: 'ntf', type: 'hello',
//                        body: { proto: 'axona/3', nodeId: <hex> } }
//   browser → bridge:  { k: 'ntf', type: 'hello-ack',
//                        body: { proto: 'axona/3', nodeId: <hex> } }
// Server.js triggers the hello on welcome, and on hello-ack the
// transport binds nodeId↔connId.
// =====================================================================

import {
  AxonaPeer,
  NeuronNode,
  Synapse,
  buildAuthHello,
  verifyAuthHello,
  cbvFromNonces,
  sign as edSign,
} from '@axona/protocol';

// I4: kernel v1.0 dropped clz64 in favour of the 264-bit clz264 (it
// lives at utils/hexid.js).  Bridge node.id is still on the legacy
// 64-bit BigInt path (top 64 bits of kernel hex identity from #46-style
// migration), so we keep a fast Math.clz32-chunks shim here — same
// shape as axona-peer/src/axona_node.js and dht-sim's TransportAxonaEngine.
function clz64(x) {
  if (x === 0n) return 64;
  const hi = Number((x >> 32n) & 0xFFFFFFFFn);
  if (hi !== 0) return Math.clz32(hi);
  const lo = Number(x & 0xFFFFFFFFn);
  return 32 + Math.clz32(lo);
}

import { CompositeTransport } from '@axona/protocol/transport/web/composite.js';
import { readDispatchCapability } from '@axona/protocol/registry/index.js';
import { BridgeEngine }       from './bridge_engine.js';
import { WebSocketTransport } from './ws_transport.js';
import { loadOrDeriveIdentity, idToHex } from './identity.js';
import { resolveFillArming, assertArmedModules } from './fill_arming.js';
import { DirectoryFeed } from './directory_feed.js';
import { resolveDoorReserve, reserveArming, doorRetryAfter } from './door_reserve.js';
import { resolveMeshSample } from './mesh_sample.js';
import { installObligedPeers } from './obliged_peers.js';
import {
  resolveSocketBootstrap, mintDoorEpoch, reservedId, doorKey, parseDoorKey, isOwnDoorKey,
  gteVersion as sbGteVersion, SlidingBudget, RecentlyRetired, assertKernelSurfaces,
} from './socket_bootstrap.js';
// NB: ./uplink.js (and its node-datachannel polyfill) is imported LAZILY inside
// startUplink() so the native WebRTC module only loads when an uplink is actually
// used — the testnet/uplink-off path never pays for it.
// pubsub_axonal.js (legacy { msg, publisher } wrapper) retired in I4.
// Bridge participates in pub/sub via the kernel's unified API on
// AxonaPeer — peer.pub / peer.sub / peer.pull / peer.metrics.

export class BridgeAxonaNode {
  /**
   * @param {Object} opts
   * @param {(connId: string, msg: object) => boolean} opts.sendToConn
   * @param {(connId: string) => boolean}              opts.isConnOpen
   * @param {(event:string, data?:object) => void}     [opts.log]
   */
  constructor({ sendToConn, isConnOpen, closeConn = null, log, env = process.env }) {
    if (typeof sendToConn !== 'function' || typeof isConnOpen !== 'function') {
      throw new TypeError('BridgeAxonaNode: sendToConn + isConnOpen required');
    }
    this._sendToConn = sendToConn;
    this._isConnOpen = isConnOpen;
    this._closeConn  = typeof closeConn === 'function' ? closeConn : () => {};
    this._log = log ?? (() => {});

    // Bridge fill v0.8 (axona-docs 9b1ed08): arm Hold-and-Fill Rule 2 on the
    // embedded peer from BRIDGE_SYNAPTOME_MAINTAIN / BRIDGE_ATTEMPT_GUARD /
    // BRIDGE_ADMISSION_GATE, exactly as the relay launcher arms a relay.
    // Resolved HERE, at construction, so a bridge configured with maintenance
    // and no guard, or with the triad and no explicit cap, never comes up
    // (fill_arming.js carries the refusals). All three unset — every bridge
    // today — resolves to no options, no cap, the legacy mesh-cap resolver,
    // and a WebSocket transport that reports nothing: byte-for-byte the
    // behaviour before this change.
    this._arming = resolveFillArming(env);

    // Socket-is-bootstrap v0.5 (axona-docs 7a27d24): resolved at construction
    // (a bad value refuses here), OFF by default. The door epoch is minted
    // once per process; the reserved id and every door-domain key carry it.
    this._sb = resolveSocketBootstrap(env);
    this._doorEpoch  = this._sb.on ? mintDoorEpoch() : null;
    this._reservedId = this._sb.on ? reservedId(this._doorEpoch) : null;
    this._sbBudget   = this._sb.on ? new SlidingBudget(this._sb.makeRoomPerMin) : null;
    this._sbRetired  = this._sb.on ? new RecentlyRetired(this._sb.cooldownMs) : null;
    /** connIds whose door channel to this bridge has BOUND (rule 4 reads it). @type {Set<string>} */
    this._doorChannelBound = new Set();
    /** Unsubscribes the composite route-change listener that marks a SWITCH to a door channel as bound (2.175.0). */
    this._offRouteChanged = null;
    this._sbStats = {
      signalsIn: 0, signalsOut: 0, sinkDropsClosed: 0, offersRefusedCooldown: 0,
      switches: 0, bornSuperseded: 0, routeReplacement: 0,
      makeRoomRetires: 0, refused: { cooldown: 0, gate: 0, budget: 0, noVictim: 0 },
      socketsClosedBootstrap: 0, doorBoundOnSwitch: 0,
    };

    this._identity  = null;
    this._engine    = null;
    this._node      = null;
    this._transport = null;   // inbound server WS (browser ↔ bridge); kept for feed methods
    this._composite = null;   // node.transport = [server WS, (optional) outbound uplink]
    this._uplink    = null;   // { transport, upstream } once the bootstrap uplink is up
    this._peer      = null;

    // axona/4 — signer adapter for the authenticated handshake (the
    // identity object holds privateKey + pubkeyHex but no sign()), and
    // the per-connection serverNonce that anchors each link's CBV.
    this._authIdentity     = null;
    this._serverNonceByConn = new Map();

    /** @type {Map<string, 'pending'|'complete'>} connId → handshake state */
    this._helloByConnId = new Map();
  }

  /** CBV for a bridge link = the connection's serverNonce + connId. */
  _bridgeCbv(connId) {
    const nonce = this._serverNonceByConn.get(connId);
    if (!nonce) return null;
    return cbvFromNonces(nonce, connId, 'bridge');
  }

  get identity()  { return this._identity; }
  get nodeId()    { return this._identity?.id ?? null; }
  get peer()      { return this._peer; }
  get transport() { return this._transport; }
  // The bridge's pub/sub manager, built eagerly in start(). Exposed read-only so
  // observability (kernel_log.js) and /diag stop reaching through two private
  // fields and guessing which one is set — the guess was already wrong once.
  get axon()      { return this._axon ?? this._peer?._axonaManager ?? null; }

  /**
   * Bring the embedded peer up.  Synchronous-friendly: callers
   * await once and then can immediately use the public methods.
   */
  async start() {
    // I4: loadOrDeriveIdentity is async now (kernel deriveIdentity
    // uses Web Crypto Ed25519 keygen).
    this._identity = await loadOrDeriveIdentity();
    // axona/4 — adapter shaped like the kernel Identity that
    // buildAuthHello expects: { id: hex, pubkeyHex, sign(bytes) }.
    this._authIdentity = {
      id:        this._identity.idHex,
      pubkeyHex: this._identity.pubkeyHex,
      sign:      (bytes) => edSign(this._identity.privateKey, bytes),
    };
    this._log('identity-loaded', {
      nodeId: idToHex(this._identity.id),
      idHex:  this._identity.idHex,
      region: this._identity.region.label,
      createdAt: this._identity.createdAt,
    });

    this._engine = new BridgeEngine({ k: 20 });

    this._node = new NeuronNode({
      id:  this._identity.id,
      lat: this._identity.region.lat,
      lng: this._identity.region.lng,
    });
    this._node.temperature = this._engine.T_INIT;
    this._engine.setTheNode(this._node);

    // Inbound server transport (browsers → bridge). Kept as `this._transport`
    // for the bridge's feed methods (handleAxonaFrame/handleConnClosed) and the
    // inbound NH1 admission handshake.
    this._transport = new WebSocketTransport({
      localNodeId: this._identity.id,
      sendToConn:  this._sendToConn,
      isConnOpen:  this._isConnOpen,
      log: this._log,
      reportBound: this._arming.armed,   // bridge fill v0.8: the kernel sees socket peers only when it fills
    });

    // `node.transport` is a CompositeTransport so the kernel's pub/sub + routing
    // handlers fan across BOTH the inbound server WS and an OUTBOUND bootstrap
    // uplink (added later by startUplink). One peer, one connectome.
    this._composite = new CompositeTransport({ localNodeId: this._identity.id, log: this._log });
    this._composite.addSubtransport(this._transport);
    // Bridge fill v0.8, the DIRECTORY step on a bridge (directory_feed.js):
    // only when armed. The feed is a peer-less sub-transport whose
    // onPeerList the composite fans the kernel's handler onto; its request()
    // is installed on the composite as requestPeerIntroductions, which the
    // kernel's fill calls every T while below cap. The server hands in the
    // candidate source (setDirectorySource). Unarmed: nothing is added and
    // the composite has no requestPeerIntroductions, exactly as before.
    this._directoryFeed = null;
    if (this._arming.armed) {
      this._directoryFeed = new DirectoryFeed({ selfHex: this._identity.idHex, log: this._log });
      this._composite.addSubtransport(this._directoryFeed);
      this._composite.requestPeerIntroductions = () => this._directoryFeed.request();
    }
    this._node.transport = this._composite;
    await this._composite.start(this._identity.id);

    this._registerNH1Handlers();

    // v0.3: AxonaPeer takes the NODE/connection identity as `nodeIdentity`
    // (was `identity`); the publish key is no longer a peer-level field —
    // authorship is supplied per-publish via { signWith } (see bridge_directory).
    // Bridge fill v0.8: ONE CAP. When armed, the explicit BRIDGE_MESH_MAX_PEERS
    // is the fill's target here (node._maxSynaptome, read by the kernel's
    // _fillAvailability and _admitOrImprove) AND the uplink's meshDegree
    // retire threshold (startUplink passes the same number). When not armed
    // nothing is set and the kernel reads the engine's MAX_SYNAPTOME as it
    // always has.
    if (this._arming.armed) this._node._maxSynaptome = this._arming.cap;
    this._peer = new AxonaPeer({
      engine:       this._engine,
      node:         this._node,
      nodeIdentity: this._identity,
      // synaptomeMaintain was REVERTED to off on 2026-06-29 (2.49.0): maintenance
      // ALONE regressed Howard's suite. Bridge fill v0.8 arms it only as the
      // triad (maintain + guard + gate), the form the relays run; fill_arming.js
      // refuses any other combination at construction.
      ...this._arming.options,
    });
    await this._peer.start();
    if (this._arming.armedEnvs.length > 0) {
      // A version string is a claim; the peer's own state is the fact.
      const effective = assertArmedModules(this._peer, this._arming.armedEnvs);
      this._log('armed-modules', { envs: this._arming.armedEnvs, cap: this._arming.cap, effective });
    }

    // Register peer with engine so axonaManagerFor(node) resolves
    // when peer.pub / peer.sub call _requireAxonaManager.  The
    // BridgeEngine.axonaManagerFor alias (added in this commit)
    // delegates to axonFor.  No more mountAxonalPubsub wrapper —
    // bridge uses the kernel unified pub/sub directly.
    this._engine.setPeerForNode(this._node, this._peer);

    // Eagerly build the bridge's AxonaManager NOW, at startup.
    //
    // Regression fix (introduced in I4, commit 8a54a6e): before I4 the
    // bridge built its pub/sub engine eagerly via
    //   this._axon = this._engine.axonFor(this._node);
    // I4 dropped that line, relying on the kernel's lazy
    // _requireAxonaManager — which only fires on peer.sub / peer.pub.
    // The bridge never subscribes or publishes, so its AxonaManager was
    // never constructed, and the pubsub:subscribe-k / publish-k /
    // deliver direct-message handlers (registered in the AxonaManager
    // constructor) were never installed.  Every pub/sub frame addressed
    // to the bridge was silently dropped.
    //
    // Because the bridge is in every peer's synaptome (universal
    // connector) and, with a geo id, is XOR-close to its own region's
    // topics (a 0x89 prefix matches eagle topic IDs; under
    // BRIDGE_REGION=bridge the id byte is 0xFF and this closeness goes
    // away, 2.129.0), peers routinely picked the
    // bridge as a K-closest axon — and it black-holed those
    // subscriptions, so publishes routed by other peers reached some
    // subscribers and missed others (the cross-app delivery asymmetry).
    //
    // Building it here registers the handlers and makes the bridge a
    // real relay axon again.  arm refreshTick so its role children get
    // TTL-swept and its K-closest cache stays fresh.
    this._axon = this._engine.axonaManagerFor(this._node);
    this._axon?.start?.();
    // R4 (Routed-Walk-Terminals v0.6, kernel 4.110.0): the bridge's node can
    // SERVE when its AxonaManager is seated and not neverRoot — both production
    // bridges run BRIDGE_NEVER_ROOT=0 and hold roles. A kernel older than R4
    // never calls this; a kernel with R4 reads it to decide whether this node
    // may be a routing terminal or birth a root. Without it the kernel takes
    // its exception branch (treated capable, logged once), which is the same
    // answer for a seated bridge and the wrong one for a neverRoot bridge.
    this._composite.servingCapable = () => {
      const a = this._axon;
      if (!a || !this._node) return false;   // stopped: _node is nulled, _axon is not
      try { return !!(typeof a.seated === 'function' ? a.seated() : true) && !a._neverRoot; }
      catch { return false; }
    };

    this._registerRouteMsgHandler();

    return this;
  }

  /**
   * Bootstrap this bridge INTO the live mesh as a node: open an outbound uplink
   * to a known bridge (env ∪ persisted ∪ default seeds), integrate into the one
   * shared connectome — so the bridge's directory publish becomes visible
   * network-wide and clients on any bridge discover it. NON-FATAL: a failed or
   * absent uplink (e.g. the root bridge with nothing above it) leaves the bridge
   * running server-only. Returns the chosen upstream url, or null.
   *
   * @param {object} [o]
   * @param {object} [o.env]
   * @param {import('./bridge_book_store.js').BridgeBookStore|null} [o.book]
   * @param {string} [o.selfUrl]  this bridge's advertised url (excluded from seeds)
   */
  async startUplink({ env = process.env, book = null, selfUrl = null, noUpstream = false } = {}) {
    if (this._uplink) return this._uplink.upstream;          // idempotent
    let built = null;
    // 2.197.0 DOOR RESERVE (Connection-Headroom v0.6), default ON. It acts
    // only when every prerequisite holds; otherwise the reason is logged and
    // reported, and the bridge runs as before.
    try {
      const reserve = resolveDoorReserve(env);
      const arming = reserveArming({
        reserve,
        socketBootstrap: this._sb.on,
        meshSample: resolveMeshSample(env).on,
        pools: String(env.BRIDGE_MESH_POOLS ?? '').trim() !== '',
        ledgerEnforced: env.BRIDGE_LEDGER_ENFORCE === '1',
      });
      this._doorReserve = { ...reserve, ...arming };
      this._log(arming.active ? 'door-reserve-armed' : 'door-reserve-inactive', { fraction: reserve.fraction, source: reserve.source, why: arming.why });
    } catch (err) {
      this._log('door-reserve-refused', { err: err?.message });
      throw err;   // a malformed BRIDGE_DOOR_RESERVE is refused at start
    }
    try {
      const { buildUplink } = await import('./uplink.js');   // lazy: loads node-datachannel only now
      built = await buildUplink({
        identity: this._identity, env, book, selfUrl,
        meshCap: this._arming.meshCap,   // bridge fill v0.8: the one resolved cap (legacy when not armed)
        meshOnly: this._sb.on,           // socket-is-bootstrap v0.5: a seed bridge gets a mesh with no upstream
        noUpstream,                      // 2.187.0: mesh-only boot never plans an upstream (the planner's defaults are production)
        doorReserve: this._doorReserve?.active ? this._doorReserve.fraction : null,   // 2.197.0
        log: (event, ctx) => this._log(`uplink:${event}`, ctx),
      });
    } catch (err) {
      this._log('uplink-build-failed', { err: err?.message });
      return null;
    }
    if (!built) return null;
    // Socket-is-bootstrap v0.5: with the flag on, the kernel must carry the
    // surfaces the door relies on; a pin that lacks them is a REFUSAL here,
    // before any socket or mesh is started (fail closed, like the arming).
    if (this._sb.on) {
      try { assertKernelSurfaces({ meshTransport: built.transport, composite: this._composite, peer: this._peer }); }
      catch (err) { try { await built.transport.stop?.(); } catch { /* dying */ } this._log('socket-bootstrap-refused', { err: err?.message }); throw err; }
    }
    try {
      await built.transport.start();                         // upstream handshake (none when mesh-only)
      this._composite.addSubtransport(built.transport);      // fans existing handlers onto it
      this._uplink = built;
      // 2.205.0: the mesh asks the PEER which channels it may not retire. The
      // kernel installs that reader on node.transport, which here is the outer
      // composite; the mesh is this subtransport, so the bridge hands it over.
      this._obligedInstalled = installObligedPeers(built.transport, this._peer, this._log);
      if (this._sb.on) this._wireDoorMesh(built.transport);  // socket-is-bootstrap v0.5
      this._log('uplink-up', { upstream: built.upstream, meshOnly: built.meshOnly === true });
      return built.upstream;
    } catch (err) {
      this._log('uplink-start-failed', { upstream: built.upstream, err: err?.message });
      try { await built.transport.stop?.(); } catch { /* dying */ }
      return null;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Socket-is-bootstrap v0.5 (axona-docs 7a27d24)
  // ─────────────────────────────────────────────────────────────────

  /** The reserved connection id the door advertises for itself (null when off). */
  get reservedId() { return this._reservedId; }
  socketBootstrapOn() { return this._sb.on === true; }
  isReservedId(id) { return this._sb.on && id === this._reservedId; }

  /**
   * The reserved id a newcomer may be offered, or null: only with the flag
   * on, only to a client whose kernel carries the composite route rule and
   * the attempt id (§ Mixed versions; an older client would evict the bridge
   * on the 4200 close or run legacy signalling against the door).
   */
  reservedIdFor({ kernelVersion, peerVersion } = {}) {
    if (!this._sb.on || !this._uplink?.transport?.mesh) return null;
    const v = kernelVersion || peerVersion || '0.0.0';
    return sbGteVersion(v, this._sb.minKernel) ? this._reservedId : null;
  }

  /** The uplink/mesh transport (a webTransport composite), or null. */
  _meshTransport() { return this._uplink?.transport ?? null; }

  /**
   * Wire the three kernel surfaces this design turns on, on the mesh
   * transport: (1) ATTEMPT POLICY — a frame on a door key without an
   * attempt id is dropped; (2) DEGREE POLICY — a door channel whose
   * identity has not bound is PROVISIONAL (neither counted nor a candidate
   * in the degree pass; bounded by provisionalMax and bindDeadlineMs);
   * (3) the DOOR SIGNAL SINK — the mesh's answers and candidates for a door
   * key go to that one door socket with `from` = the reserved id. And on
   * the bridge's composite: (4) the BIND POLICY (eligibility → make room →
   * admit), consulted before any kernel handler.
   */
  _wireDoorMesh(t) {
    const epoch = this._doorEpoch;
    const mesh = t.mesh, webrtc = t.webrtc;
    mesh.setAttemptPolicy?.({ requireFor: (k) => isOwnDoorKey(k, epoch) });
    mesh.setDegreePolicy?.({
      isProvisional:  (k) => isOwnDoorKey(k, epoch) && webrtc.nodeIdFor?.(k) == null,
      maxProvisional: this._sb.provisionalMax,
      bindDeadlineMs: this._sb.bindDeadlineMs,
    });
    // 2.197.0 DOOR RESERVE: the kernel's offer policy decides `reserve:
    // 'door'` from the LOCAL key only (CH3-1), and the reject hint by reason.
    if (this._doorReserve?.active) {
      if (typeof mesh.setReservePolicy !== 'function') throw new Error('door reserve refused: the installed kernel lacks mesh.setReservePolicy (needs @axona/protocol ≥ 4.161.0); set BRIDGE_DOOR_RESERVE=0 or upgrade the pin');
      mesh.setReservePolicy({
        isDoorKey: (k) => isOwnDoorKey(k, epoch),
        retryAfterMs: (why, door) => doorRetryAfter(why, door),
        minPaths: 3,
        // Orion DRB-2 (v0.6: "the identity cooldown applies to the VICTIM"):
        // the kernel's one retirement step names who it retired. Hold that
        // identity, and its door connection if it had one, out of the door
        // for the cooldown, as the old make-room path did.
        onRetire: (key, nodeHex) => {
          if (typeof nodeHex === 'string' && nodeHex) this._sbRetired?.markIdentity(nodeHex);
          const vp = parseDoorKey(key);
          if (vp && vp.epoch === epoch) this._sbRetired?.markConn(vp.connId);
          this._sbStats.reserveRetireMarked = (this._sbStats.reserveRetireMarked ?? 0) + 1;
        },
      });
    }
    t.setDoorSignalSink?.((to, payload) => {
      const p = parseDoorKey(to);
      if (!p || p.epoch !== epoch) return false;              // not ours: fall through
      if (!this._isConnOpen(p.connId)) { this._sbStats.sinkDropsClosed++; this._log('door-signal-drop-closed', { connId: p.connId, kind: payload?.kind }); return true; }
      try {
        this._sendToConn(p.connId, { type: 'signal', from: this._reservedId, payload });
        this._sbStats.signalsOut++;
      } catch (err) { this._log('door-signal-send-failed', { connId: p.connId, err: err?.message }); }
      return true;
    });
    this._composite.setBindPolicy?.((nodeId, sub, token) => this._bindPolicy(nodeId, sub, token));
    // Rule 4 reads `_doorChannelBound`, and the bind policy marks it only on a
    // NEW-route admission (composite verdict (a)). A client that said hello
    // over the socket first and then bound its door channel is a SWITCH
    // (verdict (b)): no policy runs there, so before 2.175.0 nothing marked
    // it and the socket was never released — east read doorChannelsBound 0
    // against routes.switched 20, twelve standing clients holding both the
    // socket and the channel, sockets at the cap (2026-10-31). The composite
    // announces every route change with the new token; a token that is one
    // of OUR door keys means that door channel is now the identity's
    // admitted route, which is what "bound" means to rule 4.
    // THE SWITCH POLICY (Orion DRB-4, Aster 5ef7590c/046cef76). The bind policy
    // above is asked only for a NEW route. A socket-first identity's door
    // channel bind is a SWITCH, and the offer-time check in deliverDoorSignal
    // cannot see an identity whose hello is still being verified when the
    // offer arrives (server.js sends the peer-list before the hello). So the
    // authenticated identity is judged again HERE, before the composite
    // supersedes the socket.
    if (typeof this._composite.setSwitchPolicy === 'function') {
      this._composite.setSwitchPolicy((nodeId, sub, token) => this._switchPolicy(nodeId, sub, token));
    } else if (this._doorReserve?.active) {
      throw new Error('door reserve refused: the installed kernel lacks composite.setSwitchPolicy (needs @axona/protocol ≥ 4.162.0); set BRIDGE_DOOR_RESERVE=0 or upgrade the pin');
    }
    this._offRouteChanged?.();
    this._offRouteChanged = this._composite.onRouteChanged?.((nodeId, token) => this._onRouteToDoor(nodeId, token)) ?? null;
    this._log('socket-bootstrap-wired', { epoch, reservedId: this._reservedId, provisionalMax: this._sb.provisionalMax, bindDeadlineMs: this._sb.bindDeadlineMs, makeRoomPerMin: this._sb.makeRoomPerMin, minKernel: this._sb.minKernel });
  }

  /**
   * THE SWITCH POLICY (v0.6 item 4). Runs inside the composite when an
   * identity admitted on its door SOCKET binds on a door CHANNEL, before the
   * socket route is superseded. A retired identity inside its cooldown is
   * refused: the socket stays its route (rule 4 does not close it, because
   * the connection is never marked channel-bound), and only the refused
   * channel is closed, by state, as a refused bind's is. Every other bind
   * passes.
   */
  _switchPolicy(nodeId, sub, token) {
    const t = this._meshTransport();
    if (!t || sub !== t) return true;
    const p = parseDoorKey(token);
    if (!p || p.epoch !== this._doorEpoch) return true;
    const idHex = idToHex(nodeId);
    if (!this._sbRetired?.hasIdentity(idHex)) return true;
    this._sbStats.refused.cooldownSwitch = (this._sbStats.refused.cooldownSwitch ?? 0) + 1;
    this._log('door-switch-refused', { connId: p.connId, peer: idHex, why: 'cooldown', leftMs: this._sbRetired.identityLeftMs(idHex) });
    const incAtRefusal = t.mesh?.incFor?.(token) ?? null;
    setTimeout(() => {
      try {
        const incNow = t.mesh?.incFor?.(token) ?? null;
        if (incNow !== incAtRefusal) { this._log('door-switch-refused-close-skipped', { connId: p.connId, why: 'key-replaced', incAtRefusal, incNow }); return; }
        const cur = t.webrtc?.meshIdFor?.(nodeId) ?? null;
        if (cur === token) { const r = t.closeConnection(nodeId); r?.catch?.(() => {}); }
        else if (t.mesh?.hasPeer?.(token)) t.mesh.disconnect(token, 'switch-refused');
      } catch { /* dying */ }
    }, 0);
    return false;
  }

  /**
   * THE BIND POLICY (§ Make room, deferred to bind after eligibility; Aster
   * 156d2e1d 3). Runs inside the composite for a bind that would ADMIT a new
   * route, after step 0 and before any kernel handler. Only a door-channel
   * bind on the mesh transport is decided here; every other bind passes.
   *
   *   1. identity cooldown → refuse
   *   2. the kernel's pure gatePreflight → !admit → refuse
   *   3. at the mesh cap, counting the newcomer: budget spent → refuse;
   *      no eligible incumbent (dry run) → refuse; else retire ONE incumbent
   *   4. pass: the bind proceeds to the kernel's own admission (the commit
   *      the preflight predicted); the channel's bind deadline is cleared
   *      and the door learns the channel bound (rule 4 reads it).
   *
   * A SWITCH (socket hello first, door channel second) never reaches this
   * policy: `_onRouteToDoor` marks it from the composite's route-change
   * notice instead.
   *
   * A refusal closes the newcomer's own channel through the mesh transport
   * (unbind first, so no death is reported) and touches no incumbent.
   */
  _bindPolicy(nodeId, sub, token) {
    const t = this._meshTransport();
    if (!t || sub !== t) return true;
    const p = parseDoorKey(token);
    if (!p || p.epoch !== this._doorEpoch) return true;
    const idHex = idToHex(nodeId);
    const refuse = (why, extra = {}) => {
      this._sbStats.refused[why] = (this._sbStats.refused[why] ?? 0) + 1;
      this._log('door-bind-refused', { connId: p.connId, peer: idHex, why, ...extra });
      // Deferred a tick: this runs inside the mesh transport's bindPeer. The
      // close is BY STATE (Aster 8fb51cdb, Vega 580255ec): the refused
      // channel's incarnation is captured now, and the callback acts only if
      // the key STILL holds that incarnation — a same-key replacement that
      // took the key before the callback fires is left alone, whatever its
      // identity or state. Then by token (Vega ca661612): if the identity
      // still sits on the refused channel, close it through the transport
      // (unbind first, no death reported); if the identity moved to another
      // channel, retire the refused key alone.
      const incAtRefusal = t.mesh?.incFor?.(token) ?? null;
      setTimeout(() => {
        try {
          const incNow = t.mesh?.incFor?.(token) ?? null;
          if (incNow !== incAtRefusal) { this._log('door-bind-refused-close-skipped', { connId: p.connId, why: 'key-replaced', incAtRefusal, incNow }); return; }
          const cur = t.webrtc?.meshIdFor?.(nodeId) ?? null;
          if (cur === token) { const r = t.closeConnection(nodeId); r?.catch?.(() => {}); }
          else if (t.mesh?.hasPeer?.(token)) t.mesh.disconnect(token, 'bind-refused');
        } catch { /* dying */ }
      }, 0);
      return false;
    };
    if (this._sbRetired.hasIdentity(idHex)) return refuse('cooldown');
    let pre;
    try { pre = this._peer.gatePreflight(nodeId); } catch (err) { return refuse('gate', { err: err?.message }); }
    if (!pre.admit) return refuse('gate', { why: pre.why });
    const mesh = t.mesh;
    // 2.197.0: with the door reserve acting, a door bind makes no room
    // itself and spends no per-minute budget; it STARTS the kernel's one
    // restore pass, which retires at most one channel per 3 s through the
    // common step (v0.6 items 3, 3a, 4; Orion CH3-2).
    if (this._doorReserve?.active) {
      mesh.clearBindDeadline?.(token);
      this._doorChannelBound.add(p.connId);
      this._sbStats.doorBindsAdmit = (this._sbStats.doorBindsAdmit ?? 0) + 1;
      this._log('door-channel-bound', { connId: p.connId, peer: idHex, how: pre.how, reserve: true });
      try { mesh.kickRestore?.(); } catch { /* bookkeeping only */ }
      return true;
    }
    const cap = this._arming.meshCap ?? this._node?._maxSynaptome ?? 0;
    const openCounted = mesh.openNonProvisionalCount?.() ?? 0;   // the newcomer is bound now, so it counts
    if (cap > 0 && openCounted > cap) {
      if (!this._sbBudget.ok()) return refuse('budget', { open: openCounted, cap });
      const victim = mesh.retireForNewcomer(token, { dryRun: true });
      if (!victim) return refuse('noVictim', { open: openCounted, cap });
      const victimId = t.webrtc?.nodeIdFor?.(victim);
      mesh.retireForNewcomer(token);
      this._sbBudget.spend();
      if (typeof victimId === 'bigint') this._sbRetired.markIdentity(idToHex(victimId));
      const vp = parseDoorKey(victim);
      if (vp && vp.epoch === this._doorEpoch) this._sbRetired.markConn(vp.connId);
      this._sbStats.makeRoomRetires++;
      this._log('door-make-room', { connId: p.connId, newcomer: idHex, victimKey: victim, victim: typeof victimId === 'bigint' ? idToHex(victimId) : null, open: openCounted, cap });
    }
    mesh.clearBindDeadline?.(token);
    this._doorChannelBound.add(p.connId);
    this._log('door-channel-bound', { connId: p.connId, peer: idHex, how: pre.how });
    return true;
  }

  /**
   * The composite's admitted route for `nodeId` moved to `token`. When the
   * token is a door key of this epoch, that door channel is now the route:
   * mark the connection bound (rule 4 reads it) and clear the channel's bind
   * deadline, as the bind policy does for a channel-first admission. Any
   * other token is not ours. Idempotent: a channel the policy already marked
   * is left as it is.
   */
  _onRouteToDoor(nodeId, token) {
    const p = parseDoorKey(token);
    if (!p || p.epoch !== this._doorEpoch) return;
    if (this._doorChannelBound.has(p.connId)) return;
    try { this._meshTransport()?.mesh?.clearBindDeadline?.(token); } catch { /* no such key */ }
    this._doorChannelBound.add(p.connId);
    this._sbStats.doorBoundOnSwitch++;
    // 2.197.0: a switch bind starts the restore pass too (DH-1 as v0.6 item 4).
    if (this._doorReserve?.active) { try { this._meshTransport()?.mesh?.kickRestore?.(); } catch { /* bookkeeping only */ } }
    this._log('door-channel-bound', { connId: p.connId, peer: idToHex(nodeId), how: 'route-switch' });
  }

  /**
   * server.js: a `signal` frame addressed to the reserved id. Delivered into
   * the mesh under the door key; the sender is known only by its connection
   * id, which is all the key carries. A new offer from a connection in the
   * retire cooldown is refused (per-connection scope). Returns true when the
   * frame was consumed here (never relayed).
   */
  deliverDoorSignal(connId, payload) {
    const t = this._meshTransport();
    if (!this._sb.on || !t?.mesh) return false;
    if (payload?.kind === 'sdp-offer' && this._sbRetired.hasConn(connId)) {
      this._sbStats.offersRefusedCooldown++;
      this._log('door-offer-refused-cooldown', { connId });
      return true;
    }
    // THE SWITCH PATH (v0.6 item 4; Aster 5ef7590c). A socket-first client's
    // identity is already bound to this connection, and its door channel's
    // bind is a route SWITCH: the composite replaces the socket route before
    // any observer here runs, so the bind policy's identity cooldown is never
    // asked. Ask it HERE, before a channel exists: a retired identity's offer
    // to the reserved id is refused with the time left, its socket route is
    // untouched, and the offer it sends after the cooldown is taken as usual.
    if (payload?.kind === 'sdp-offer') {
      const sockId = this._transport?.nodeIdFor?.(connId) ?? null;
      const idHex = typeof sockId === 'bigint' ? idToHex(sockId) : null;
      if (idHex && this._sbRetired.hasIdentity(idHex)) {
        const left = Math.min(30_000, Math.max(1000, this._sbRetired.identityLeftMs(idHex)));
        this._sbStats.offersRefusedIdentityCooldown = (this._sbStats.offersRefusedIdentityCooldown ?? 0) + 1;
        this._log('door-offer-refused-cooldown', { connId, peer: idHex, scope: 'identity', retryAfterMs: left });
        if (payload.attempt != null) {
          try { this._sendToConn(connId, { type: 'signal', from: this._reservedId, payload: { kind: 'sdp-reject', v: 1, attempt: payload.attempt, reason: 'cooldown', retryAfterMs: left } }); }
          catch (err) { this._log('door-reject-send-failed', { connId, err: err?.message }); }
        }
        return true;
      }
    }
    this._sbStats.signalsIn++;
    try { const r = t.mesh.onSignal(doorKey(this._doorEpoch, connId), payload); r?.catch?.((err) => this._log('door-signal-threw', { connId, err: err?.message })); }
    catch (err) { this._log('door-signal-threw', { connId, err: err?.message }); }
    return true;
  }

  /** Has this connection's channel to the bridge bound? (rule 4) */
  doorChannelBound(connId) { return this._doorChannelBound.has(connId); }
  /** Close a Retired Socket (2.189.0): the door socket's route for its identity is superseded. */
  socketRetired(connId) { return this._transport?.isRetired?.(connId) === true; }

  /** server.js: the socket closed with 4200 because the channel bound. */
  noteBootstrapSocketClosed(connId) { this._sbStats.socketsClosedBootstrap++; this._log('door-socket-released', { connId }); }

  /**
   * Mesh sample (2.196.0): the hex node ids of every peer this bridge holds
   * an OPEN, BOUND channel to on its mesh transport (the uplink), as
   * lowercase 66-hex. Empty when there is no mesh. The caller filters and
   * samples (mesh_sample.js); nothing here decides who is offered.
   * @returns {string[]}
   */
  meshPeerIds() {
    const t = this._meshTransport();
    if (typeof t?.boundPeers !== 'function') return [];
    const out = [];
    try { for (const p of t.boundPeers()) if (typeof p === 'bigint') out.push(idToHex(p)); }
    catch { return []; }
    return out;
  }

  /** 2.197.0: door-reserve report for /healthz (operator-gated by the caller). */
  doorReserveStatus() {
    const d = this._doorReserve;
    if (!d) {
      // No mesh was started (no uplink): report the setting and say so.
      let r = null; try { r = resolveDoorReserve(process.env); } catch { r = null; }
      return { on: !!r?.on, active: false, why: 'no-mesh', fraction: r?.fraction ?? null, source: r?.source ?? null };
    }
    const out = { on: d.on, active: d.active, why: d.why, fraction: d.fraction, source: d.source, protectionReader: this._obligedInstalled === true };
    if (!d.active) return out;
    const mesh = this._meshTransport()?.mesh;
    let rs = null, ls = null;
    try { rs = mesh?.reserveStats?.() ?? null; } catch { rs = null; }
    try { ls = mesh?.ledgerStats?.() ?? null; } catch { ls = null; }
    return {
      ...out, ...(rs ?? {}),
      refused: ls ? { targetI: ls.refusedTargetI ?? 0, poolI: ls.refusedI ?? 0, inbound: ls.refusedInbound ?? 0, phys: ls.refusedPhys ?? 0 } : null,
      doorBinds: { admit: this._sbStats.doorBindsAdmit ?? 0, switch: this._sbStats.doorBoundOnSwitch ?? 0 },
    };
  }

  /** Socket-bootstrap report for /healthz and /diag (null when off). */
  socketBootstrapStatus() {
    if (!this._sb.on) return null;
    const t = this._meshTransport();
    const ds = (() => { try { return t?.mesh?.degreeStats?.() ?? null; } catch { return null; } })();
    return {
      on: true,
      epoch: this._doorEpoch,
      reservedId: this._reservedId,
      meshOnly: this._uplink?.meshOnly === true,
      minKernel: this._sb.minKernel,
      provisionalMax: this._sb.provisionalMax,
      bindDeadlineMs: this._sb.bindDeadlineMs,
      makeRoomPerMin: this._sb.makeRoomPerMin,
      provisional: ds?.provisional ?? null,
      provisionalRefused: ds?.provisionalRefused ?? null,
      bindTimeouts: ds?.bindTimeouts ?? null,
      attempts: ds?.attempts ?? null,
      doorChannelsBound: this._doorChannelBound.size,
      budgetInWindow: this._sbBudget.inWindow(),
      cooldown: this._sbRetired.stats(),
      routes: this._composite?.routeStats ?? null,
      ...this._sbStats,
    };
  }

  /**
   * Bridge fill v0.8: the fill report for /healthz and /diag, operator-gated
   * by the caller. `armed`, the cap and the envs; the kernel's last tick
   * report and its running counters as the relay logs them; and the FOUR
   * counters the design asks to read separately, because they are four
   * populations and not one: identities admitted (the synaptome), sockets
   * bound at the door, open mesh channels on the uplink, allocations pending
   * on the uplink's ledger. Null fields mean "not available here", never zero.
   */
  fillStatus() {
    const peer = this._peer; const node = this._node;
    const last = peer?._fillLast ?? null;
    const ledger = (() => { try { return this._uplink?.transport?.channelLedgerStats?.() ?? null; } catch { return null; } })();
    const mesh = this.meshDegree();
    let boundSockets = null;
    try {
      if (typeof this._transport?.boundPeers === 'function') boundSockets = this._transport.boundPeers().length;
      else if (this._transport?._connIdByNodeId) { let n = 0; for (const [, c] of this._transport._connIdByNodeId) if (this._isConnOpen(c)) n++; boundSockets = n; }
    } catch { boundSockets = null; }
    return {
      armed:   this._arming.armed,
      envs:    this._arming.armedEnvs,
      cap:     this._arming.cap,
      meshCap: this._arming.meshCap,
      state:   peer?._fillState ?? null,
      last:    last ? { state: last.state, cap: last.cap, admitted: last.admitted, deficit: last.deficit, inflight: last.inflight, budget: last.budget, cache: last.cache, dialed: last.dialed, cancelled: last.cancelled, near: last.near, directory: last.directory, availStop: last.availStop } : null,
      stats:   peer?._fillStats ? { ...peer._fillStats } : null,
      directory: this._directoryFeed ? { ...this._directoryFeed.stats } : null,
      counters: {
        admitted:           node?.synaptome?.size ?? null,
        boundSockets,
        meshOpen:           mesh?.open ?? null,
        pendingAllocations: ledger?.outboundPending ?? null,
      },
      socketBootstrap: this.socketBootstrapStatus(),
      // 2.184.0: the No-Channel Sweep (kernel 4.132.0). `ticks` is what the
      // environment asked for (0 = OFF), `effective` what landed on the peer
      // (null on a kernel that has no such option), `last` the latest tick's
      // counts, `swept` the lifetime total. Null means "not available here".
      noChannel: {
        ticks:     this._arming.noChannelTicks ?? 0,
        effective: peer?._maintainCfg?.noChannelTicks ?? null,
        last:      peer?._noChannelLast ? { ...peer._noChannelLast } : null,
        swept:     peer?._noChannelSwept ?? null,
      },
    };
  }

  /**
   * Bridge fill v0.8: the directory feed's candidate source — a function
   * returning hex nodeIds this bridge knows of (the server supplies admitted
   * bound sockets plus recently graduated peers). No-op when not armed.
   */
  setDirectorySource(fn) { this._directoryFeed?.setSource(fn); }

  /** Uplink status for /healthz. */
  uplinkStatus() {
    return { upstream: this._uplink?.upstream ?? null, connected: !!this._uplink };
  }

  /**
   * The uplink mesh's bounded-degree accounting, or null when there is no
   * uplink or no cap (4.96.0 / bridge 2.139.0).
   *
   * WHY IT IS HERE: BRIDGE_MAX_PEERS is visible on /healthz and /diag, and the
   * WebRTC cap that is supposed to mirror it was visible nowhere. On
   * 2026-09-24 that turned a simple question — is the mesh cap firing — into a
   * source reading, while the bridge sat at 40 open channels against a trigger
   * of 18. `open` is the number the cap acts on; `retired` and `refused` are
   * monotonic since process start, so read them as rates.
   */
  meshDegree() {
    try { return this._uplink?.transport?.meshDegreeStats?.() ?? null; }
    catch { return null; }
  }

  async stop() {
    this._offRouteChanged?.(); this._offRouteChanged = null;
    if (this._uplink)    { try { await this._uplink.transport.stop(); } catch { /* dying */ } }
    if (this._peer)      await this._peer.stop();
    if (this._transport) await this._transport.stop();
    this._peer = this._transport = this._composite = this._uplink = this._engine = this._node = null;
  }

  // ── Public API: feed bridge events into the transport ─────────────

  /**
   * Called by server.js when an `{type:'axona', payload:...}` frame
   * arrives on a browser's WebSocket.
   */
  handleAxonaFrame(connId, payload) {
    this._transport.handleIncoming(connId, payload);
  }

  /**
   * Called by server.js when a browser's WebSocket closes.
   */
  handleConnClosed(connId) {
    this._helloByConnId.delete(connId);
    this._serverNonceByConn.delete(connId);
    this._transport.handleConnClosed(connId);
    // Socket-is-bootstrap v0.5: the door socket's close cancels an UNBOUND
    // negotiation under its door key and leaves an OPEN channel alone
    // (mesh.onPeerLeft keeps state 'open'); the identity's route record in
    // the composite is settled by the route rule (a superseded socket's
    // death is swallowed there).
    if (this._sb.on) {
      this._doorChannelBound.delete(connId);
      const t = this._meshTransport();
      try { t?.mesh?.onPeerLeft?.(doorKey(this._doorEpoch, connId)); } catch { /* no such key */ }
    }
  }

  /**
   * Called by server.js on welcome — kicks off the hello handshake
   * by sending our 'hello' notification down the browser's WS.
   * Browser replies with 'hello-ack' which our transport receives
   * via handleAxonaFrame; we then bindPeer + admit as Synapse.
   */
  sendHello(connId, serverNonce) {
    if (this._helloByConnId.has(connId)) return;
    this._helloByConnId.set(connId, 'pending');
    if (serverNonce) this._serverNonceByConn.set(connId, serverNonce);
    const cbv = this._bridgeCbv(connId);
    if (!cbv) { this._log('hello-no-cbv', { connId }); return; }
    // Build our AUTHENTICATED hello, signed over the per-connection CBV.
    buildAuthHello({ identity: this._authIdentity, cbv })
      .then((hello) => {
        try {
          this._sendToConn(connId, { type: 'axona', payload: { k: 'ntf', type: 'hello', body: hello } });
        } catch (err) {
          this._log('hello-send-failed', { connId, err: err.message });
        }
      })
      .catch((err) => this._log('hello-build-failed', { connId, err: err.message }));
  }

  // ── Observability for server.js / healthz ─────────────────────────
  getSynaptome() { return this._peer?.getSynaptome() ?? []; }
  getMetrics()   { return this._peer?.getMetrics()   ?? null; }

  /**
   * Axonic admission + capacity, straight from the kernel (B2, 2026-07-28).
   *
   * WHY THIS EXISTS. /healthz returned {status,version,kernelVersion} and
   * nothing else, so a bridge could be permanently `saturated` — refusing every
   * HANDOFF, its event loop missing hello deadlines — while reporting `ok`
   * forever. Two of the severest findings in the 4.48.0 review (F1 tick-death,
   * F6/N1 the helloPressure latch) were, on our own production infrastructure,
   * completely unobservable from outside. A health surface that cannot report
   * ill health is not a health surface.
   *
   * Reads inspectAdmission() off the manager rather than peer.health(): health()
   * additionally builds the full role list, hosting snapshot and transport
   * introspection, which is wasted work on a polling endpoint.
   *
   * Returns null when the manager isn't up yet (pre-start, or a build that
   * predates the kernel's admission surface) — callers must treat null as
   * "unknown", never as "healthy".
   */
  getAdmission() {
    try { return this._engine?.axonFor?.(this._node)?.inspectAdmission?.() ?? null; }
    catch { return null; }
  }

  // ─────────────────────────────────────────────────────────────────
  // Internal: NH-1 transport handlers + handshake completion
  // ─────────────────────────────────────────────────────────────────

  _registerNH1Handlers() {
    const t = this._transport;
    const node = this._node;
    const engine = this._engine;
    const peer = () => this._peer;

    // Hello / hello-ack ────────────────────────────────────────────
    //
    // Pre-bind notifications arrive with fromMeshIdOrNodeId being a
    // STRING (the connId).  Post-bind they arrive as BigInt (the
    // peer's nodeId).  The orchestrator uses the type to decide.

    // axona/4 — verify the peer's authenticated hello/hello-ack before
    // admitting it.  The peer must prove the nodeId it claims (pubkey
    // hashes to the nodeId suffix + Ed25519 signature over this link's
    // CBV).  A peer that can't — notably one still speaking the legacy
    // axona/3 hello — is closed with 4426 so its kernel prints the
    // upgrade-required console message.
    const verifyPeerHello = async (connId, body, label) => {
      if (typeof connId !== 'string') return;
      const cbv = this._bridgeCbv(connId);
      if (!cbv) { this._log('auth-no-cbv', { connId, label }); return; }
      const res = await verifyAuthHello(body, { cbv });
      if (!res.ok) {
        this._log('auth-peer-rejected', { connId, label, reason: res.reason });
        // Legacy / unauthenticatable peer → tell it to upgrade.
        this._closeConn(connId, `upgrade required: this network speaks axona/4 (${res.reason})`);
        return;
      }
      // CLOSED-FLEET ALLOWLIST (Part A, level-isolation spec v2; David-approved testnet
      // build). Admit at the bridge ingress only a cryptographically-proven identity on
      // the run's allowlist — Aster's "enforced at every ingress" rule. Absent
      // FLEET_ALLOWLIST = dormant (allow-all) → the prod bridge is byte-identical.
      try {
        const _al = process.env && process.env.FLEET_ALLOWLIST;
        if (_al) {
          const _set = new Set(_al.split(',').map((s) => s.trim()).filter(Boolean));
          if (_set.size && !_set.has(res.nodeId)) {
            this._log('auth-peer-not-allowlisted', { connId, label, peer: res.nodeId });
            this._closeConn(connId, 'not on the closed-fleet allowlist');
            return;
          }
        }
      } catch { /* no process.env */ }
      const peerNodeId = BigInt('0x' + res.nodeId);
      this._completeHandshake(connId, peerNodeId);
      // On an inbound hello, reply with our own authenticated hello-ack.
      if (label === 'hello') {
        try {
          const ack = await buildAuthHello({ identity: this._authIdentity, cbv });
          this._sendToConn(connId, { type: 'axona', payload: { k: 'ntf', type: 'hello-ack', body: ack } });
        } catch (err) {
          this._log('hello-ack-failed', { err: err.message });
        }
      }
    };

    t.onNotification('hello',     (connId, body) => { verifyPeerHello(connId, body, 'hello'); });
    t.onNotification('hello-ack', (connId, body) => { verifyPeerHello(connId, body, 'hello-ack'); });

    // NH-1 routing handlers ────────────────────────────────────────

    t.onRequest('ping', async () => 'pong');

    t.onRequest('lookahead_probe', async (_fromId, payload) => {
      const target   = payload.target;
      const fromDist = payload.fromDist;
      const fwd = [];
      for (const syn of node.synaptome.values()) {
        if ((syn.peerId ^ target) < fromDist) fwd.push(syn);
      }
      if (fwd.length === 0) {
        return { peerId: node.id, latency: 0, terminal: true };
      }
      const best = node.bestByAP(fwd, target, 0);
      return { peerId: best.peerId, latency: best.latency, terminal: false };
    });

    t.onRequest('local_probe', async (fromId, _payload) => {
      const peerIds = [];
      for (const syn of node.synaptome.values()) {
        if (syn.peerId !== fromId) peerIds.push(syn.peerId);
      }
      return peerIds;
    });

    t.onRequest('find_closest_set', async (_fromId, payload) => {
      const targetBig = payload.target;
      const K = payload.K ?? 20;
      const top = [];
      for (const syn of node.synaptome.values()) {
        const d = syn.peerId ^ targetBig;
        if (top.length < K) {
          let i = 0;
          while (i < top.length && top[i].d < d) i++;
          top.splice(i, 0, { peerId: syn.peerId, d });
        } else if (d < top[K - 1].d) {
          let i = 0;
          while (i < top.length && top[i].d < d) i++;
          top.splice(i, 0, { peerId: syn.peerId, d });
          top.pop();
        }
      }
      return top.map(t => t.peerId);
    });

    t.onRequest('lookup_step', async (_fromId, payload) => {
      return await peer()._lookupStep({
        sourceId:    payload.sourceId,
        targetKey:   payload.targetKey,
        hops:        payload.hops,
        path:        payload.path,
        trace:       payload.trace,
        queried:     payload.queried instanceof Set
                       ? payload.queried
                       : Array.isArray(payload.queried)
                           ? new Set(payload.queried)
                           : new Set(),
        totalTimeMs: payload.totalTimeMs,
      });
    });

    t.onNotification('reinforce', (_fromId, payload) => {
      const syn = node.synaptome.get(payload.synapsePeerId);
      if (!syn) return;
      syn.reinforce(engine.simEpoch, engine.INERTIA_DURATION);
      syn.useCount = (syn.useCount ?? 0) + 1;
    });

    t.onNotification('triadic_introduce', async (_fromId, payload) => {
      if (!payload?.peerId) return;
      if (node.synaptome.has(payload.peerId)) return;
      const stratum = clz64(node.id ^ payload.peerId);
      const syn = new Synapse({ peerId: payload.peerId, latencyMs: 0, stratum });
      syn.weight   = 0.5;
      syn.inertia  = engine.simEpoch;
      syn._addedBy = 'triadic';
      try { await peer()._addByVitality(syn); } catch {}
    });

    t.onNotification('hop_cache', async (_fromId, payload) => {
      if (!payload?.target) return;
      if (node.synaptome.has(payload.target)) return;
      const stratum = clz64(node.id ^ payload.target);
      const syn = new Synapse({ peerId: payload.target, latencyMs: 0, stratum });
      syn.weight   = 0.5;
      syn.inertia  = engine.simEpoch;
      syn._addedBy = 'hopCache';
      try { await peer()._addByVitality(syn); } catch {}
    });
    t.onNotification('lateral_spread', async () => { /* no-op */ });

    if (!node._deadPeers) node._deadPeers = new Set();
    t.onPeerDied((deadId) => {
      if (typeof deadId !== 'bigint') return;
      // Socket-is-bootstrap v0.5: a socket's close is not the identity's
      // death when the identity is admitted on a mesh route (the composite
      // swallows that death; its record still names the surviving route).
      if (this._sb.on && this._composite?.routeOf?.(deadId)) return;
      node._deadPeers.add(deadId);
    });
  }

  /** Multi-hop routed dispatch (mirrors axona-peer/axona_node.js). */
  _registerRouteMsgHandler() {
    // Bind on the composite so routed messages arriving on EITHER the inbound
    // server WS or the outbound uplink reach the router.
    const t = this._node.transport;
    const peer = () => this._peer;
    // REF-1.1 E3 (kernel 4.63+): the composite's public onRequest is sealed.
    // Install through its deposited capability — the same channel the
    // kernel's registerFrame uses — which records the handler and fans it
    // onto every current AND later sub-transport (the uplink added after
    // startup inherits it, same as the sealed fan-out always did).
    readDispatchCapability(t).request('route_msg', async (_fromId, body) => {
      const { type, payload, targetId, originId } = body ?? {};
      if (!peer()) return { consumed: false, atNode: null, hops: 0, exhausted: true };
      // Wire targetId is hex (v1.5 contract); peer.routeMessage requires a BIGINT. The
      // kernel's own route_msg handler converts via asId — this bridge forwarder omitted it,
      // so EVERY routed message the bridge tried to forward threw "targetId must be bigint"
      // and was dropped. In a small fleet the bridge carries a real share of routed hops, so
      // this was a systematic loss (David 2026-09-02). Convert exactly as bridge_engine does.
      const targetBig = typeof targetId === 'bigint'
        ? targetId
        : (typeof targetId === 'string' ? BigInt('0x' + targetId.replace(/^0x/, '')) : targetId);
      return peer().routeMessage(targetBig, type, payload, { fromId: originId });
    });
  }

  async _completeHandshake(connId, peerNodeId) {
    if (this._helloByConnId.get(connId) === 'complete') return;
    this._helloByConnId.set(connId, 'complete');
    this._transport.bindPeer(peerNodeId, connId);

    // Socket-is-bootstrap v0.5, rule (b) reverse: the socket hello landed
    // AFTER this identity bound on a mesh channel. The composite's route rule
    // marked the socket route born superseded on bindPeer above; the bridge
    // admits nothing for it (the identity is admitted on the channel), and
    // the socket stays open for signalling and the peer-list until rule 4.
    if (this._sb.on) {
      const route = this._composite?.routeOf?.(peerNodeId) ?? null;
      if (route && route.sub !== this._transport) {
        // 2.190.0 (Orion acbffcc6 point 3): with the fill armed the composite
        // saw the bind above and retired this connection itself. Without the
        // fill it saw nothing (reportBound is the fill's), and a reconnect's
        // socket was never marked retired, so the switch depended on a second
        // flag. Mark it here; the mark is idempotent.
        if (!this._transport.isRetired(connId)) this._transport.supersedePeer(peerNodeId);
        this._sbStats.bornSuperseded++;
        this._log('handshake-born-superseded', { connId, peerNodeId: idToHex(peerNodeId) });
        return;
      }
    }

    // Admit the browser as a Synapse.  Latency stub: getLatency on
    // ws_transport returns 50ms for now.
    if (!this._node.synaptome.has(peerNodeId)) {
      const stratum = clz64(this._node.id ^ peerNodeId);
      const syn = new Synapse({ peerId: peerNodeId, latencyMs: 50, stratum });
      syn.weight   = 0.5;
      syn.inertia  = 0;
      syn._addedBy = 'handshake';
      try { await this._peer._addByVitality(syn); }
      catch (err) {
        this._log('admit-failed', { peerNodeId: idToHex(peerNodeId), err: err.message });
      }
    }

    this._log('handshake-complete', {
      connId,
      peerNodeId: idToHex(peerNodeId),
      synaptomeSize: this._node.synaptome.size,
    });
  }
}
