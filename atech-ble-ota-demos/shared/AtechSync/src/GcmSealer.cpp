// GcmSealer.cpp: see GcmSealer.h.
#include "GcmSealer.h"

#include <esp_random.h>
#include <string.h>

using namespace atech::syncproto;

GcmSealer::GcmSealer() : _ready(false), _ivCounter(0) { memset(_ivSalt, 0, sizeof _ivSalt); }

GcmSealer::~GcmSealer() {
  if (_ready) mbedtls_gcm_free(&_gcm);
}

bool GcmSealer::begin() {
  if (_ready) return true;
  mbedtls_gcm_init(&_gcm);
  esp_fill_random(_ivSalt, sizeof _ivSalt);
  _ivCounter = 0;
  _ready = true;
  return true;
}

bool GcmSealer::seal(const uint8_t key[KEY_BYTES], Type type, const uint8_t *body, size_t len,
                     uint8_t *frame, size_t cap, size_t &frameLen) {
  if (!_ready || len > MAX_BODY || cap < HEADER + len + TAG) return false;
  uint8_t iv[IV_BYTES];
  memcpy(iv, _ivSalt, sizeof _ivSalt);
  ++_ivCounter;
  for (int i = 0; i < 8; ++i) iv[4 + i] = uint8_t(_ivCounter >> (8 * i));
  writeFrameHeader(frame, type, 0, iv);
  if (mbedtls_gcm_setkey(&_gcm, MBEDTLS_CIPHER_ID_AES, key, KEY_BYTES * 8) != 0) return false;
  if (mbedtls_gcm_crypt_and_tag(&_gcm, MBEDTLS_GCM_ENCRYPT, len, frame + 5, IV_BYTES, frame, HEADER, body, frame + HEADER, TAG,
                                frame + HEADER + len) != 0) {
    return false;
  }
  frameLen = HEADER + len + TAG;
  return true;
}

bool GcmSealer::unseal(const uint8_t key[KEY_BYTES], const uint8_t *frame, size_t frameLen, uint8_t *body, size_t &bodyLen) {
  if (!_ready || frameLen < HEADER + TAG || frameLen > MAX_FRAME) return false;
  const size_t len = frameLen - HEADER - TAG;
  if (mbedtls_gcm_setkey(&_gcm, MBEDTLS_CIPHER_ID_AES, key, KEY_BYTES * 8) != 0) return false;
  if (mbedtls_gcm_auth_decrypt(&_gcm, len, frame + 5, IV_BYTES, frame, HEADER, frame + HEADER + len, TAG, frame + HEADER, body) != 0) {
    return false;
  }
  bodyLen = len;
  return true;
}
