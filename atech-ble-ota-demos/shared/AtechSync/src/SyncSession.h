// SyncSession.h: the glue between the protocol engine and one link. Outbound, it is the engine's
// SyncTransport: it picks the key for the destination (the peer's pairing key, or the open pairing
// key for a PAIR_REQ), seals the body and hands the frame to the link. Inbound, it is the link's
// SyncLinkSink: it validates the header, chooses the key before anything is decrypted (an unknown
// sender is tried against the open pairing key only for a PAIR_REQ; a known peer pairing again with
// a fresh code is retried against that code's key; a PAIR_REQ from a member of this project is tried
// first against the key derived for that sender), unseals and feeds the engine. It counts what the
// engine never sees: unknown senders, authentication failures, malformed frames, driver refusals,
// replayed frames (DISCOVER included).
// Portable C++ (host-tested with two complete stacks over a loopback link).
#pragma once

#include "SyncEngine.h"
#include "SyncFrame.h"
#include "SyncLink.h"

namespace atech {
namespace syncproto {

// Replay marks per sender: the last SALT_MARKS boot salts seen and the highest counter accepted under
// each. Exported as a blob (count:u8, then per sender mac[6] markCount:u8 next:u8 and per mark salt[4]
// counter:u64 little-endian) so persistence can carry them across the board's own reboot.
constexpr size_t SALT_MARKS = 5;
constexpr size_t MARKS_BLOB = 1 + (MAX_PEERS + 2) * (8 + SALT_MARKS * 12);

struct SessionCounters {
  uint32_t authFailures;
  uint32_t unknownSenders;
  uint32_t malformedFrames;
  uint32_t sendFailures;
  uint32_t discoverRejected;   // DISCOVER frames that did not unseal under this project's key (another project, or no project)
  uint32_t replays;            // authenticated frames whose IV did not advance (replayed)
};

// Receives authenticated DISCOVER bodies and derives the per-pair key for a sender (ProjectDiscovery
// implements it). A PAIR_REQ sealed under that derived key is accepted as a member's pairing request
// without any pairing window being open, so discovery never takes the engine's manual pairing-key slot.
class DiscoverySink {
public:
  virtual ~DiscoverySink() {}
  virtual void onDiscover(const uint8_t from[6], const uint8_t *body, size_t len, uint32_t nowMs) = 0;
  virtual bool pairKeyFor(const uint8_t from[6], uint8_t out[KEY_BYTES]) const { (void)from; (void)out; return false; }
};

class SyncSession : public SyncTransport, public SyncLinkSink {
public:
  explicit SyncSession(SyncEngine &engine);
  // The sealer and the link are chosen by the owner's configuration, after construction.
  void attach(FrameSealer &sealer, SyncLink &link);
  bool attached() const { return _sealer && _link; }
  // The clock send() uses to decide whether the pairing window is open (millis on the board).
  void setClock(uint32_t (*nowMs)()) { _clock = nowMs; }
  // Project discovery: DISCOVER frames seal and unseal under the group key and go to the sink, never
  // to the engine. Without it every DISCOVER is rejected.
  void setDiscovery(const uint8_t groupKey[KEY_BYTES], DiscoverySink *sink);

  // SyncTransport: seal and send a plaintext body of the given type.
  bool send(const uint8_t to[6], Type type, const uint8_t *body, size_t len) override;

  // SyncLinkSink.
  void onFrame(const uint8_t from[6], const uint8_t *frame, size_t len, uint32_t nowMs) override;
  void onSendResult(const uint8_t to[6], bool ok, uint32_t nowMs) override;
  void onLinkChanged(uint32_t nowMs) override;

  const SessionCounters &counters() const { return _counters; }

  // Replay marks across the board's own reboot (persisted by the owner): export the marks (bytes
  // written, 0 when cap is too small), import a blob (false and no change when malformed), ask whether
  // a stage is due (marks changed and: an Event frame was accepted MARKS_EVENT_DELAY_MS ago, or
  // MARKS_INTERVAL_MS passed since the last stage), and record a stage.
  size_t exportMarks(uint8_t *out, size_t cap) const;
  bool importMarks(const uint8_t *blob, size_t len);
  bool marksDue(uint32_t nowMs) const;
  void marksStaged(uint32_t nowMs);

private:
  const uint8_t *keyFor(const uint8_t to[6], Type type, uint32_t nowMs) const;
  uint32_t now() const { return _clock ? _clock() : _lastNowMs; }

  // Replay guard: per sender, a high-water mark (the highest accepted counter) for each of the last
  // SALT_MARKS boot salts seen. A frame under a known salt is accepted only when its counter advances
  // that salt's mark; a frame under an unknown salt (a reboot) takes the oldest slot and disturbs no
  // other mark, so a replayed frame from an old boot can never displace the live salt.
  struct SaltMark {
    bool used;
    uint8_t salt[4];
    uint64_t counter;
  };
  struct SeenIv {
    bool used;
    uint8_t mac[6];
    SaltMark marks[SALT_MARKS];
    uint8_t next;   // the slot an unknown salt takes (round robin: the oldest insertion)
  };
  bool acceptIv(const uint8_t from[6], const uint8_t *iv);

  SyncEngine &_engine;
  FrameSealer *_sealer;
  SyncLink *_link;
  uint32_t (*_clock)();
  uint32_t _lastNowMs;
  SessionCounters _counters;
  bool _hasDiscovery;
  uint8_t _groupKey[KEY_BYTES];
  DiscoverySink *_discovery;
  SeenIv _seen[MAX_PEERS + 2];
  size_t _seenNext;
  bool _marksDirty;
  uint32_t _eventAcceptedMs;   // when the first Event frame since the last stage was accepted (0 none)
  uint32_t _lastStageMs;
};

}  // namespace syncproto
}  // namespace atech
