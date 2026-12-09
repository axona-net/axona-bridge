// obliged_peers.js — hand the mesh the kernel's "who do I owe something to" reader.
//
// THE DEFECT THIS CLOSES (found 2026-12-09 on testnet B2, kernel 4.170.0):
// the kernel's AxonaPeer installs that reader at start() on `node.transport`,
// through `transport.setObligedPeers(fn)`. On a bridge `node.transport` is the
// bridge's own CompositeTransport, which has no such method; the method lives on
// the uplink's webTransport, a SUBTRANSPORT added later by startUplink(). So the
// reader was never installed, and the mesh's protection resolver, which fails
// closed, reported EVERY bound channel as protected. No channel could be retired
// for capacity: after a full roll every relay stood in the incoming pool, the door
// reserve's restore pass found no candidate, and newcomers were refused pool-I
// until the bridge restarted.
//
// The reader is the peer's protectedPeers() (near, band, service, duty and
// promotion-pending), read live on each pass. A throw is "cannot say" (null),
// which the resolver keeps reading as protected.

/**
 * @param {{setObligedPeers?: Function}|null} meshTransport  the uplink's webTransport
 * @param {{protectedPeers?: Function}|null} peer            the bridge's AxonaPeer
 * @param {(event: string, data?: object) => void} [log]
 * @returns {boolean} true when the reader is installed
 */
export function installObligedPeers(meshTransport, peer, log = () => {}) {
  if (!meshTransport || typeof meshTransport.setObligedPeers !== 'function') {
    log('obliged-peers-missing', { why: 'transport-has-no-hook' });
    return false;
  }
  if (!peer || typeof peer.protectedPeers !== 'function') {
    log('obliged-peers-missing', { why: 'peer-has-no-reader' });
    return false;
  }
  meshTransport.setObligedPeers(() => {
    try { return peer.protectedPeers(); } catch { return null; }
  });
  log('obliged-peers-installed', {});
  return true;
}
