// fake_sealer.h: a host-side FrameSealer for the AtechSync tests. It produces frames with the real
// 17-byte header, a body XOR-ed with the key and a 16-byte FNV-1a tag over key, header and body, so
// a wrong key, a flipped ciphertext byte or a changed header byte fail exactly like AES-GCM would.
// It proves nothing about confidentiality; the ESP32 build uses GcmSealer (mbedtls).
#pragma once

#include "SyncFrame.h"

#include <cstring>

struct FakeSealer : public atech::syncproto::FrameSealer {
  // The same IV layout as GcmSealer: a per-boot salt followed by a little-endian counter, so the
  // session's replay guard is exercised on the host.
  uint8_t salt[4] = {0xFA, 0xCE, 0x00, 0x01};
  uint64_t counter = 0;

  void reboot() { salt[3]++; counter = 0; }   // a new boot epoch: new salt, counter restarts

  static uint32_t fnv(uint32_t hash, const uint8_t *data, size_t length) {
    for (size_t i = 0; i < length; ++i) { hash ^= data[i]; hash *= 16777619u; }
    return hash;
  }

  static void tag(const uint8_t key[atech::syncproto::KEY_BYTES], const uint8_t *frame, size_t bodyLen,
                  uint8_t out[atech::syncproto::TAG]) {
    using namespace atech::syncproto;
    uint32_t hash = 2166136261u;
    hash = fnv(hash, key, KEY_BYTES);
    hash = fnv(hash, frame, HEADER + bodyLen);
    for (size_t i = 0; i < TAG; ++i) {
      const uint8_t salt = uint8_t(i);
      hash = fnv(hash, &salt, 1);
      // FNV's low byte depends only on the low byte of its state; fold the whole word into each tag
      // byte so a key that differs anywhere changes the tag (a murmur3 finalizer).
      uint32_t mixed = hash;
      mixed ^= mixed >> 16; mixed *= 0x85ebca6bu; mixed ^= mixed >> 13; mixed *= 0xc2b2ae35u; mixed ^= mixed >> 16;
      out[i] = uint8_t(mixed);
    }
  }

  bool seal(const uint8_t key[atech::syncproto::KEY_BYTES], atech::syncproto::Type type, const uint8_t *body, size_t len,
            uint8_t *frame, size_t cap, size_t &frameLen) override {
    using namespace atech::syncproto;
    if (len > MAX_BODY || cap < HEADER + len + TAG) return false;
    uint8_t iv[IV_BYTES];
    std::memcpy(iv, salt, 4);
    ++counter;
    for (int i = 0; i < 8; ++i) iv[4 + i] = uint8_t(counter >> (8 * i));
    writeFrameHeader(frame, type, 0, iv);
    for (size_t i = 0; i < len; ++i) frame[HEADER + i] = uint8_t(body[i] ^ key[i % KEY_BYTES]);
    tag(key, frame, len, frame + HEADER + len);
    frameLen = HEADER + len + TAG;
    return true;
  }

  bool unseal(const uint8_t key[atech::syncproto::KEY_BYTES], const uint8_t *frame, size_t frameLen, uint8_t *body,
              size_t &bodyLen) override {
    using namespace atech::syncproto;
    if (frameLen < HEADER + TAG || frameLen > MAX_FRAME) return false;
    const size_t len = frameLen - HEADER - TAG;
    uint8_t expected[TAG];
    tag(key, frame, len, expected);
    if (std::memcmp(expected, frame + HEADER + len, TAG) != 0) return false;
    for (size_t i = 0; i < len; ++i) body[i] = uint8_t(frame[HEADER + i] ^ key[i % KEY_BYTES]);
    bodyLen = len;
    return true;
  }
};
