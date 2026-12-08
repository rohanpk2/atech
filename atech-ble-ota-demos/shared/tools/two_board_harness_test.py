#!/usr/bin/env python3
"""Unit tests for the two-board hardware harness: the step logic runs against two scripted boards
that answer the serial console the way BOARD_SYNC.md section 7 says real boards do, so the harness
itself is proven before any hardware is attached. Run: python3 -I shared/tools/two_board_harness_test.py
"""
import json
import os
import re
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import two_board_harness as h  # noqa: E402

ID_A = "ATECH-A1B2C3D4E5F6"
ID_B = "ATECH-A1B2C3D4E5F7"
CODE = "ATSYNC1-A1B2C3D4E5F6-01-" + "ab" * 16


class ScriptedPair:
    """Two boards on one imaginary radio. `quirks` switches misbehaviours on for the failure tests."""

    def __init__(self, quirks=()):
        self.quirks = set(quirks)
        self.a = h.ScriptedBoard("A", self.on_command)
        self.b = h.ScriptedBoard("B", self.on_command)
        self.a.board_id, self.b.board_id = ID_A, ID_B
        self.peer = {self.a: self.b, self.b: self.a}
        self.paired = False
        self.state = {}
        self.stats = {"authFailures": 0, "unknownSenders": 1 if "pre-run-noise" in self.quirks else 0, "rxOverflows": 0,
                      "dropped": 1 if "pre-run-noise" in self.quirks else 0}
        self.status_calls = 0
        if "same-board" in self.quirks:
            self.b.board_id = ID_A
        for board in (self.a, self.b):
            board.on_reset = (lambda b=board: self.reset(b))
            board.emit("[sync] not paired; 0 state key(s) restored. Serial: \"sync code\" here, then \"sync pair <code>\" on the other board")
            board.emit("[sync] ESP-NOW ready on %s, channel 1" % board.board_id)

    def status_json(self, board):
        return json.dumps({
            "sync": 1, "id": board.board_id, "channel": 1, "radio": True, "paired": self.paired, "connected": self.paired,
            "peer": self.peer[board].board_id if self.paired else "", "state": {k: {"v": v} for k, v in self.state.items()},
            "queued": 0, "stats": dict(self.stats),
        }, separators=(",", ":"))

    def set_value(self, board, key, value):
        self.state[key] = value
        board.emit("[app] %s = %s (set here, revision 1 by %s)" % (key, value, board.board_id))
        if self.paired and "silent-peer" not in self.quirks:
            self.peer[board].emit("[app] %s = %s (from the other board, revision 1 by %s)" % (key, value, board.board_id))

    def on_command(self, board, line):
        other = self.peer[board]
        if line == "sync status":
            self.status_calls += 1
            if "slow-boot" in self.quirks and self.status_calls <= 2:
                return                                   # still booting: the console swallows the command
            board.emit(self.status_json(board))
        elif line == "sync unpair":
            self.paired = False
            board.emit("[sync] unpaired")
            board.emit("[sync] ok")
        elif line == "sync code":
            board.emit("[sync] pairing code issued; valid for 10 minutes: %s" % CODE)
            board.emit("[sync] on the other board type: sync pair %s" % CODE)
        elif line.startswith("sync pair "):
            board.emit("[sync] pairing with %s (channel 1); waiting for its answer" % other.board_id)
            board.emit("[sync] ok")
            if "never-connects" not in self.quirks:
                self.paired = True
                other.emit("[sync] peer %s: none -> connected" % board.board_id)
                board.emit("[sync] peer %s: pairing -> connected" % other.board_id)
        elif line.startswith("sync set "):
            _, _, key, value = line.split(" ", 3)
            self.set_value(board, key, value)
        elif line.startswith("sync toggle "):
            key = line.split(" ", 2)[2]
            if "burst-drops" in self.quirks:
                self.stats["dropped"] += 1
            self.set_value(board, key, "false" if self.state.get(key) == "true" else "true")
        elif line.startswith("sync get "):
            key = line.split(" ", 2)[2]
            value = self.state.get(key)
            board.emit("[sync] %s = %s (bool, revision 1 by %s)" % (key, value, board.board_id) if value is not None
                       else "[sync] %s is not set" % key)
        else:
            board.emit("[sync] unknown command")

    def reset(self, board):
        other = self.peer[board]
        other.emit("[sync] peer %s: connected -> offline" % board.board_id)
        board.emit("[sync] paired with %s (confirmed, channel 1), %d state key(s) restored" % (other.board_id, len(self.state)))
        board.emit("[sync] ESP-NOW ready on %s, channel 1" % board.board_id)
        other.emit("[sync] peer %s: offline -> connected" % board.board_id)


FAST = {"settle_s": 0.0, "pair_timeout_s": 0.2, "latency_timeout_s": 0.2, "status_timeout_s": 0.2,
        "offline_timeout_s": 0.2, "reconnect_timeout_s": 0.2}


class HarnessTest(unittest.TestCase):
    def test_every_step_passes_on_a_conforming_pair(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=FAST)
        self.assertEqual(report["kind"], "hardware")
        self.assertEqual(report["boards"], {"A": ID_A, "B": ID_B})
        names = [s["name"] for s in report["steps"]]
        self.assertEqual(names, ["banner", "unpair-both", "code-on-A", "pair-on-B", "status-paired", "set-from-A", "toggle-from-B",
                                 "rapid-10-toggles", "counters-clean", "reboot-B"])
        failed = [s for s in report["steps"] if not s["ok"]]
        self.assertEqual(failed, [], failed)
        self.assertEqual(report["failed"], 0)
        self.assertEqual(report["passed"], 10)
        self.assertEqual(report["skipped"], 0)
        self.assertEqual(report["code"], CODE)
        set_step = next(s for s in report["steps"] if s["name"] == "set-from-A")
        self.assertIn("latencyMs", set_step)
        self.assertTrue(all(isinstance(s["ms"], (int, float)) for s in report["steps"]))

    def test_skip_reboot_leaves_nine_steps(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        self.assertEqual(len(report["steps"]), 9)
        self.assertEqual(report["failed"], 0)

    def test_pairing_failure_skips_the_later_steps(self):
        pair = ScriptedPair(quirks={"never-connects"})
        report = h.run_steps(pair.a, pair.b, options=FAST)
        by_name = {s["name"]: s for s in report["steps"]}
        self.assertFalse(by_name["pair-on-B"]["ok"])
        self.assertIn("connected", by_name["pair-on-B"]["detail"])
        self.assertTrue(by_name["set-from-A"]["skipped"])
        self.assertEqual(by_name["set-from-A"]["detail"], "skipped: pair-on-B failed")
        self.assertEqual(report["failed"], 1)
        self.assertEqual(report["skipped"], 6)
        self.assertEqual(report["passed"], 3)

    def test_a_silent_peer_fails_the_latency_step_with_the_timeout_in_the_detail(self):
        pair = ScriptedPair(quirks={"silent-peer"})
        report = h.run_steps(pair.a, pair.b, options=FAST)
        step = next(s for s in report["steps"] if s["name"] == "set-from-A")
        self.assertFalse(step["ok"])
        self.assertIn("from the other board", step["detail"])

    def test_parse_code_and_status(self):
        self.assertEqual(h.parse_code("[sync] pairing code issued; valid for 10 minutes: " + CODE), CODE)
        self.assertIsNone(h.parse_code("[sync] error: Busy"))
        status = h.parse_status('{"sync":1,"id":"%s","paired":true,"stats":{"dropped":0}} trailing' % ID_A)
        self.assertEqual(status["id"], ID_A)
        self.assertIsNone(h.parse_status("not json"))

    def test_find_ports_with_no_matching_globs_is_empty(self):
        self.assertEqual(h.find_ports(["/nonexistent-path-for-the-test/*"]), [])

    def test_main_without_two_boards_writes_a_skipped_report_and_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--report-dir", tmp], port_finder=lambda: [])
            self.assertEqual(code, 2)
            runs = os.listdir(tmp)
            self.assertEqual(len(runs), 1)
            with open(os.path.join(tmp, runs[0], "report.json")) as f:
                report = json.load(f)
            self.assertEqual(report["kind"], "hardware")
            self.assertTrue(report["skipped"])
            self.assertIn("two boards", report["reason"])
            self.assertTrue(os.path.exists(os.path.join(tmp, runs[0], "report.md")))

    def test_report_writer_produces_markdown_with_one_row_per_step(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        with tempfile.TemporaryDirectory() as tmp:
            run_dir = h.write_report(report, tmp, boards=(pair.a, pair.b))
            with open(os.path.join(run_dir, "report.md")) as f:
                md = f.read()
            self.assertIn("| pair-on-B |", md)
            self.assertIn("hardware", md.lower())
            self.assertTrue(os.path.exists(os.path.join(run_dir, "serial-A.log")))
            with open(os.path.join(run_dir, "serial-A.log")) as f:
                self.assertIn("sync code", f.read())
            self.assertRegex(os.path.basename(run_dir), r"^\d{8}T\d{6}Z$")

    def test_list_option_prints_candidates_and_exits_0(self):
        code = h.main(["--list"], port_finder=lambda: ["/dev/cu.usbmodem1", "/dev/cu.usbmodem2"])
        self.assertEqual(code, 0)



class FakeSerialModule:
    """A stand-in for pyserial: records how the port was opened and what the harness did to the lines."""

    class Serial:
        instances = []

        def __init__(self, port=None, baudrate=115200, timeout=None, **kwargs):
            self.port, self.baudrate, self.timeout = port, baudrate, timeout
            self.kwargs = kwargs
            self.dtr, self.rts = True, True          # pyserial asserts both by default
            self.opened = []                           # (dtr, rts) at each open()
            self.writes = []
            self.is_open = False
            self.closed = 0
            FakeSerialModule.Serial.instances.append(self)
            if port is not None:
                self.open()

        def open(self):
            self.opened.append((self.dtr, self.rts))
            self.is_open = True

        def close(self):
            self.is_open = False
            self.closed += 1

        def read(self, n):
            import time as _t
            _t.sleep(0.01)
            return b""

        def write(self, data):
            self.writes.append(data)

        def flush(self):
            pass


class SerialBoardTest(unittest.TestCase):
    def setUp(self):
        FakeSerialModule.Serial.instances = []

    def test_opening_a_port_does_not_reset_the_board(self):
        board = h.SerialBoard("A", "/dev/cu.usbserial-1", serial_module=FakeSerialModule)
        try:
            port = FakeSerialModule.Serial.instances[0]
            self.assertEqual(port.opened, [(False, False)], "DTR and RTS must be low before the port opens, or the UART bridge resets the board")
            self.assertEqual(port.port, "/dev/cu.usbserial-1")
        finally:
            board.close()

    def test_reset_reopens_the_port_and_keeps_reading(self):
        board = h.SerialBoard("B", "/dev/cu.usbserial-2", serial_module=FakeSerialModule, reopen_timeout_s=0.5)
        try:
            board.reset()
            port = FakeSerialModule.Serial.instances[0]
            self.assertGreaterEqual(port.closed, 1, "the port is closed around the reset")
            self.assertGreaterEqual(len(FakeSerialModule.Serial.instances), 2, "a fresh port object is opened after the reset")
            self.assertTrue(board.reader_alive(), "the reader thread is running again after the reset")
            board.write_line("sync status")
            self.assertIn(b"sync status\n", FakeSerialModule.Serial.instances[-1].writes)
        finally:
            board.close()


class RobustnessTest(unittest.TestCase):
    def test_banner_retries_while_a_board_is_still_booting(self):
        pair = ScriptedPair(quirks={"slow-boot"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, boot_timeout_s=1.0, skip_reboot=True))
        banner = report["steps"][0]
        self.assertTrue(banner["ok"], banner["detail"])
        self.assertEqual(report["failed"], 0)

    def test_banner_fails_fast_when_both_ports_are_the_same_board(self):
        pair = ScriptedPair(quirks={"same-board"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        banner = report["steps"][0]
        self.assertFalse(banner["ok"])
        self.assertIn("same board", banner["detail"])
        self.assertEqual(report["passed"], 0)

    def test_counters_are_judged_as_deltas_since_pairing(self):
        pair = ScriptedPair(quirks={"pre-run-noise"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        counters = next(s for s in report["steps"] if s["name"] == "counters-clean")
        self.assertTrue(counters["ok"], counters["detail"])
        burst = next(s for s in report["steps"] if s["name"] == "rapid-10-toggles")
        self.assertTrue(burst["ok"], burst["detail"])

    def test_drops_during_the_burst_fail_the_burst_step(self):
        pair = ScriptedPair(quirks={"burst-drops"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        burst = next(s for s in report["steps"] if s["name"] == "rapid-10-toggles")
        self.assertFalse(burst["ok"])
        self.assertIn("dropped", burst["detail"])

    def test_uart_bridge_ports_are_preferred_over_native_usb_ports(self):
        self.assertLess(h.PORT_GLOBS.index("/dev/cu.usbserial*"), h.PORT_GLOBS.index("/dev/cu.usbmodem*"))
        self.assertEqual(h.order_ports(["/dev/cu.usbmodem1", "/dev/cu.usbserial-2", "/dev/cu.wchusbserial3"]),
                         ["/dev/cu.usbserial-2", "/dev/cu.wchusbserial3", "/dev/cu.usbmodem1"])

    def test_main_skips_the_reboot_step_on_native_usb_ports_unless_forced(self):
        made = []

        def factory(name, port, baud):
            pair = made[0] if made else made.append(ScriptedPair()) or made[0]
            board = pair.a if name == "A" else pair.b
            board.port = port
            return board

        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", "/dev/cu.usbmodem1,/dev/cu.usbmodem2", "--report-dir", tmp, "--settle", "0"],
                          board_factory=factory)
            self.assertEqual(code, 0)
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
            self.assertNotIn("reboot-B", [s["name"] for s in report["steps"]])
            self.assertIn("usbmodem", report["notes"][0])
            made.clear()
            code = h.main(["--ports", "/dev/cu.usbmodem1,/dev/cu.usbmodem2", "--report-dir", tmp, "--settle", "0", "--force-reboot"],
                          board_factory=factory)
            self.assertEqual(code, 0)
            runs = sorted(os.listdir(tmp))
            with open(os.path.join(tmp, runs[-1], "report.json")) as f:
                report = json.load(f)
            self.assertIn("reboot-B", [s["name"] for s in report["steps"]])


if __name__ == "__main__":
    unittest.main(verbosity=1)
