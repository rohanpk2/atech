// BleLink.h: the Bluetooth LE implementation of SyncLink, portable above a BleMedium (BleMedium.h).
// Peers are the same 6-byte sync addresses every other link uses (the station MAC the roster names);
// each connection learns its peer's address from an IDENT control chunk both sides send first, and that
// claim is a candidate until the sync layer reports an authenticated frame over the connection
// (noteAuthenticated), which confirms it. Every sealed frame travels as chunks that fit the
// connection's MTU, with a two-byte header (a per-connection sequence, then first/last/control flags
// and the chunk index); reassembly happens per connection into one MAX_FRAME buffer, and a lost, stray
// or stalled chunk drops only that frame (the engine retries). The link decides who connects: a board
// initiates towards an advertiser it wants (the engine's addPeer: a stored peer, a pairing code) or,
// on a project image, towards any Atech advertiser while members are missing and its own address is
// the lower of the two; the higher address waits three seconds before initiating to a wanted peer, and
// when two connections to one peer exist the one where the lower address is the central stays.
// Connections that never identify, or identify but never authenticate, are dropped and backed off;
// a connection whose IDENT names another project (its tag differs) is dropped at once and that
// advertiser is left alone for five minutes, then tried again (it may have been re-flashed into ours). Queues are
// bounded and static: BLE_CONNECTIONS connections, BLE_CANDIDATES advertisers, BLE_TX_DEPTH frames per
// connection; a full ring refuses the frame and the engine retries. Scanning runs only while a peer is
// missing. Portable C++: the host tests run it over test/host/fake_ble.h; the board over EspBleLink.
#pragma once

#include "BleMedium.h"
#include "SyncLink.h"
#include "SyncTypes.h"

namespace atech {
namespace syncproto {

constexpr uint8_t BLE_FLAG_FIRST = 0x80;
constexpr uint8_t BLE_FLAG_LAST = 0x40;
constexpr uint8_t BLE_FLAG_CONTROL = 0x20;
constexpr uint8_t BLE_INDEX_MASK = 0x1F;
constexpr uint8_t BLE_IDENT = 0x01;              // control chunk: [BLE_IDENT, version, syncAddr[6], tag[4]]
constexpr uint8_t BLE_IDENT_VERSION = 1;
constexpr size_t BLE_IDENT_LEN = 12;
constexpr size_t BLE_CONNECTIONS = MAX_PEERS + 2;
constexpr size_t BLE_CANDIDATES = 8;
constexpr size_t BLE_TX_DEPTH = 4;
constexpr size_t BLE_CHUNKS_PER_SERVICE = 8;
constexpr size_t BLE_EVENTS_PER_SERVICE = 32;
constexpr uint16_t BLE_PREFERRED_MTU = 247;
constexpr uint16_t BLE_MIN_MTU = 23;
constexpr uint32_t BLE_IDENT_TIMEOUT_MS = 5000;
constexpr uint32_t BLE_AUTH_TIMEOUT_MS = 15000;
constexpr uint32_t BLE_REASSEMBLY_TIMEOUT_MS = 2000;
constexpr uint32_t BLE_STRANGER_BACKOFF_MS = 300000;
constexpr uint32_t BLE_UNAUTH_BACKOFF_MS = 60000;
constexpr uint32_t BLE_HIGHER_WAITS_MS = 3000;
constexpr uint32_t BLE_CONNECT_GUARD_MS = 10000;
constexpr uint32_t BLE_ADVERT_FRESH_MS = 3000;
constexpr uint32_t BLE_BACKOFF_FIRST_MS = 1000;
constexpr uint32_t BLE_BACKOFF_MAX_MS = 30000;

class BleLink : public SyncLink {
public:
  struct Counters {
    uint32_t chunksTx, chunksRx, framesTx, framesRx;
    uint32_t badChunk;         // a chunk that fits no frame (wrong sequence or index, overflow, malformed)
    uint32_t incomplete;       // a frame abandoned before its last chunk (a new frame began, or two seconds passed)
    uint32_t busy;             // the medium or a full ring refused a chunk or a frame
    uint32_t reconnects;       // a wanted peer connected again after a drop
    uint32_t connectFailures;
    uint32_t strangers;        // connections whose IDENT named another project
    uint32_t identified;
    uint32_t confirmed;
    uint32_t evicted;          // connections dropped for never identifying or never authenticating
    uint32_t dropped;          // frames with no connection to carry them, or arriving before an IDENT
  };

  BleLink(BleMedium &medium, const uint8_t mac[6]);
  // The project tag (four bytes derived from the group key) and member count of a role image: the link
  // connects to Atech advertisers while members are missing and drops connections of other projects.
  void setProject(const uint8_t tag[4], uint8_t members);
  static void projectTag(const uint8_t groupKey[KEY_BYTES], uint8_t out[4]);

  const char *name() const override { return "ble"; }
  bool begin(SyncLinkSink &sink, uint32_t nowMs) override;
  void service(uint32_t nowMs, const LinkPeerHint &peer) override;
  bool ready() const override { return _ready; }
  bool send(const uint8_t to[6], const uint8_t *frame, size_t len) override;
  void addPeer(const uint8_t address[6]) override;
  void removePeer(const uint8_t address[6]) override;
  size_t maxFrame() const override { return MAX_FRAME; }
  void localAddress(uint8_t out[6]) const override;
  LinkStatus status() const override;
  void end() override;
  void noteAuthenticated(const uint8_t from[6]) override;
  size_t diagnostics(char *out, size_t cap) const override;

  const Counters &counters() const { return _counters; }
  size_t connectionCount() const;
  bool connectedTo(const uint8_t mac[6]) const;    // an identified connection claims this address
  bool centralTo(const uint8_t mac[6]) const;      // and we initiated it
  uint16_t connFor(const uint8_t mac[6]) const;    // the medium's connection id, BLE_NO_CONN when none
  bool scanning() const { return _scanning; }

  // Chunk layout: [seq][flags | index][payload]. The payload a connection carries per chunk is its MTU
  // (capped at BLE_PREFERRED_MTU, at least BLE_MIN_MTU) minus the 3-byte ATT header and this header.
  static size_t chunkPayload(uint16_t mtu);
  static size_t encodeChunk(uint8_t seq, uint8_t flags, uint8_t index, const uint8_t *payload, size_t len, uint8_t *out, size_t cap);
  static bool decodeChunk(const uint8_t *chunk, size_t len, uint8_t &seq, uint8_t &flags, uint8_t &index, const uint8_t *&payload, size_t &payloadLen);

private:
  struct TxFrame {
    bool used;
    uint8_t to[6];
    uint8_t len;
    uint8_t bytes[MAX_FRAME];
  };
  struct Conn {
    bool used;
    uint16_t conn;
    bool central;
    uint8_t bleAddr[6];
    uint8_t bleType;
    uint16_t mtu;
    bool identSent;
    bool identified;
    uint8_t syncAddr[6];
    uint8_t tag[4];
    bool confirmed;
    uint32_t connectedAtMs;
    uint32_t identifiedAtMs;
    uint32_t lastRxMs;
    // reassembly
    bool rxOpen;
    uint8_t rxSeq;
    uint8_t rxIndex;
    size_t rxLen;
    uint32_t rxStartedMs;
    bool haveDelivered;
    uint8_t lastDeliveredSeq;
    uint8_t rxBuf[MAX_FRAME];
    // transmit ring
    TxFrame tx[BLE_TX_DEPTH];
    uint8_t txHead;
    uint8_t txCount;
    uint8_t txSeq;
    uint8_t txIndex;
    size_t txOffset;
  };
  struct Candidate {
    bool used;
    uint8_t bleAddr[6];
    uint8_t bleType;
    uint8_t syncAddr[6];
    uint32_t lastSeenMs;
    uint32_t nextAttemptMs;
    uint8_t attempts;
    bool stranger;
    uint32_t wantedSinceMs;    // first advert heard while this wanted peer was not connected (0 none)
    uint8_t connections;       // completed connections to it, for the reconnect count
  };
  struct Wanted {
    bool used;
    uint8_t mac[6];
  };

  void handleEvent(const BleEvent &ev, uint32_t nowMs);
  void handleControl(Conn &c, const uint8_t *payload, size_t len, uint32_t nowMs);
  void reassemble(Conn &c, uint8_t seq, uint8_t flags, uint8_t index, const uint8_t *payload, size_t len, uint32_t nowMs);
  void deliver(Conn &c, uint32_t nowMs);
  void timers(uint32_t nowMs);
  void initiate(uint32_t nowMs);
  void pump(uint32_t nowMs);
  void updateScanning();
  bool sendIdent(Conn &c);
  bool enqueue(Conn &c, const uint8_t to[6], const uint8_t *frame, size_t len);
  void dropConnection(Conn &c, uint32_t nowMs, bool tellMedium);
  void reportQueued(Conn &c, uint32_t nowMs);
  Conn *connById(uint16_t conn);
  Conn *connBySync(const uint8_t mac[6], const Conn *except = nullptr);
  const Conn *connBySync(const uint8_t mac[6]) const;
  Conn *connByBle(const uint8_t bleAddr[6]);
  Conn *allocateConn();
  Candidate *candidate(const uint8_t bleAddr[6]);
  Candidate *candidateOrAllocate(const uint8_t bleAddr[6], uint32_t nowMs);
  Candidate *candidateBySync(const uint8_t mac[6]);
  bool wanted(const uint8_t mac[6]) const;
  bool anyWantedUnconnected() const;
  size_t identifiedPeers() const;
  bool lower(const uint8_t other[6]) const;   // our address sorts before the other's: we are the central
  static uint32_t backoff(uint8_t attempts);
  static bool isZero(const uint8_t *bytes, size_t len);

  BleMedium &_medium;
  uint8_t _mac[6];
  SyncLinkSink *_sink;
  bool _began;
  bool _ready;
  bool _hasTag;
  uint8_t _tag[4];
  uint8_t _members;
  bool _scanning;
  bool _connecting;
  uint32_t _connectingSinceMs;
  uint8_t _connectingAddr[6];
  uint32_t _lastNowMs;
  int _deliveringConn;   // the connection whose frame is being delivered (noteAuthenticated confirms it)
  Counters _counters;
  Conn _conns[BLE_CONNECTIONS];
  Candidate _cands[BLE_CANDIDATES];
  Wanted _wanted[MAX_PEERS];
};

}  // namespace syncproto
}  // namespace atech
