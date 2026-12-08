// WifiLink.cpp: see WifiLink.h.
#include "WifiLink.h"

#include <AtechWifiLan.h>
#include <esp_mac.h>
#include <string.h>

namespace {

uint32_t toHost(const IPAddress &ip) {
  return (uint32_t(ip[0]) << 24) | (uint32_t(ip[1]) << 16) | (uint32_t(ip[2]) << 8) | uint32_t(ip[3]);
}

IPAddress fromHost(uint32_t ip) {
  return IPAddress(uint8_t(ip >> 24), uint8_t(ip >> 16), uint8_t(ip >> 8), uint8_t(ip));
}

}  // namespace

bool ArduinoDatagramSocket::open(uint16_t port) {
  if (_open) return true;
  if (!networkUp()) return false;
  _open = _udp.begin(port) == 1;
  return _open;
}

void ArduinoDatagramSocket::close() {
  if (_open) _udp.stop();
  _open = false;
}

bool ArduinoDatagramSocket::networkUp() const {
  return _lan ? _lan->isConnected() : WiFi.status() == WL_CONNECTED;
}

uint32_t ArduinoDatagramSocket::localIp() const { return networkUp() ? toHost(WiFi.localIP()) : 0; }

uint32_t ArduinoDatagramSocket::broadcastIp() const {
  if (!networkUp()) return 0;
  return toHost(WiFi.localIP()) | ~toHost(WiFi.subnetMask());
}

bool ArduinoDatagramSocket::send(uint32_t ip, uint16_t port, const uint8_t *data, size_t len) {
  if (!_open) return false;
  if (!_udp.beginPacket(fromHost(ip), port)) return false;
  if (_udp.write(data, len) != len) { _udp.endPacket(); return false; }
  return _udp.endPacket() == 1;
}

atech::syncproto::Receive ArduinoDatagramSocket::receive(uint32_t &ip, uint16_t &port, uint8_t *out, size_t cap, size_t &len) {
  using atech::syncproto::Receive;
  if (!_open) return Receive::None;
  const int size = _udp.parsePacket();
  if (size <= 0) return Receive::None;
  if (size_t(size) > cap) { _udp.clear(); return Receive::Discarded; }   // not one of ours: too large for any envelope (clear() drops the packet)
  const int got = _udp.read(out, size);
  if (got <= 0) return Receive::Discarded;
  len = size_t(got);
  ip = toHost(_udp.remoteIP());
  port = _udp.remotePort();
  return Receive::Datagram;
}

const uint8_t *WifiLink::stationMac() {
  static uint8_t mac[6] = {0, 0, 0, 0, 0, 0};
  static bool read = false;
  if (!read) { esp_read_mac(mac, ESP_MAC_WIFI_STA); read = true; }
  return mac;
}

WifiLink::WifiLink(AtechWifiLan *lan, bool (*otaBusy)())
    : UdpLink(_socket, stationMac()), _socket(lan), _lan(lan), _otaBusy(otaBusy) {}

bool WifiLink::send(const uint8_t to[6], const uint8_t *frame, size_t len) {
  // Quiet while an update owns the board: the LAN upload and the cloud agent share the station link.
  if (_otaBusy && _otaBusy()) return false;
  if (_lan && _lan->isTransferring()) return false;
  return UdpLink::send(to, frame, len);
}
