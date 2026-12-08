// WifiLink.h: the ESP32 Wi-Fi LAN link: the portable UdpLink over a WiFiUDP socket on the station
// interface the board already has. It reads the station state from AtechWifiLan (joined, address,
// transferring) and from the Arduino WiFi object (address, netmask) and never changes any of it: no
// mode, no credentials, no hotspot, no ESP-NOW radio hold. While an OTA transfer owns the board it
// sends nothing (the engine is paused anyway) and keeps receiving.
#pragma once

#include "UdpLink.h"

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>

class AtechWifiLan;

class ArduinoDatagramSocket : public atech::syncproto::DatagramSocket {
public:
  explicit ArduinoDatagramSocket(AtechWifiLan *lan) : _lan(lan), _open(false) {}
  bool open(uint16_t port) override;
  void close() override;
  bool isOpen() const override { return _open; }
  bool networkUp() const override;
  uint32_t localIp() const override;
  uint32_t broadcastIp() const override;
  bool send(uint32_t ip, uint16_t port, const uint8_t *data, size_t len) override;
  atech::syncproto::Receive receive(uint32_t &ip, uint16_t &port, uint8_t *out, size_t cap, size_t &len) override;

private:
  AtechWifiLan *_lan;
  WiFiUDP _udp;
  bool _open;
};

class WifiLink : public atech::syncproto::UdpLink {
public:
  explicit WifiLink(AtechWifiLan *lan, bool (*otaBusy)() = nullptr);
  bool send(const uint8_t to[6], const uint8_t *frame, size_t len) override;

private:
  static const uint8_t *stationMac();
  ArduinoDatagramSocket _socket;
  AtechWifiLan *_lan;
  bool (*_otaBusy)();
};
