/**
 * Browser WebRTC for the SDK under Node, from `@roamhq/wrtc`. Adapted from
 * ad4m `tests/js/helpers/sfu/e2e/webrtc.ts`, trimmed to what a call needs:
 * `setLocalDescription()` with no argument, rollback of a local offer when a
 * remote offer arrives, operations serialised on one chain, and no crash on
 * a closed connection. The SDK's ICE servers are used, so a peer behind NAT
 * or a TURN relay can reach this process's public address.
 */

import { createRequire } from 'node:module'

export const wrtc: any = createRequire(import.meta.url)('@roamhq/wrtc')
const open = new Set<RTCPeerConnection>()

/** The connections this process holds, for stats and sender parameters. */
export const peerConnections = (): RTCPeerConnection[] => [...open]

/** ICE trace of every connection: SDK-requested ice servers, state changes, local candidates, with wall-clock ms. */
export const iceTrace: string[] = []
let connectionCount = 0

function specPeerConnection(configuration: RTCConfiguration = {}): RTCPeerConnection {
  const pc = new wrtc.RTCPeerConnection(configuration)
  open.add(pc)
  const tag = `pc${++connectionCount}`
  const trace = (what: string) => {
    iceTrace.push(`${Date.now()} ${tag} ${what}`)
    if (process.env.CP_ICE_TRACE === 'live') console.error(`[ice] ${tag} ${what}`)
  }
  trace(
    `created, SDK iceServers=${JSON.stringify((configuration.iceServers ?? []).map((s) => ({ urls: s.urls, credential: s.credential ? '<set>' : undefined })))} policy=${configuration.iceTransportPolicy ?? 'all'}`
  )
  if (process.env.CP_ICE_TRACE) {
    pc.addEventListener('iceconnectionstatechange', () => trace(`iceConnectionState=${pc.iceConnectionState}`))
    pc.addEventListener('connectionstatechange', () => trace(`connectionState=${pc.connectionState}`))
    pc.addEventListener('icegatheringstatechange', () => trace(`iceGatheringState=${pc.iceGatheringState}`))
    pc.addEventListener('icecandidateerror', (e: any) =>
      trace(`icecandidateerror ${e.errorCode} ${e.url ?? ''} ${e.errorText ?? ''}`)
    )
    pc.addEventListener('icecandidate', (e: any) => {
      if (e.candidate) trace(`local candidate ${e.candidate.candidate}`)
    })
  }
  const setLocal = pc.setLocalDescription.bind(pc)
  const setRemote = pc.setRemoteDescription.bind(pc)
  const addCandidate = pc.addIceCandidate.bind(pc)
  const closeNative = pc.close.bind(pc)
  const restartIce = pc.restartIce.bind(pc)
  let chainTail: Promise<unknown> = Promise.resolve()
  const chain = <T>(op: () => Promise<T>): Promise<T> => {
    const result = chainTail.then(op)
    chainTail = result.catch(() => {})
    return result
  }
  let closed = false
  const guarded =
    <A extends unknown[], T>(op: (...args: A) => Promise<T>) =>
    (...args: A): Promise<T> =>
      closed ? Promise.reject(new Error('InvalidStateError: the connection is closed')) : op(...args)

  pc.setLocalDescription = guarded((description?: RTCSessionDescriptionInit) =>
    chain(async () => {
      if (description?.sdp) return setLocal(description)
      const type = description?.type ?? (pc.signalingState === 'have-remote-offer' ? 'answer' : 'offer')
      if (type === 'rollback') return setLocal({ type: 'rollback' })
      return setLocal(type === 'offer' ? await pc.createOffer() : await pc.createAnswer())
    })
  )
  pc.setRemoteDescription = guarded((description: RTCSessionDescriptionInit) =>
    chain(async () => {
      if (description.type === 'offer' && pc.signalingState === 'have-local-offer') await setLocal({ type: 'rollback' })
      return setRemote(description)
    })
  )
  pc.addIceCandidate = guarded((candidate: RTCIceCandidateInit) => {
    trace(`remote candidate ${candidate?.candidate ?? '(end)'}`)
    return chain(() => addCandidate(candidate))
  })
  pc.restartIce = () => {
    if (!closed) restartIce()
  }
  pc.close = () => {
    if (closed) return
    closed = true
    open.delete(pc)
    void chainTail.then(closeNative)
  }
  return pc as RTCPeerConnection
}

/** Give this process the WebRTC globals the SDK expects of a browser, and an `online` event target. */
export function installWebRtc(): void {
  const g = globalThis as any
  g.RTCPeerConnection = function RTCPeerConnection(configuration?: RTCConfiguration) {
    return specPeerConnection(configuration)
  }
  g.RTCSessionDescription = wrtc.RTCSessionDescription
  g.RTCIceCandidate = wrtc.RTCIceCandidate
  g.MediaStream = wrtc.MediaStream
  g.MediaStreamTrack = wrtc.MediaStreamTrack
  if (typeof g.addEventListener !== 'function') {
    const target = new EventTarget()
    Object.assign(g, {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target)
    })
  }
}
