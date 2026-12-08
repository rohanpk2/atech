// SyncSession.h: the glue between the protocol engine and one link. Outbound, it is the engine's
// SyncTransport: it picks the key for the destination (the peer's pairing key, or the open pairing
// key for a PAIR_REQ), seals the body and hands the frame to the link. Inbound, it is the link's
// SyncLinkSink: it validates the header, chooses the key before anything is decrypted (an unknown
// sender is tried against the open pairing key only for a PAIR_REQ; a known peer pairing again with
// a fresh code is retried against that code's key), unseals and feeds the engine. It counts what the
// engine never sees: unknown senders, authentication failures, malformed frames, driver refusals.
// Portable C++ (host-tested with two complete stacks over a loopback link).
#pragma once

#include "SyncEngine.h"
#include "SyncFrame.h"
#include "SyncLink.h"

namespace atech {
namespace syncproto {

struct SessionCounters {
  uint32_t authFailures;
  uint32_t unknownSenders;
  uint32_t malformedFrames;
  uint32_t sendFailures;
};

class SyncSession : public SyncTransport, public SyncLinkSink {
public:
  explicit SyncSession(SyncEngine &engine);
  // The sealer and the link are chosen by the owner's configuration, after construction.
  void attach(FrameSealer &sealer, SyncLink &link);
  bool attached() const { return _sealer && _link; }
  // The clock send() uses to decide whether the pairing window is open (millis on the board).
  void setClock(uint32_t (*nowMs)()) { _clock = nowMs; }

  // SyncTransport: seal and send a plaintext body of the given type.
  bool send(const uint8_t to[6], Type type, const uint8_t *body, size_t len) override;

  // SyncLinkSink.
  void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) override;
  void onSendResult(const uint8_t to[6], bool ok, uint32_t nowMs) override;
  void onLinkChanged(uint32_t nowMs) override;

  const SessionCounters &counters() const { return _counters; }

private:
  const uint8_t *keyFor(const uint8_t to[6], Type type, uint32_t nowMs) const;
  uint32_t now() const { return _clock ? _clock() : _lastNowMs; }

  SyncEngine &_engine;
  FrameSealer *_sealer;
  SyncLink *_link;
  uint32_t (*_clock)();
  uint32_t _lastNowMs;
  SessionCounters _counters;
};

}  // namespace syncproto
}  // namespace atech
