// SyncFrame.cpp: see SyncFrame.h.
#include "SyncFrame.h"

#include <string.h>

namespace atech {
namespace syncproto {

namespace {
bool validMessageType(uint8_t raw) {
  return raw >= static_cast<uint8_t>(Type::Hello) && raw <= static_cast<uint8_t>(Type::Discover);
}
}  // namespace

size_t writeFrameHeader(uint8_t *frame, Type type, uint8_t flags, const uint8_t iv[IV_BYTES]) {
  frame[0] = MAGIC0;
  frame[1] = MAGIC1;
  frame[2] = PROTOCOL;
  frame[3] = static_cast<uint8_t>(type);
  frame[4] = flags;
  memcpy(frame + 5, iv, IV_BYTES);
  return HEADER;
}

bool parseFrameHeader(const uint8_t *frame, size_t len, Type &type, size_t &bodyLen) {
  if (!frame || len < HEADER + TAG || len > MAX_FRAME) return false;
  if (frame[0] != MAGIC0 || frame[1] != MAGIC1 || frame[2] != PROTOCOL) return false;
  if (!validMessageType(frame[3])) return false;
  type = static_cast<Type>(frame[3]);
  bodyLen = len - HEADER - TAG;
  return true;
}

}  // namespace syncproto
}  // namespace atech
