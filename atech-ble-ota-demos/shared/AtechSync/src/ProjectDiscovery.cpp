// ProjectDiscovery.cpp: see ProjectDiscovery.h.
#include "ProjectDiscovery.h"

#include "SyncHmac.h"

#include <string.h>

namespace atech {
namespace syncproto {

const uint8_t BROADCAST_ADDRESS[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

namespace {

constexpr size_t DISCOVER_FIXED = 6 + 2 + 4 + 1 + 1 + 8 + 1;
constexpr char PAIR_LABEL[] = "atech-pair";

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

bool hexDecode(const char *text, uint8_t *out, size_t length) {
  if (!text || strlen(text) != length * 2) return false;
  for (size_t i = 0; i < length; ++i) {
    const int hi = hexValue(text[2 * i]), lo = hexValue(text[2 * i + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = uint8_t(hi * 16 + lo);
  }
  return true;
}

void putLe16(uint8_t *p, uint16_t v) { p[0] = uint8_t(v); p[1] = uint8_t(v >> 8); }
void putLe32(uint8_t *p, uint32_t v) { for (int i = 0; i < 4; ++i) p[i] = uint8_t(v >> (8 * i)); }
uint16_t getLe16(const uint8_t *p) { return uint16_t(p[0] | (uint16_t(p[1]) << 8)); }
uint32_t getLe32(const uint8_t *p) { return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24); }

bool validRole(const char *role) {
  if (!role) return false;
  const size_t n = strlen(role);
  return n >= 1 && n < PEER_ID_CAP;
}

}  // namespace

bool ProjectMembership::parse(const char *idHex, uint16_t rev, const char *role, const char *keyHex, const char *hashHex,
                              uint8_t members, ProjectMembership &out) {
  memset(&out, 0, sizeof out);
  uint8_t hash[4];
  if (!hexDecode(idHex, out.id, 6) || !hexDecode(keyHex, out.key, KEY_BYTES) || !hexDecode(hashHex, hash, 4) || !validRole(role)) {
    memset(&out, 0, sizeof out);
    return false;
  }
  out.contractHash = (uint32_t(hash[0]) << 24) | (uint32_t(hash[1]) << 16) | (uint32_t(hash[2]) << 8) | uint32_t(hash[3]);
  out.rev = rev;
  out.members = members;
  strncpy(out.role, role, PEER_ID_CAP - 1);
  out.valid = true;
  return true;
}

bool ProjectMembership::parseRoster(const char *text, ProjectMembership &out) {
  out.rosterCount = 0;
  memset(out.roster, 0, sizeof out.roster);
  if (!text || !text[0]) return true;
  const char *p = text;
  while (*p) {
    const char *eq = strchr(p, '=');
    const char *end = strchr(p, ';');
    if (!end) end = p + strlen(p);
    if (!eq || eq >= end || out.rosterCount >= MAX_PEERS) { out.rosterCount = 0; return false; }
    const size_t roleLen = size_t(eq - p);
    const size_t macLen = size_t(end - eq - 1);
    if (roleLen == 0 || roleLen >= PEER_ID_CAP || macLen != 12) { out.rosterCount = 0; return false; }
    RosterEntry &e = out.roster[out.rosterCount];
    char hex[13];
    memcpy(hex, eq + 1, 12);
    hex[12] = 0;
    if (!hexDecode(hex, e.mac, 6)) { out.rosterCount = 0; return false; }
    memcpy(e.role, p, roleLen);
    e.role[roleLen] = 0;
    for (uint8_t i = 0; i < out.rosterCount; ++i) {
      if (strcmp(out.roster[i].role, e.role) == 0 || memcmp(out.roster[i].mac, e.mac, 6) == 0) { out.rosterCount = 0; return false; }
    }
    ++out.rosterCount;
    p = *end ? end + 1 : end;
  }
  return true;
}

const RosterEntry *ProjectMembership::rosterByRole(const char *role) const {
  for (uint8_t i = 0; i < rosterCount; ++i) if (strcmp(roster[i].role, role) == 0) return &roster[i];
  return nullptr;
}

const RosterEntry *ProjectMembership::rosterByAddress(const uint8_t mac[6]) const {
  for (uint8_t i = 0; i < rosterCount; ++i) if (memcmp(roster[i].mac, mac, 6) == 0) return &roster[i];
  return nullptr;
}

size_t ProjectDiscovery::encode(const ProjectMembership &m, uint8_t channel, const uint8_t nonce[8], uint8_t *out, size_t cap) {
  const size_t roleLen = strlen(m.role);
  if (roleLen == 0 || roleLen >= PEER_ID_CAP || cap < DISCOVER_FIXED + roleLen) return 0;
  uint8_t *p = out;
  memcpy(p, m.id, 6); p += 6;
  putLe16(p, m.rev); p += 2;
  putLe32(p, m.contractHash); p += 4;
  *p++ = m.members;
  *p++ = channel;
  memcpy(p, nonce, 8); p += 8;
  *p++ = uint8_t(roleLen);
  memcpy(p, m.role, roleLen); p += roleLen;
  return size_t(p - out);
}

bool ProjectDiscovery::decode(const uint8_t *body, size_t len, DiscoverMessage &out) {
  if (!body || len < DISCOVER_FIXED + 1) return false;
  const uint8_t *p = body;
  memcpy(out.id, p, 6); p += 6;
  out.rev = getLe16(p); p += 2;
  out.contractHash = getLe32(p); p += 4;
  out.members = *p++;
  out.channel = *p++;
  memcpy(out.nonce, p, 8); p += 8;
  const size_t roleLen = *p++;
  if (roleLen == 0 || roleLen >= PEER_ID_CAP || size_t(p - body) + roleLen != len) return false;
  memcpy(out.role, p, roleLen);
  out.role[roleLen] = 0;
  return true;
}

void ProjectDiscovery::derivePairKey(const uint8_t groupKey[KEY_BYTES], const uint8_t macA[6], const uint8_t macB[6], uint8_t out[KEY_BYTES]) {
  const uint8_t *low = memcmp(macA, macB, 6) <= 0 ? macA : macB;
  const uint8_t *high = low == macA ? macB : macA;
  uint8_t message[sizeof(PAIR_LABEL) - 1 + 12];
  memcpy(message, PAIR_LABEL, sizeof(PAIR_LABEL) - 1);
  memcpy(message + sizeof(PAIR_LABEL) - 1, low, 6);
  memcpy(message + sizeof(PAIR_LABEL) - 1 + 6, high, 6);
  uint8_t digest[32];
  hmacSha256(groupKey, KEY_BYTES, message, sizeof message, digest);
  memcpy(out, digest, KEY_BYTES);
}

ProjectDiscovery::ProjectDiscovery(SyncEngine &engine, SyncSession &session, PeerDirectory &directory)
    : _engine(engine), _session(session), _directory(directory), _random(nullptr), _nextBroadcastMs(0),
      _broadcasts(0), _discovered(0), _rejected(0), _rosterRejected(0) {
  memset(&_membership, 0, sizeof _membership);
  memset(&_incompatible, 0, sizeof _incompatible);
}

bool ProjectDiscovery::sameProject(const ProjectMembership &m, const uint8_t id[6], uint16_t rev, uint32_t contractHash) {
  return m.valid && memcmp(m.id, id, 6) == 0 && m.rev == rev && m.contractHash == contractHash;
}

void ProjectDiscovery::forgetProject(SyncEngine &engine, uint32_t nowMs) {
  engine.unpairAll(nowMs);
  engine.store().clear();
}

void ProjectDiscovery::begin(const ProjectMembership &membership, uint32_t (*random)(), uint32_t nowMs) {
  if (_membership.valid && !sameProject(membership, _membership.id, _membership.rev, _membership.contractHash)) {
    forgetProject(_engine, nowMs);
  }
  _membership = membership;
  _random = random;
  _nextBroadcastMs = nowMs;
  memset(&_incompatible, 0, sizeof _incompatible);
}

// A peer counts as a found member only once its role is known, so a pairing made by hand before the
// project image arrived does not stop discovery from naming the roles.
bool ProjectDiscovery::complete() const {
  if (!_membership.valid || _membership.members <= 1) return true;
  size_t confirmed = 0;
  for (size_t i = 0; i < MAX_PEERS; ++i) {
    const SyncPeer *peer = _engine.peer(i);
    if (!peer) break;
    if (peer->confirmed && _directory.roleFor(peer->mac)[0] != 0) ++confirmed;
  }
  return confirmed + 1 >= _membership.members;
}

// The roster's two rules: a role named in the roster belongs to that board alone; a board named in the
// roster has that role alone. When every seat is named, an unlisted board is nobody.
bool ProjectDiscovery::rosterAllows(const uint8_t from[6], const char *role) const {
  const ProjectMembership &m = _membership;
  if (!m.rosterCount) return true;
  const RosterEntry *byRole = m.rosterByRole(role);
  if (byRole && memcmp(byRole->mac, from, 6) != 0) return false;
  const RosterEntry *byAddress = m.rosterByAddress(from);
  if (byAddress && strcmp(byAddress->role, role) != 0) return false;
  if (!byAddress && m.rosterComplete()) return false;
  return true;
}

bool ProjectDiscovery::rosterAllowsAddress(const uint8_t from[6]) const {
  const ProjectMembership &m = _membership;
  return !m.rosterCount || m.rosterByAddress(from) != nullptr || !m.rosterComplete();
}

bool ProjectDiscovery::pairKeyFor(const uint8_t from[6], uint8_t out[KEY_BYTES]) const {
  if (!_membership.valid || !from || memcmp(from, _engine.mac(), 6) == 0) return false;
  if (_incompatible.present && memcmp(_incompatible.mac, from, 6) == 0) return false;
  if (!rosterAllowsAddress(from)) return false;
  derivePairKey(_membership.key, _engine.mac(), from, out);
  return true;
}

void ProjectDiscovery::tick(uint32_t nowMs, uint8_t channel) {
  if (!_membership.valid || !_session.attached() || complete()) return;
  if (static_cast<int32_t>(nowMs - _nextBroadcastMs) < 0) return;
  uint8_t nonce[8];
  for (int i = 0; i < 8; i += 4) {
    const uint32_t r = _random ? _random() : (nowMs * 2654435761u + uint32_t(i));
    memcpy(nonce + i, &r, 4);
  }
  uint8_t body[MAX_BODY];
  const size_t n = encode(_membership, channel, nonce, body, sizeof body);
  if (!n) return;
  if (_session.send(BROADCAST_ADDRESS, Type::Discover, body, n)) {
    ++_broadcasts;
    _nextBroadcastMs = nowMs + DISCOVER_INTERVAL_MS;   // a refused send (link not ready) is retried next tick
  }
}

void ProjectDiscovery::onDiscover(const uint8_t from[6], const uint8_t *body, size_t len, uint32_t nowMs) {
  if (!_membership.valid) return;
  DiscoverMessage d;
  if (!decode(body, len, d) || memcmp(d.id, _membership.id, 6) != 0 || memcmp(from, _engine.mac(), 6) == 0) { ++_rejected; return; }
  const SyncPeer *peer = _engine.peerFor(from);
  if (d.rev != _membership.rev || d.contractHash != _membership.contractHash) {
    _incompatible.present = true;
    memcpy(_incompatible.mac, from, 6);
    _incompatible.rev = d.rev;
    _incompatible.contractHash = d.contractHash;
    strncpy(_incompatible.role, d.role, PEER_ID_CAP - 1);
    _incompatible.role[PEER_ID_CAP - 1] = 0;
    _incompatible.seenMs = nowMs;
    if (peer) _engine.unpair(from, nowMs);   // two revisions of one project never operate together
    return;
  }
  if (!rosterAllows(from, d.role)) { ++_rosterRejected; return; }   // a member claiming a seat that is not its own
  if (_incompatible.present && memcmp(_incompatible.mac, from, 6) == 0) _incompatible.present = false;   // compatible again
  _directory.bindRole(from, d.role);
  if (peer && peer->confirmed) return;        // already paired: nothing to do
  if (!peer) ++_discovered;
  if (memcmp(_engine.mac(), from, 6) > 0) return;   // the higher address accepts the lower one's PAIR_REQ (SyncSession, pairKeyFor)
  uint8_t key[KEY_BYTES];
  derivePairKey(_membership.key, _engine.mac(), from, key);
  _engine.pairWith(from, key, d.channel, nowMs);    // the lower address requests
}

}  // namespace syncproto
}  // namespace atech
