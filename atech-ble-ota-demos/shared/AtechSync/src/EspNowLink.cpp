// EspNowLink.cpp: see EspNowLink.h.
#include "EspNowLink.h"

#include "PeerDirectory.h"

#include <AtechWifiLan.h>
#include <WiFi.h>
#include <esp_mac.h>
#include <esp_wifi.h>

#include <stdio.h>
#include <string.h>

using namespace atech::syncproto;

namespace {
constexpr size_t RX_QUEUE_DEPTH = 12;
constexpr uint32_t ESPNOW_RETRY_MS = 2000;
constexpr uint32_t POLICY_INTERVAL_MS = 250;

EspNowLink *g_link = nullptr;   // the driver has one set of callbacks; so does the board
}  // namespace

EspNowLink::EspNowLink(AtechWifiLan *lan)
    : _lan(lan), _sink(nullptr), _rxQueue(nullptr), _ready(false), _nextAttemptMs(0), _nextPolicyMs(0), _lastNowMs(0),
      _channel(0), _channelMismatch(false), _staConnected(false), _lastHopMs(0), _hopChannel(0), _sendFailures(0), _rxOverflows(0) {
  memset(_mac, 0, sizeof _mac);
  memset(_peers, 0, sizeof _peers);
  memset(_peerUsed, 0, sizeof _peerUsed);
}

EspNowLink::~EspNowLink() {
  end();
  if (g_link == this) g_link = nullptr;
  if (_rxQueue) vQueueDelete(_rxQueue);
}

bool EspNowLink::begin(SyncLinkSink &sink, uint32_t nowMs) {
  if (_sink) return true;
  _rxQueue = xQueueCreate(RX_QUEUE_DEPTH, sizeof(RxItem));
  if (!_rxQueue) return false;
  _sink = &sink;
  _lastNowMs = nowMs;
  esp_read_mac(_mac, ESP_MAC_WIFI_STA);
  // Keep the Wi-Fi driver started for ESP-NOW even on a board with no Wi-Fi credentials.
  if (_lan) _lan->setRadioHold(true); else WiFi.mode(WIFI_STA);
  g_link = this;
  return true;
}

void EspNowLink::localAddress(uint8_t out[6]) const { memcpy(out, _mac, 6); }

// Runs on the Wi-Fi task: copy the frame into the queue and return. The sync layer authenticates
// and parses it from service().
void EspNowLink::onEspNowReceive(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  EspNowLink *link = g_link;
  if (!link || !link->_rxQueue || !info || !info->src_addr || !data || len <= 0 || len > int(MAX_FRAME)) return;
  RxItem item;
  item.kind = 0;
  memcpy(item.mac, info->src_addr, 6);
  item.status = 0;
  item.len = uint8_t(len);
  memcpy(item.data, data, len);
  if (xQueueSend(link->_rxQueue, &item, 0) != pdTRUE) link->_rxOverflows++;
}

void EspNowLink::onEspNowSent(const esp_now_send_info_t *info, esp_now_send_status_t status) {
  EspNowLink *link = g_link;
  if (!link || !link->_rxQueue || !info || !info->des_addr || status == ESP_NOW_SEND_SUCCESS) return;
  RxItem item;
  item.kind = 1;
  memcpy(item.mac, info->des_addr, 6);
  item.status = 1;
  item.len = 0;
  xQueueSend(link->_rxQueue, &item, 0);
}

void EspNowLink::addDriverPeer(const uint8_t address[6]) {
  if (!_ready || esp_now_is_peer_exist(address)) return;
  esp_now_peer_info_t info = {};
  memcpy(info.peer_addr, address, 6);
  info.channel = 0;              // the channel the station is on right now
  info.ifidx = WIFI_IF_STA;
  info.encrypt = false;          // sealed above the link layer instead (GcmSealer)
  esp_now_add_peer(&info);
}

void EspNowLink::addPeer(const uint8_t address[6]) {
  int slot = -1;
  for (size_t i = 0; i < MAX_PEERS; ++i) {
    if (_peerUsed[i] && memcmp(_peers[i], address, 6) == 0) { slot = int(i); break; }
    if (slot < 0 && !_peerUsed[i]) slot = int(i);
  }
  if (slot >= 0) { _peerUsed[slot] = true; memcpy(_peers[slot], address, 6); }
  addDriverPeer(address);
}

void EspNowLink::removePeer(const uint8_t address[6]) {
  for (size_t i = 0; i < MAX_PEERS; ++i) {
    if (_peerUsed[i] && memcmp(_peers[i], address, 6) == 0) { _peerUsed[i] = false; memset(_peers[i], 0, 6); }
  }
  if (_ready && esp_now_is_peer_exist(address)) esp_now_del_peer(address);
}

void EspNowLink::ensureEspNow(uint32_t nowMs) {
  const wifi_mode_t mode = WiFi.getMode();
  if (mode == WIFI_OFF) {
    if (_ready) { _ready = false; Serial.println(F("[sync] Wi-Fi driver stopped; ESP-NOW paused")); }
    if (static_cast<int32_t>(nowMs - _nextAttemptMs) < 0) return;
    _nextAttemptMs = nowMs + ESPNOW_RETRY_MS;
    if (_lan) _lan->setRadioHold(true); else WiFi.mode(WIFI_STA);
    return;
  }
  if (_ready || static_cast<int32_t>(nowMs - _nextAttemptMs) < 0) return;
  _nextAttemptMs = nowMs + ESPNOW_RETRY_MS;
  const esp_err_t result = esp_now_init();
  if (result != ESP_OK) { Serial.printf("[sync] esp_now_init failed: %s\n", esp_err_to_name(result)); return; }
  esp_now_register_recv_cb(onEspNowReceive);
  esp_now_register_send_cb(onEspNowSent);
  _ready = true;
  for (size_t i = 0; i < MAX_PEERS; ++i) if (_peerUsed[i]) addDriverPeer(_peers[i]);
  char id[PEER_ID_CAP];
  PeerDirectory::defaultId(_mac, id);
  Serial.printf("[sync] ESP-NOW ready on %s, channel %u\n", id, _channel);
}

void EspNowLink::setChannel(uint8_t target) {
  if (target < 1 || target > 13 || target == _channel) return;
  if (esp_wifi_set_channel(target, WIFI_SECOND_CHAN_NONE) != ESP_OK) {
    esp_wifi_set_promiscuous(true);
    esp_wifi_set_channel(target, WIFI_SECOND_CHAN_NONE);
    esp_wifi_set_promiscuous(false);
  }
  _channel = target;
  if (_sink) _sink->onLinkChanged(_lastNowMs);   // the sync layer announces itself on the new channel at once
}

// ESP-NOW only works between boards on the same channel. While the station is joined or the hotspot
// is up the access point fixes the channel; a free board follows the channel its peer last named and
// hops 1..13 (HOP_DWELL_MS each) once a confirmed peer has been silent for HOP_AFTER_MS.
void EspNowLink::channelPolicy(uint32_t nowMs, const LinkPeerHint &peer) {
  uint8_t primary = 0;
  wifi_second_chan_t second = WIFI_SECOND_CHAN_NONE;
  if (esp_wifi_get_channel(&primary, &second) == ESP_OK && primary) _channel = primary;
  _staConnected = _lan ? _lan->isConnected() : WiFi.isConnected();
  const bool apActive = (WiFi.getMode() & WIFI_MODE_AP) != 0;
  const bool radioFree = !_staConnected && !apActive && _ready;
  _channelMismatch = peer.present && peer.channel && _channel && peer.channel != _channel && !radioFree;
  if (!radioFree || !peer.present) { _hopChannel = 0; return; }
  if (peer.connected) { _hopChannel = 0; return; }
  const uint32_t silentMs = peer.lastRxMs ? nowMs - peer.lastRxMs : HOP_AFTER_MS + 1;
  if (!peer.confirmed || silentMs < HOP_AFTER_MS) {
    if (peer.channel) setChannel(peer.channel);   // the channel the pairing code or the last HELLO named
    return;
  }
  if (nowMs - _lastHopMs < HOP_DWELL_MS) return;
  _hopChannel = _hopChannel ? uint8_t(_hopChannel % 13 + 1) : (peer.channel ? peer.channel : 1);
  _lastHopMs = nowMs;
  setChannel(_hopChannel);
}

void EspNowLink::service(uint32_t nowMs, const LinkPeerHint &peer) {
  if (!_sink) return;
  _lastNowMs = nowMs;
  ensureEspNow(nowMs);
  RxItem item;
  while (_rxQueue && xQueueReceive(_rxQueue, &item, 0) == pdTRUE) {
    if (item.kind == 0) _sink->onFrame(item.mac, item.data, item.len, nowMs);
    else _sink->onSendResult(item.mac, item.status == 0, nowMs);
  }
  if (static_cast<int32_t>(nowMs - _nextPolicyMs) >= 0) {
    _nextPolicyMs = nowMs + POLICY_INTERVAL_MS;
    channelPolicy(nowMs, peer);
  }
}

bool EspNowLink::send(const uint8_t to[6], const uint8_t *frame, size_t len) {
  if (!_ready || len > MAX_FRAME) return false;
  addDriverPeer(to);
  const esp_err_t result = esp_now_send(to, frame, len);
  if (result != ESP_OK) _sendFailures++;
  return result == ESP_OK;
}

LinkStatus EspNowLink::status() const {
  LinkStatus s = {};
  s.ready = _ready;
  s.channel = _channel;
  s.channelMismatch = _channelMismatch;
  s.networkConnected = _staConnected;
  s.sendFailures = _sendFailures;
  s.rxOverflows = _rxOverflows;
  return s;
}

size_t EspNowLink::diagnostics(char *out, size_t cap) const {
  const int n = snprintf(out, cap, "{\"kind\":\"espnow\",\"channel\":%u,\"channelMismatch\":%s,\"stationJoined\":%s,\"sendFailures\":%u,\"rxOverflows\":%u}",
                         unsigned(_channel), _channelMismatch ? "true" : "false", _staConnected ? "true" : "false",
                         unsigned(_sendFailures), unsigned(_rxOverflows));
  if (n < 0 || size_t(n) >= cap) { if (cap) out[0] = 0; return 0; }
  return size_t(n);
}

void EspNowLink::end() {
  if (_ready) {
    esp_now_unregister_recv_cb();
    esp_now_unregister_send_cb();
    esp_now_deinit();
  }
  _ready = false;
}
