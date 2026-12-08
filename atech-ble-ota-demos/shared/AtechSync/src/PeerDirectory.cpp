// PeerDirectory.cpp: see PeerDirectory.h.
#include "PeerDirectory.h"

#include <stdio.h>
#include <string.h>

namespace atech {
namespace syncproto {

namespace {
constexpr char PREFIX[] = "ATECH-";
constexpr size_t PREFIX_LEN = sizeof(PREFIX) - 1;

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
}  // namespace

PeerDirectory::PeerDirectory() { memset(_bindings, 0, sizeof _bindings); }

void PeerDirectory::defaultId(const uint8_t addr[6], char out[PEER_ID_CAP]) {
  snprintf(out, PEER_ID_CAP, "ATECH-%02X%02X%02X%02X%02X%02X", addr[0], addr[1], addr[2], addr[3], addr[4], addr[5]);
}

bool PeerDirectory::parseDefaultId(const char *id, uint8_t out[6]) {
  if (!id || strncmp(id, PREFIX, PREFIX_LEN) != 0 || strlen(id) != PREFIX_LEN + 12) return false;
  for (size_t i = 0; i < 6; ++i) {
    const int hi = hexValue(id[PREFIX_LEN + 2 * i]), lo = hexValue(id[PREFIX_LEN + 2 * i + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = uint8_t(hi * 16 + lo);
  }
  return true;
}

int PeerDirectory::indexOf(const uint8_t addr[6]) const {
  for (size_t i = 0; i < PEER_DIRECTORY_SLOTS; ++i) {
    if (_bindings[i].used && memcmp(_bindings[i].addr, addr, 6) == 0) return int(i);
  }
  return -1;
}

int PeerDirectory::slotFor(const uint8_t addr[6]) {
  int index = indexOf(addr);
  if (index >= 0) return index;
  for (size_t i = 0; i < PEER_DIRECTORY_SLOTS; ++i) {
    if (!_bindings[i].used) return int(i);
  }
  return -1;
}

bool PeerDirectory::bind(const char *id, const uint8_t addr[6]) {
  if (!id || !addr) return false;
  const size_t length = strlen(id);
  if (length == 0 || length >= PEER_ID_CAP) return false;
  const int index = slotFor(addr);
  if (index < 0) return false;
  Binding &binding = _bindings[index];
  binding.used = true;
  memcpy(binding.addr, addr, 6);
  memcpy(binding.id, id, length + 1);
  return true;
}

bool PeerDirectory::bindRole(const uint8_t addr[6], const char *role) {
  if (!role || !addr) return false;
  const size_t length = strlen(role);
  if (length == 0 || length >= PEER_ID_CAP) return false;
  const int index = slotFor(addr);
  if (index < 0) return false;
  Binding &binding = _bindings[index];
  binding.used = true;
  memcpy(binding.addr, addr, 6);
  memcpy(binding.role, role, length + 1);
  return true;
}

const char *PeerDirectory::roleFor(const uint8_t addr[6]) const {
  const int index = indexOf(addr);
  return index >= 0 ? _bindings[index].role : "";
}

void PeerDirectory::unbind(const uint8_t addr[6]) {
  const int index = indexOf(addr);
  if (index >= 0) memset(&_bindings[index], 0, sizeof(Binding));
}

const char *PeerDirectory::idFor(const uint8_t addr[6], char out[PEER_ID_CAP]) const {
  const int index = indexOf(addr);
  if (index >= 0 && _bindings[index].id[0]) memcpy(out, _bindings[index].id, PEER_ID_CAP);
  else defaultId(addr, out);
  return out;
}

bool PeerDirectory::addressFor(const char *id, uint8_t out[6]) const {
  if (!id) return false;
  for (size_t i = 0; i < PEER_DIRECTORY_SLOTS; ++i) {
    if (_bindings[i].used && _bindings[i].id[0] && strcmp(_bindings[i].id, id) == 0) { memcpy(out, _bindings[i].addr, 6); return true; }
  }
  return parseDefaultId(id, out);
}

size_t PeerDirectory::boundCount() const {
  size_t count = 0;
  for (size_t i = 0; i < PEER_DIRECTORY_SLOTS; ++i) if (_bindings[i].used) ++count;
  return count;
}

}  // namespace syncproto
}  // namespace atech
