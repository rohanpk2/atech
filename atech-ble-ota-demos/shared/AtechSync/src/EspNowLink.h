// EspNowLink.h: the ESP-NOW implementation of SyncLink. It owns everything about the radio that
// the sync layer used to do itself: starting ESP-NOW once the Wi-Fi driver is up (retried from
// service(), with the LAN module's radio hold keeping the driver started on a board without Wi-Fi
// credentials), the receive and send-status callbacks (they only copy into a queue on the Wi-Fi
// task; service() hands the frames to the sink on the caller's task), the unencrypted peer entries
// (frames are sealed above the link layer), and the channel policy: follow the peer's channel while
// the radio is free, hop 1..13 while a confirmed peer stays silent, never move while the station is
// joined or the hotspot is up. One instance per board (the driver is a singleton).
#pragma once

#include "SyncLink.h"
#include "SyncTypes.h"

#include <Arduino.h>
#include <esp_now.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

class AtechWifiLan;

class EspNowLink : public atech::syncproto::SyncLink {
public:
  explicit EspNowLink(AtechWifiLan *lan);
  ~EspNowLink() override;
  EspNowLink(const EspNowLink &) = delete;
  EspNowLink &operator=(const EspNowLink &) = delete;

  const char *name() const override { return "espnow"; }
  bool begin(atech::syncproto::SyncLinkSink &sink, uint32_t nowMs) override;
  void service(uint32_t nowMs, const atech::syncproto::LinkPeerHint &peer) override;
  bool ready() const override { return _ready; }
  bool send(const uint8_t to[6], const uint8_t *frame, size_t len) override;
  void addPeer(const uint8_t address[6]) override;
  void removePeer(const uint8_t address[6]) override;
  size_t maxFrame() const override { return atech::syncproto::MAX_FRAME; }
  void localAddress(uint8_t out[6]) const override;
  atech::syncproto::LinkStatus status() const override;
  size_t diagnostics(char *out, size_t cap) const override;
  void end() override;

  // Moves the station to another channel (1..13) and tells the sync layer the link changed.
  void setChannel(uint8_t target);

  // Wi-Fi task callbacks: copy into the queue and return.
  static void onEspNowReceive(const esp_now_recv_info_t *info, const uint8_t *data, int len);
  static void onEspNowSent(const esp_now_send_info_t *info, esp_now_send_status_t status);

private:
  struct RxItem {
    uint8_t kind;          // 0 frame, 1 send status
    uint8_t mac[6];
    uint8_t status;
    uint8_t len;
    uint8_t data[atech::syncproto::MAX_FRAME];
  };

  void ensureEspNow(uint32_t nowMs);
  void channelPolicy(uint32_t nowMs, const atech::syncproto::LinkPeerHint &peer);
  void addDriverPeer(const uint8_t address[6]);

  AtechWifiLan *_lan;
  atech::syncproto::SyncLinkSink *_sink;
  QueueHandle_t _rxQueue;
  uint8_t _mac[6];
  bool _ready;
  uint32_t _nextAttemptMs;
  uint32_t _nextPolicyMs;
  uint32_t _lastNowMs;
  uint8_t _channel;
  bool _channelMismatch;
  bool _staConnected;
  uint32_t _lastHopMs;
  uint8_t _hopChannel;
  uint32_t _sendFailures;
  uint32_t _rxOverflows;
  // Addresses the sync layer wants reachable, re-added to the driver after every (re)initialization.
  uint8_t _peers[atech::syncproto::MAX_PEERS][6];
  bool _peerUsed[atech::syncproto::MAX_PEERS];
};
