/**
 * Browser WebRTC for the SDK under Node, from `@roamhq/wrtc`. Adapted from
 * ad4m `tests/js/helpers/sfu/e2e/webrtc.ts`, trimmed to what a call needs:
 * `setLocalDescription()` with no argument, rollback of a local offer when a
 * remote offer arrives, operations serialised on one chain, and no crash on
 * a closed connection. Host candidates only (no STUN in this spike).
 */

import { createRequire } from "node:module";

export const wrtc: any = createRequire(import.meta.url)("@roamhq/wrtc");
const open = new Set<RTCPeerConnection>();

/** The connections this process holds, for stats and sender parameters. */
export const peerConnections = (): RTCPeerConnection[] => [...open];

function specPeerConnection(configuration: RTCConfiguration = {}): RTCPeerConnection {
  const pc = new wrtc.RTCPeerConnection({ ...configuration, iceServers: [] });
  open.add(pc);
  const setLocal = pc.setLocalDescription.bind(pc);
  const setRemote = pc.setRemoteDescription.bind(pc);
  const addCandidate = pc.addIceCandidate.bind(pc);
  const closeNative = pc.close.bind(pc);
  const restartIce = pc.restartIce.bind(pc);
  let chainTail: Promise<unknown> = Promise.resolve();
  const chain = <T>(op: () => Promise<T>): Promise<T> => {
    const result = chainTail.then(op);
    chainTail = result.catch(() => {});
    return result;
  };
  let closed = false;
  const guarded = <A extends unknown[], T>(op: (...args: A) => Promise<T>) => (...args: A): Promise<T> =>
    closed ? Promise.reject(new Error("InvalidStateError: the connection is closed")) : op(...args);

  pc.setLocalDescription = guarded((description?: RTCSessionDescriptionInit) =>
    chain(async () => {
      if (description?.sdp) return setLocal(description);
      const type = description?.type ?? (pc.signalingState === "have-remote-offer" ? "answer" : "offer");
      if (type === "rollback") return setLocal({ type: "rollback" });
      return setLocal(type === "offer" ? await pc.createOffer() : await pc.createAnswer());
    }));
  pc.setRemoteDescription = guarded((description: RTCSessionDescriptionInit) =>
    chain(async () => {
      if (description.type === "offer" && pc.signalingState === "have-local-offer") await setLocal({ type: "rollback" });
      return setRemote(description);
    }));
  pc.addIceCandidate = guarded((candidate: RTCIceCandidateInit) => chain(() => addCandidate(candidate)));
  pc.restartIce = () => { if (!closed) restartIce(); };
  pc.close = () => {
    if (closed) return;
    closed = true;
    open.delete(pc);
    void chainTail.then(closeNative);
  };
  return pc as RTCPeerConnection;
}

/** Give this process the WebRTC globals the SDK expects of a browser, and an `online` event target. */
export function installWebRtc(): void {
  const g = globalThis as any;
  g.RTCPeerConnection = function RTCPeerConnection(configuration?: RTCConfiguration) { return specPeerConnection(configuration); };
  g.RTCSessionDescription = wrtc.RTCSessionDescription;
  g.RTCIceCandidate = wrtc.RTCIceCandidate;
  g.MediaStream = wrtc.MediaStream;
  g.MediaStreamTrack = wrtc.MediaStreamTrack;
  if (typeof g.addEventListener !== "function") {
    const target = new EventTarget();
    Object.assign(g, { addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) });
  }
}
