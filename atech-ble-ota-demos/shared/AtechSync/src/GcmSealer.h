// GcmSealer.h: the ESP32 FrameSealer. AES-128-GCM (mbedtls) under the 16-byte pairing key, the
// 17-byte frame header as additional data, and a 12-byte IV made of 4 random bytes drawn once per
// boot plus an 8-byte counter, so no IV repeats under one key within a boot and two boots differ
// in the salt. ESP-NOW's own LMK encryption is deliberately not used (see BOARD_SYNC.md).
#pragma once

#include "SyncFrame.h"

#include <mbedtls/gcm.h>

class GcmSealer : public atech::syncproto::FrameSealer {
public:
  GcmSealer();
  ~GcmSealer() override;
  GcmSealer(const GcmSealer &) = delete;
  GcmSealer &operator=(const GcmSealer &) = delete;

  bool begin();   // initializes the cipher context and draws the IV salt
  bool ready() const { return _ready; }

  bool seal(const uint8_t key[atech::syncproto::KEY_BYTES], atech::syncproto::Type type, const uint8_t *body, size_t len,
            uint8_t *frame, size_t cap, size_t &frameLen) override;
  bool unseal(const uint8_t key[atech::syncproto::KEY_BYTES], const uint8_t *frame, size_t frameLen,
              uint8_t *body, size_t &bodyLen) override;

private:
  mbedtls_gcm_context _gcm;
  bool _ready;
  uint8_t _ivSalt[4];
  uint64_t _ivCounter;
};
