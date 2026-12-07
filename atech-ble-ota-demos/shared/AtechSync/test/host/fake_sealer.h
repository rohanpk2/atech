// fake_sealer.h: a host-side FrameSealer for the AtechSync tests. It produces frames with the real
// 17-byte header, a body XOR-ed with the key and a 16-byte FNV-1a tag over key, header and body, so
// a wrong key, a flipped ciphertext byte or a changed header byte fail exactly like AES-GCM would.
// It proves nothing about confidentiality; the ESP32 build uses GcmSealer (mbedtls).
#pragma once

#include "SyncFrame.h"

#include <cstring>

struct FakeSealer : public atech::syncproto::FrameSealer {
  uint64_t counter = 0;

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
      out[i] = uint8_t(hash & 0xff);
    }
  }

  bool seal(const uint8_t key[atech::syncproto::KEY_BYTES], atech::syncproto::Type type, const uint8_t *body, size_t len,
            uint8_t *frame, size_t cap, size_t &frameLen) override {
    using namespace atech::syncproto;
    if (len > MAX_BODY || cap < HEADER + len + TAG) return false;
    uint8_t iv[IV_BYTES] = {};
    ++counter;
    std::memcpy(iv, &counter, sizeof counter);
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
