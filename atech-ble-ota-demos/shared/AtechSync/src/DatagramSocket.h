// DatagramSocket.h: the one thing UdpLink needs from a platform: an IPv4 UDP socket on the station
// interface. The ESP32 implementation wraps WiFiUDP (WifiLink.cpp); the host tests use an in-process
// network (test/host/fake_network.h). Addresses are IPv4 in host order; nothing here knows Wi-Fi modes,
// credentials or anything else the station owner (AtechWifiLan) decides.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace atech {
namespace syncproto {

class DatagramSocket {
public:
  virtual ~DatagramSocket() {}
  virtual bool open(uint16_t port) = 0;
  virtual void close() = 0;
  virtual bool isOpen() const = 0;
  virtual bool networkUp() const = 0;        // the station is joined and has an address
  virtual uint32_t localIp() const = 0;      // 0 when the network is down
  virtual uint32_t broadcastIp() const = 0;  // the subnet broadcast address
  virtual bool send(uint32_t ip, uint16_t port, const uint8_t *data, size_t len) = 0;
  // Non-blocking: one waiting datagram, false when none (or when it does not fit cap).
  virtual bool receive(uint32_t &ip, uint16_t &port, uint8_t *out, size_t cap, size_t &len) = 0;
};

}  // namespace syncproto
}  // namespace atech
