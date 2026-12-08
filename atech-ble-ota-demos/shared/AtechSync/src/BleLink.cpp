// BleLink.cpp: see BleLink.h.
#include "BleLink.h"

#include "SyncHmac.h"

#include <stdio.h>
#include <string.h>

namespace atech {
namespace syncproto {

namespace {
const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
const char TAG_LABEL[] = "atech-ble-tag";
}  // namespace

BleLink::BleLink(BleMedium &medium, const uint8_t mac[6])
    : _medium(medium), _sink(nullptr), _began(false), _ready(false), _hasTag(false), _members(0), _scanning(false), _connecting(false),
      _connectingSinceMs(0), _lastNowMs(0), _deliveringConn(-1) {
  memcpy(_mac, mac, 6);
  memset(_tag, 0, sizeof _tag);
  memset(_connectingAddr, 0, sizeof _connectingAddr);
  memset(&_counters, 0, sizeof _counters);
  memset(_conns, 0, sizeof _conns);
  memset(_cands, 0, sizeof _cands);
  memset(_wanted, 0, sizeof _wanted);
}

void BleLink::setProject(const uint8_t tag[4], uint8_t members) {
  memcpy(_tag, tag, 4);
  _hasTag = !isZero(_tag, 4);
  _members = members;
}

void BleLink::projectTag(const uint8_t groupKey[KEY_BYTES], uint8_t out[4]) {
  uint8_t digest[32];
  hmacSha256(groupKey, KEY_BYTES, reinterpret_cast<const uint8_t *>(TAG_LABEL), sizeof TAG_LABEL - 1, digest);
  memcpy(out, digest, 4);
}

// ---- chunks -------------------------------------------------------------------------------------

size_t BleLink::chunkPayload(uint16_t mtu) {
  if (mtu < BLE_MIN_MTU) mtu = BLE_MIN_MTU;
  if (mtu > BLE_PREFERRED_MTU) mtu = BLE_PREFERRED_MTU;
  return size_t(mtu) - 3 - BLE_CHUNK_HEADER;
}

size_t BleLink::encodeChunk(uint8_t seq, uint8_t flags, uint8_t index, const uint8_t *payload, size_t len, uint8_t *out, size_t cap) {
  if (!out || len + BLE_CHUNK_HEADER > BLE_MAX_CHUNK || cap < len + BLE_CHUNK_HEADER || index > BLE_INDEX_MASK) return 0;
  out[0] = seq;
  out[1] = uint8_t((flags & ~BLE_INDEX_MASK) | (index & BLE_INDEX_MASK));
  if (len) memcpy(out + BLE_CHUNK_HEADER, payload, len);
  return len + BLE_CHUNK_HEADER;
}

bool BleLink::decodeChunk(const uint8_t *chunk, size_t len, uint8_t &seq, uint8_t &flags, uint8_t &index, const uint8_t *&payload, size_t &payloadLen) {
  if (!chunk || len < BLE_CHUNK_HEADER || len > BLE_MAX_CHUNK) return false;
  seq = chunk[0];
  flags = uint8_t(chunk[1] & ~BLE_INDEX_MASK);
  index = uint8_t(chunk[1] & BLE_INDEX_MASK);
  payload = chunk + BLE_CHUNK_HEADER;
  payloadLen = len - BLE_CHUNK_HEADER;
  return true;
}

// ---- lifecycle ----------------------------------------------------------------------------------

bool BleLink::begin(SyncLinkSink &sink, uint32_t nowMs) {
  _lastNowMs = nowMs;
  if (_began) return true;
  _sink = &sink;
  _began = _medium.begin(_mac);
  _ready = _began && _medium.ready();
  if (_began) updateScanning();
  return _began;
}

void BleLink::end() {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_conns[i].used) dropConnection(_conns[i], _lastNowMs, true);
  if (_began) _medium.end();
  if (_scanning) { _scanning = false; }
  _began = false;
  _ready = false;
  _connecting = false;
}

void BleLink::localAddress(uint8_t out[6]) const { memcpy(out, _mac, 6); }

LinkStatus BleLink::status() const {
  LinkStatus s = {};
  s.ready = _ready;
  s.channel = 0;
  s.channelMismatch = false;
  s.networkConnected = false;
  s.sendFailures = _counters.busy;
  s.rxOverflows = 0;
  return s;
}

void BleLink::addPeer(const uint8_t address[6]) {
  if (memcmp(address, BROADCAST, 6) == 0 || wanted(address)) return;
  for (size_t i = 0; i < MAX_PEERS; ++i) {
    if (_wanted[i].used) continue;
    _wanted[i].used = true;
    memcpy(_wanted[i].mac, address, 6);
    Candidate *c = candidateBySync(address);
    if (c && !c->wantedSinceMs && !connectedTo(address)) c->wantedSinceMs = _lastNowMs ? _lastNowMs : 1;
    return;
  }
}

void BleLink::removePeer(const uint8_t address[6]) {
  for (size_t i = 0; i < MAX_PEERS; ++i) if (_wanted[i].used && memcmp(_wanted[i].mac, address, 6) == 0) _wanted[i].used = false;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    Conn &c = _conns[i];
    if (c.used && c.identified && memcmp(c.syncAddr, address, 6) == 0) dropConnection(c, _lastNowMs, true);
  }
}

// ---- service ------------------------------------------------------------------------------------

void BleLink::service(uint32_t nowMs, const LinkPeerHint &) {
  _lastNowMs = nowMs;
  if (!_began) return;
  _ready = _medium.ready();
  BleEvent ev;
  for (size_t n = 0; n < BLE_EVENTS_PER_SERVICE && _medium.poll(ev); ++n) handleEvent(ev, nowMs);
  timers(nowMs);
  initiate(nowMs);
  pump(nowMs);
  updateScanning();
}

void BleLink::handleEvent(const BleEvent &ev, uint32_t nowMs) {
  switch (ev.kind) {
    case BleEvent::Advert: {
      if (memcmp(ev.syncAddr, _mac, 6) == 0) return;   // our own announcement, reflected
      Candidate *c = candidateOrAllocate(ev.bleAddr, nowMs);
      if (!c) return;
      c->bleType = ev.bleType;
      memcpy(c->syncAddr, ev.syncAddr, 6);
      c->lastSeenMs = nowMs;
      if (wanted(c->syncAddr) && !connectedTo(c->syncAddr) && !c->wantedSinceMs) c->wantedSinceMs = nowMs ? nowMs : 1;
      return;
    }
    case BleEvent::Connected: {
      if (ev.central) _connecting = false;
      Conn *c = allocateConn();
      if (!c) { _medium.disconnect(ev.conn); _counters.evicted++; return; }
      memset(c, 0, sizeof *c);
      c->used = true;
      c->conn = ev.conn;
      c->central = ev.central;
      memcpy(c->bleAddr, ev.bleAddr, 6);
      c->bleType = ev.bleType;
      c->mtu = ev.mtu ? ev.mtu : BLE_MIN_MTU;
      c->connectedAtMs = nowMs;
      c->lastRxMs = nowMs;
      Candidate *cand = candidate(ev.bleAddr);
      if (cand) {
        cand->attempts = 0;
        if (ev.central && cand->connections > 0) _counters.reconnects++;
        if (cand->connections < 255) cand->connections++;
        cand->wantedSinceMs = 0;
      }
      return;
    }
    case BleEvent::Mtu: {
      Conn *c = connById(ev.conn);
      if (c && ev.mtu) c->mtu = ev.mtu;
      return;
    }
    case BleEvent::Chunk: {
      Conn *c = connById(ev.conn);
      if (!c) { _counters.dropped++; return; }
      c->lastRxMs = nowMs;
      _counters.chunksRx++;
      uint8_t seq = 0, flags = 0, index = 0;
      const uint8_t *payload = nullptr;
      size_t payloadLen = 0;
      if (!decodeChunk(ev.data, ev.len, seq, flags, index, payload, payloadLen)) { _counters.badChunk++; return; }
      if (flags & BLE_FLAG_CONTROL) handleControl(*c, payload, payloadLen, nowMs);
      else reassemble(*c, seq, flags, index, payload, payloadLen, nowMs);
      return;
    }
    case BleEvent::Disconnected: {
      Conn *c = connById(ev.conn);
      if (c) dropConnection(*c, nowMs, false);
      return;
    }
    case BleEvent::ConnectFailed: {
      if (_connecting && memcmp(ev.bleAddr, _connectingAddr, 6) == 0) _connecting = false;
      _counters.connectFailures++;
      Candidate *c = candidate(ev.bleAddr);
      if (c) {
        if (c->attempts < 255) c->attempts++;
        c->nextAttemptMs = nowMs + backoff(c->attempts);
      }
      return;
    }
    case BleEvent::SendFailed: {
      Conn *c = connById(ev.conn);
      if (!c || !c->txCount) return;
      TxFrame &head = c->tx[c->txHead];
      if (_sink) _sink->onSendResult(head.to, false, nowMs);
      head.used = false;
      c->txHead = uint8_t((c->txHead + 1) % BLE_TX_DEPTH);
      c->txCount--;
      c->txIndex = 0;
      c->txOffset = 0;
      c->txSeq++;
      return;
    }
    case BleEvent::None: return;
  }
}

void BleLink::handleControl(Conn &c, const uint8_t *payload, size_t len, uint32_t nowMs) {
  if (len < BLE_IDENT_LEN || payload[0] != BLE_IDENT) { _counters.badChunk++; return; }
  const uint8_t *syncAddr = payload + 2;
  const uint8_t *tag = payload + 8;
  if (memcmp(syncAddr, _mac, 6) == 0) { _counters.badChunk++; return; }
  // Another project: its tag differs from ours and we do not want that board by hand.
  if (_hasTag && !isZero(tag, 4) && memcmp(tag, _tag, 4) != 0 && !wanted(syncAddr)) {
    _counters.strangers++;
    Candidate *cand = candidateOrAllocate(c.bleAddr, nowMs);
    if (cand) { cand->stranger = true; cand->nextAttemptMs = nowMs + BLE_STRANGER_BACKOFF_MS; memcpy(cand->syncAddr, syncAddr, 6); }
    dropConnection(c, nowMs, true);
    return;
  }
  // Two connections to one peer: the one where the lower address is the central stays.
  Conn *other = connBySync(syncAddr, &c);
  if (other) {
    const bool keepThis = lower(syncAddr) ? c.central : !c.central;
    if (keepThis) dropConnection(*other, nowMs, true);
    else { dropConnection(c, nowMs, true); return; }
  }
  if (!c.identified) _counters.identified++;
  c.identified = true;
  memcpy(c.syncAddr, syncAddr, 6);
  memcpy(c.tag, tag, 4);
  c.identifiedAtMs = nowMs;
  Candidate *cand = candidate(c.bleAddr);
  if (cand) { memcpy(cand->syncAddr, syncAddr, 6); cand->wantedSinceMs = 0; }
}

void BleLink::reassemble(Conn &c, uint8_t seq, uint8_t flags, uint8_t index, const uint8_t *payload, size_t len, uint32_t nowMs) {
  if (flags & BLE_FLAG_FIRST) {
    if (c.rxOpen && c.rxSeq == seq) return;              // the first chunk again
    if (c.rxOpen) _counters.incomplete++;                // a new frame begins: the open one is abandoned
    if (index != 0) { _counters.badChunk++; c.rxOpen = false; return; }
    c.rxOpen = true;
    c.rxSeq = seq;
    c.rxIndex = 0;
    c.rxLen = 0;
    c.rxStartedMs = nowMs;
  } else {
    if (!c.rxOpen || c.rxSeq != seq) {
      if (c.haveDelivered && c.lastDeliveredSeq == seq) return;   // a trailing repeat of a delivered frame
      _counters.badChunk++;
      return;
    }
    if (index == c.rxIndex) return;                                 // this chunk again
    if (index != uint8_t(c.rxIndex + 1)) { _counters.badChunk++; c.rxOpen = false; return; }
  }
  if (c.rxLen + len > MAX_FRAME) { _counters.badChunk++; c.rxOpen = false; return; }
  memcpy(c.rxBuf + c.rxLen, payload, len);
  c.rxLen += len;
  c.rxIndex = index;
  if (flags & BLE_FLAG_LAST) {
    c.rxOpen = false;
    c.haveDelivered = true;
    c.lastDeliveredSeq = seq;
    deliver(c, nowMs);
  }
}

void BleLink::deliver(Conn &c, uint32_t nowMs) {
  if (!c.identified || !_sink) { _counters.dropped++; return; }
  _counters.framesRx++;
  _deliveringConn = int(&c - _conns);
  _sink->onFrame(c.syncAddr, c.rxBuf, c.rxLen, nowMs);
  _deliveringConn = -1;
}

void BleLink::noteAuthenticated(const uint8_t from[6]) {
  if (_deliveringConn < 0) return;
  Conn &c = _conns[_deliveringConn];
  if (!c.used || !c.identified || memcmp(c.syncAddr, from, 6) != 0 || c.confirmed) return;
  c.confirmed = true;
  _counters.confirmed++;
  if (_sink) _sink->onLinkChanged(_lastNowMs);   // a member is reachable: the sync layer announces itself at once
}

void BleLink::timers(uint32_t nowMs) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    Conn &c = _conns[i];
    if (!c.used) continue;
    if (!c.identified && nowMs - c.connectedAtMs >= BLE_IDENT_TIMEOUT_MS) {
      _counters.evicted++;
      Candidate *cand = candidate(c.bleAddr);
      if (cand) cand->nextAttemptMs = nowMs + BLE_UNAUTH_BACKOFF_MS;
      dropConnection(c, nowMs, true);
      continue;
    }
    if (c.identified && !c.confirmed && !wanted(c.syncAddr) && nowMs - c.identifiedAtMs >= BLE_AUTH_TIMEOUT_MS) {
      _counters.evicted++;
      Candidate *cand = candidate(c.bleAddr);
      if (cand) cand->nextAttemptMs = nowMs + BLE_UNAUTH_BACKOFF_MS;
      dropConnection(c, nowMs, true);
      continue;
    }
    if (c.rxOpen && nowMs - c.rxStartedMs >= BLE_REASSEMBLY_TIMEOUT_MS) { c.rxOpen = false; _counters.incomplete++; }
  }
  if (_connecting && nowMs - _connectingSinceMs >= BLE_CONNECT_GUARD_MS) _connecting = false;
}

void BleLink::initiate(uint32_t nowMs) {
  if (_connecting || !_ready || connectionCount() >= BLE_CONNECTIONS) return;
  const bool projectWants = _hasTag && _members > 1 && identifiedPeers() < size_t(_members - 1);
  for (size_t i = 0; i < BLE_CANDIDATES; ++i) {
    Candidate &c = _cands[i];
    if (!c.used || nowMs < c.nextAttemptMs || nowMs - c.lastSeenMs > BLE_ADVERT_FRESH_MS) continue;
    if (c.stranger) c.stranger = false;   // its backoff has expired: a board re-flashed into this project gets a new chance
    if (connByBle(c.bleAddr) || connectedTo(c.syncAddr)) continue;
    const bool wantedNow = wanted(c.syncAddr) && (lower(c.syncAddr) || (c.wantedSinceMs && nowMs - c.wantedSinceMs >= BLE_HIGHER_WAITS_MS));
    const bool projectNow = projectWants && lower(c.syncAddr);
    if (!wantedNow && !projectNow) continue;
    c.nextAttemptMs = nowMs + BLE_CONNECT_GUARD_MS;   // no second attempt before this one has an outcome; the outcome sets the real backoff
    if (_medium.connect(c.bleAddr, c.bleType)) {
      _connecting = true;
      _connectingSinceMs = nowMs;
      memcpy(_connectingAddr, c.bleAddr, 6);
    } else {
      _counters.connectFailures++;
      if (c.attempts < 255) c.attempts++;
      c.nextAttemptMs = nowMs + backoff(c.attempts);
    }
    return;
  }
}

bool BleLink::sendIdent(Conn &c) {
  uint8_t payload[BLE_IDENT_LEN];
  payload[0] = BLE_IDENT;
  payload[1] = BLE_IDENT_VERSION;
  memcpy(payload + 2, _mac, 6);
  memcpy(payload + 8, _tag, 4);
  uint8_t chunk[BLE_CHUNK_HEADER + BLE_IDENT_LEN];
  const size_t n = encodeChunk(0, BLE_FLAG_CONTROL | BLE_FLAG_FIRST | BLE_FLAG_LAST, 0, payload, sizeof payload, chunk, sizeof chunk);
  return n && _medium.sendChunk(c.conn, chunk, n);
}

void BleLink::pump(uint32_t) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    Conn &c = _conns[i];
    if (!c.used) continue;
    if (!c.identSent) {
      if (sendIdent(c)) c.identSent = true;
      else { _counters.busy++; continue; }
    }
    if (!c.identified) continue;   // frames wait until the peer has named itself
    const size_t payloadMax = chunkPayload(c.mtu);
    for (size_t k = 0; k < BLE_CHUNKS_PER_SERVICE && c.txCount; ++k) {
      TxFrame &head = c.tx[c.txHead];
      const size_t remaining = size_t(head.len) - c.txOffset;
      const size_t take = remaining < payloadMax ? remaining : payloadMax;
      const uint8_t flags = uint8_t((c.txOffset == 0 ? BLE_FLAG_FIRST : 0) | (c.txOffset + take == head.len ? BLE_FLAG_LAST : 0));
      uint8_t chunk[BLE_MAX_CHUNK];
      const size_t n = encodeChunk(c.txSeq, flags, c.txIndex, head.bytes + c.txOffset, take, chunk, sizeof chunk);
      if (!n || !_medium.sendChunk(c.conn, chunk, n)) { _counters.busy++; break; }
      _counters.chunksTx++;
      c.txOffset += take;
      c.txIndex++;
      if (flags & BLE_FLAG_LAST) {
        _counters.framesTx++;
        head.used = false;
        c.txHead = uint8_t((c.txHead + 1) % BLE_TX_DEPTH);
        c.txCount--;
        c.txSeq++;
        c.txIndex = 0;
        c.txOffset = 0;
      }
    }
  }
}

void BleLink::updateScanning() {
  const bool want = _began && (anyWantedUnconnected() || (_hasTag && _members > 1 && identifiedPeers() < size_t(_members - 1)));
  if (want != _scanning) { _scanning = want; _medium.setScanning(want); }
}

// ---- send ---------------------------------------------------------------------------------------

bool BleLink::send(const uint8_t to[6], const uint8_t *frame, size_t len) {
  if (!_began || !_ready || !_sink || !frame || len == 0 || len > MAX_FRAME) return false;
  if (memcmp(to, BROADCAST, 6) == 0) {   // every identified connection hears a broadcast
    bool any = false;
    for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
      Conn &c = _conns[i];
      if (!c.used || !c.identified) continue;
      if (enqueue(c, to, frame, len)) any = true; else _counters.busy++;
    }
    return any;
  }
  Conn *c = connBySync(to);
  if (!c) { _counters.dropped++; return false; }
  if (!enqueue(*c, to, frame, len)) { _counters.busy++; return false; }
  return true;
}

bool BleLink::enqueue(Conn &c, const uint8_t to[6], const uint8_t *frame, size_t len) {
  if (c.txCount >= BLE_TX_DEPTH) return false;
  TxFrame &slot = c.tx[(c.txHead + c.txCount) % BLE_TX_DEPTH];
  slot.used = true;
  memcpy(slot.to, to, 6);
  slot.len = uint8_t(len);
  memcpy(slot.bytes, frame, len);
  c.txCount++;
  return true;
}

// ---- connections and candidates -----------------------------------------------------------------

void BleLink::reportQueued(Conn &c, uint32_t nowMs) {
  while (c.txCount) {
    TxFrame &head = c.tx[c.txHead];
    if (_sink) _sink->onSendResult(head.to, false, nowMs);
    head.used = false;
    c.txHead = uint8_t((c.txHead + 1) % BLE_TX_DEPTH);
    c.txCount--;
  }
}

void BleLink::dropConnection(Conn &c, uint32_t nowMs, bool tellMedium) {
  reportQueued(c, nowMs);
  if (tellMedium) _medium.disconnect(c.conn);
  if (c.identified) {
    Candidate *cand = candidate(c.bleAddr);
    if (cand && wanted(c.syncAddr)) { cand->wantedSinceMs = nowMs ? nowMs : 1; if (cand->nextAttemptMs < nowMs + BLE_BACKOFF_FIRST_MS) cand->nextAttemptMs = nowMs + BLE_BACKOFF_FIRST_MS; cand->attempts = 0; }
  }
  if (_connecting && memcmp(_connectingAddr, c.bleAddr, 6) == 0) _connecting = false;
  memset(&c, 0, sizeof c);
}

BleLink::Conn *BleLink::connById(uint16_t conn) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_conns[i].used && _conns[i].conn == conn) return &_conns[i];
  return nullptr;
}

BleLink::Conn *BleLink::connBySync(const uint8_t mac[6], const Conn *except) {
  Conn *found = nullptr;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    Conn &c = _conns[i];
    if (!c.used || !c.identified || &c == except || memcmp(c.syncAddr, mac, 6) != 0) continue;
    if (c.confirmed) return &c;   // a confirmed connection wins over a claim
    if (!found) found = &c;
  }
  return found;
}

const BleLink::Conn *BleLink::connBySync(const uint8_t mac[6]) const {
  const Conn *found = nullptr;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    const Conn &c = _conns[i];
    if (!c.used || !c.identified || memcmp(c.syncAddr, mac, 6) != 0) continue;
    if (c.confirmed) return &c;
    if (!found) found = &c;
  }
  return found;
}

BleLink::Conn *BleLink::connByBle(const uint8_t bleAddr[6]) {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_conns[i].used && memcmp(_conns[i].bleAddr, bleAddr, 6) == 0) return &_conns[i];
  return nullptr;
}

BleLink::Conn *BleLink::allocateConn() {
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (!_conns[i].used) return &_conns[i];
  return nullptr;
}

BleLink::Candidate *BleLink::candidate(const uint8_t bleAddr[6]) {
  for (size_t i = 0; i < BLE_CANDIDATES; ++i) if (_cands[i].used && memcmp(_cands[i].bleAddr, bleAddr, 6) == 0) return &_cands[i];
  return nullptr;
}

BleLink::Candidate *BleLink::candidateOrAllocate(const uint8_t bleAddr[6], uint32_t nowMs) {
  Candidate *c = candidate(bleAddr);
  if (c) return c;
  Candidate *victim = nullptr;
  for (size_t i = 0; i < BLE_CANDIDATES; ++i) {
    if (!_cands[i].used) { victim = &_cands[i]; break; }
    if (!victim || _cands[i].lastSeenMs < victim->lastSeenMs) victim = &_cands[i];   // the longest unheard advertiser goes
  }
  if (!victim) return nullptr;
  memset(victim, 0, sizeof *victim);
  victim->used = true;
  memcpy(victim->bleAddr, bleAddr, 6);
  victim->lastSeenMs = nowMs;
  return victim;
}

BleLink::Candidate *BleLink::candidateBySync(const uint8_t mac[6]) {
  for (size_t i = 0; i < BLE_CANDIDATES; ++i) if (_cands[i].used && memcmp(_cands[i].syncAddr, mac, 6) == 0) return &_cands[i];
  return nullptr;
}

bool BleLink::wanted(const uint8_t mac[6]) const {
  for (size_t i = 0; i < MAX_PEERS; ++i) if (_wanted[i].used && memcmp(_wanted[i].mac, mac, 6) == 0) return true;
  return false;
}

bool BleLink::anyWantedUnconnected() const {
  for (size_t i = 0; i < MAX_PEERS; ++i) if (_wanted[i].used && !connectedTo(_wanted[i].mac)) return true;
  return false;
}

size_t BleLink::identifiedPeers() const {
  size_t n = 0;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_conns[i].used && _conns[i].identified) ++n;
  return n;
}

bool BleLink::lower(const uint8_t other[6]) const { return memcmp(_mac, other, 6) < 0; }

uint32_t BleLink::backoff(uint8_t attempts) {
  uint32_t ms = BLE_BACKOFF_FIRST_MS;
  for (uint8_t i = 1; i < attempts && ms < BLE_BACKOFF_MAX_MS; ++i) ms *= 2;
  return ms < BLE_BACKOFF_MAX_MS ? ms : BLE_BACKOFF_MAX_MS;
}

bool BleLink::isZero(const uint8_t *bytes, size_t len) {
  for (size_t i = 0; i < len; ++i) if (bytes[i]) return false;
  return true;
}

// ---- facts --------------------------------------------------------------------------------------

size_t BleLink::connectionCount() const {
  size_t n = 0;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) if (_conns[i].used) ++n;
  return n;
}

bool BleLink::connectedTo(const uint8_t mac[6]) const { return connBySync(mac) != nullptr; }

bool BleLink::centralTo(const uint8_t mac[6]) const {
  const Conn *c = connBySync(mac);
  return c && c->central;
}

uint16_t BleLink::connFor(const uint8_t mac[6]) const {
  const Conn *c = connBySync(mac);
  return c ? c->conn : BLE_NO_CONN;
}

size_t BleLink::diagnostics(char *out, size_t cap) const {
  size_t connections = 0, central = 0, peripheral = 0;
  uint16_t mtu = 0;
  for (size_t i = 0; i < BLE_CONNECTIONS; ++i) {
    const Conn &c = _conns[i];
    if (!c.used) continue;
    ++connections;
    if (c.central) ++central; else ++peripheral;
    if (!mtu || c.mtu < mtu) mtu = c.mtu;
  }
  const int n = snprintf(out, cap, "{\"kind\":\"ble\",\"connections\":%u,\"central\":%u,\"peripheral\":%u,\"scanning\":%s,\"mtu\":%u,"
                                   "\"reconnects\":%u,\"connectFailures\":%u,\"chunksTx\":%u,\"chunksRx\":%u,\"badChunk\":%u,\"incomplete\":%u,"
                                   "\"busy\":%u,\"strangers\":%u,\"evicted\":%u}",
                         unsigned(connections), unsigned(central), unsigned(peripheral), _scanning ? "true" : "false", unsigned(mtu),
                         unsigned(_counters.reconnects), unsigned(_counters.connectFailures), unsigned(_counters.chunksTx), unsigned(_counters.chunksRx),
                         unsigned(_counters.badChunk), unsigned(_counters.incomplete), unsigned(_counters.busy), unsigned(_counters.strangers),
                         unsigned(_counters.evicted));
  if (n < 0 || size_t(n) >= cap) { if (cap) out[0] = 0; return 0; }
  return size_t(n);
}

}  // namespace syncproto
}  // namespace atech
