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
        self.state = {self.a: {}, self.b: {}}     # each board's own state table (one radio between them)
        self.wifi = {self.a: "wifi-both" in self.quirks, self.b: "wifi-both" in self.quirks or "wifi-on-B" in self.quirks}
        self.paused = {self.a: False, self.b: False}
        self.heap = {self.a: (210000, 190000), self.b: (205000, 185000)}
        self.sets = 0          # sets so far, for the lossy quirk (every fifth set is lost on the air)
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
            "sync": 1, "id": board.board_id, "channel": 1, "wifi": self.wifi[board], "radio": True, "paused": self.paused[board],
            "fw": "scripted demo1 build test-%s" % board.name, "heap": self.heap[board][0], "minHeap": self.heap[board][1],
            "link": {"kind": "ble", "connections": 1 if self.paired else 0, "mtu": 247} if "ble-link" in self.quirks else {"kind": "espnow", "channel": 1},
            "paired": self.paired, "connected": self.paired,
            "peer": self.peer[board].board_id if self.paired else "", "state": {k: {"v": v} for k, v in self.state[board].items()},
            "queued": 0, "stats": dict(self.stats),
        }, separators=(",", ":"))

    def set_value(self, board, key, value):
        # A generated application has no `[app] key = value` log lines: only `sync get` shows the state.
        logs = "generated-app" not in self.quirks
        self.state[board][key] = value
        if logs:
            board.emit("[app] %s = %s (set here, revision 1 by %s)" % (key, value, board.board_id))
        self.sets += 1
        if "lossy" in self.quirks and self.sets % 5 == 0:
            self.stats["dropped"] += 1       # the frame never made it, and the board gave up on it
            return
        if self.paired and "silent-peer" not in self.quirks:
            self.state[self.peer[board]][key] = value
            if logs:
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
            self.set_value(board, key, "false" if self.state[board].get(key) == "true" else "true")
        elif line.startswith("sync get "):
            key = line.split(" ", 2)[2]
            value = self.state[board].get(key)
            board.emit("[sync] %s = %s (bool, revision 1 by %s)" % (key, value, board.board_id) if value is not None
                       else "[sync] %s is not set" % key)
        else:
            board.emit("[sync] unknown command")

    def reset(self, board):
        other = self.peer[board]
        other.emit("[sync] peer %s: connected -> offline" % board.board_id)
        board.emit("[sync] paired with %s (confirmed, channel 1), %d state key(s) restored" % (other.board_id, len(self.state[board])))
        board.emit("[sync] ESP-NOW ready on %s, channel 1" % board.board_id)
        other.emit("[sync] peer %s: offline -> connected" % board.board_id)


class FakeBackendClient:
    """The backend's deploy call, scripted: starting a deployment makes A pause its sync (the OTA transfer),
    reboot (B sees it offline) and come back (B sees it connected), as a real board does."""

    def __init__(self, pair, response=None):
        self.pair = pair
        self.calls = []
        self.response = response if response is not None else {"id": "dep1", "transport": "lan"}

    def deploy(self, job_id, device_id):
        self.calls.append((job_id, device_id))
        pair = self.pair
        if "ota-never-pauses" in pair.quirks:
            return dict(self.response)
        pair.paused[pair.a] = True
        pair.b.emit("[sync] peer %s: connected -> offline" % ID_A)
        pair.a.emit("[sync] paired with %s (confirmed, channel 1), %d state key(s) restored" % (ID_B, len(pair.state[pair.a])))
        pair.a.emit("[sync] ESP-NOW ready on %s, channel 1" % ID_A)
        pair.b.emit("[sync] peer %s: offline -> connected" % ID_A)
        return dict(self.response)


def scripted_factory(made):
    """A main() board factory that hands out one ScriptedPair's boards."""
    def factory(name, port, baud):
        if not made:
            made.append(ScriptedPair())
        board = made[0].a if name == "A" else made[0].b
        board.port = port
        return board
    return factory


FAST = {"settle_s": 0.0, "pair_timeout_s": 0.2, "latency_timeout_s": 0.2, "status_timeout_s": 0.2,
        "offline_timeout_s": 0.2, "reconnect_timeout_s": 0.2}


class HarnessTest(unittest.TestCase):
    def test_every_step_passes_on_a_conforming_pair(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=FAST)
        self.assertEqual(report["kind"], "hardware")
        self.assertEqual(report["boards"], {"A": ID_A, "B": ID_B})
        names = [s["name"] for s in report["steps"]]
        self.assertEqual(names, ["banner", "network-profile", "link-kind", "unpair-both", "code-on-A", "pair-on-B", "status-paired", "set-from-A",
                                 "toggle-from-B", "rapid-10-toggles", "counters-clean", "reboot-B"])
        failed = [s for s in report["steps"] if not s["ok"]]
        self.assertEqual(failed, [], failed)
        self.assertEqual(report["failed"], 0)
        self.assertEqual(report["passed"], 12)
        self.assertEqual(report["firmware"], {"A": "scripted demo1 build test-A", "B": "scripted demo1 build test-B"})
        self.assertEqual(report["profile"], {"requested": "any", "wifi": {"A": False, "B": False}})
        self.assertIsNone(report["ota"])
        self.assertEqual(report["skipped"], 0)
        self.assertEqual(report["code"], CODE)
        set_step = next(s for s in report["steps"] if s["name"] == "set-from-A")
        self.assertIn("latencyMs", set_step)
        self.assertTrue(all(isinstance(s["ms"], (int, float)) for s in report["steps"]))

    def test_skip_reboot_leaves_eleven_steps(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        self.assertEqual(len(report["steps"]), 11)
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
        self.assertEqual(report["passed"], 5)   # banner, network-profile, link-kind, unpair-both, code-on-A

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



class ProfileTest(unittest.TestCase):
    def step(self, report):
        return next(s for s in report["steps"] if s["name"] == "network-profile")

    def test_link_ble_passes_when_both_boards_report_the_ble_link(self):
        pair = ScriptedPair(quirks={"ble-link"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, link="ble"))
        self.assertEqual(report["failed"], 0, [s for s in report["steps"] if not s["ok"]])
        self.assertEqual(report["link"], {"requested": "ble", "kind": {"A": "ble", "B": "ble"}})
        self.assertIn("link-kind", [s["name"] for s in report["steps"]])
        self.assertIn("Link: requested `ble`; kind A ble, B ble.", h.render_markdown(report))

    def test_link_ble_fails_naming_the_boards_on_another_kind(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, link="ble"))
        step = next(s for s in report["steps"] if s["name"] == "link-kind")
        self.assertFalse(step["ok"])
        self.assertIn("A and B report espnow", step["detail"])
        self.assertTrue(all(s["skipped"] for s in report["steps"] if s["name"] not in ("banner", "network-profile", "link-kind")), "the later steps are skipped")

    def test_link_any_records_the_kinds_without_judging(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=FAST)
        self.assertEqual(report["link"], {"requested": "any", "kind": {"A": "espnow", "B": "espnow"}})
        self.assertEqual(report["failed"], 0)

    def test_offline_profile_passes_when_neither_board_is_on_wifi(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True, profile="offline"))
        self.assertTrue(self.step(report)["ok"], self.step(report)["detail"])
        self.assertEqual(report["profile"], {"requested": "offline", "wifi": {"A": False, "B": False}})
        self.assertEqual(report["failed"], 0)

    def test_offline_profile_fails_when_one_board_is_on_wifi_and_skips_the_rest(self):
        pair = ScriptedPair(quirks={"wifi-on-B"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True, profile="offline"))
        step = self.step(report)
        self.assertFalse(step["ok"])
        self.assertIn("B", step["detail"])
        self.assertIn("wifi", step["detail"].lower())
        self.assertTrue(next(s for s in report["steps"] if s["name"] == "pair-on-B")["skipped"])
        self.assertEqual(report["profile"]["wifi"], {"A": False, "B": True})

    def test_wifi_profile_needs_both_boards_on_wifi(self):
        both = ScriptedPair(quirks={"wifi-both"})
        report = h.run_steps(both.a, both.b, options=dict(FAST, skip_reboot=True, profile="wifi"))
        self.assertTrue(self.step(report)["ok"], self.step(report)["detail"])
        one = ScriptedPair(quirks={"wifi-on-B"})
        report = h.run_steps(one.a, one.b, options=dict(FAST, skip_reboot=True, profile="wifi"))
        self.assertFalse(self.step(report)["ok"])
        self.assertIn("A", self.step(report)["detail"])

    def test_any_profile_records_the_flags_without_judging(self):
        pair = ScriptedPair(quirks={"wifi-on-B"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        self.assertTrue(self.step(report)["ok"])
        self.assertEqual(report["profile"], {"requested": "any", "wifi": {"A": False, "B": True}})


class GeneratedAppTest(unittest.TestCase):
    def test_set_and_toggle_are_judged_by_sync_get_when_the_app_logs_nothing(self):
        pair = ScriptedPair(quirks={"generated-app"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        by_name = {s["name"]: s for s in report["steps"]}
        self.assertTrue(by_name["set-from-A"]["ok"], by_name["set-from-A"]["detail"])
        self.assertIn("latencyMs", by_name["set-from-A"])
        self.assertTrue(by_name["toggle-from-B"]["ok"], by_name["toggle-from-B"]["detail"])
        self.assertEqual(report["failed"], 0)
        self.assertFalse(any("[app]" in line for line in pair.b.transcript), "the scripted app logged nothing, as a generated one does")

    def test_a_silent_peer_still_fails_by_value(self):
        pair = ScriptedPair(quirks={"generated-app", "silent-peer"})
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        step = next(s for s in report["steps"] if s["name"] == "set-from-A")
        self.assertFalse(step["ok"])
        self.assertIn("sync get", step["detail"])

    def test_expect_value_polls_sync_get_until_the_value_appears(self):
        pair = ScriptedPair()
        pair.state[pair.b]["k"] = "1"
        ms = h.expect_value(pair.b, "k", "1", 0.5, dict(FAST))
        self.assertIsInstance(ms, int)
        with self.assertRaises(h.StepFailed) as caught:
            h.expect_value(pair.b, "k", "2", 0.15, dict(FAST))
        self.assertIn("k = 2", str(caught.exception))


OTA_FAST = dict(FAST, skip_reboot=True, ota_job="job1", ota_pause_timeout_s=0.3, ota_offline_timeout_s=0.3, ota_reconnect_timeout_s=0.3, ota_poll_s=0.01)


class OtaCoexistenceTest(unittest.TestCase):
    def test_the_ota_step_follows_counters_clean_and_records_the_deployment(self):
        pair = ScriptedPair()
        client = FakeBackendClient(pair)
        report = h.run_steps(pair.a, pair.b, options=dict(OTA_FAST, backend_client=client))
        names = [s["name"] for s in report["steps"]]
        self.assertEqual(names[-2:], ["counters-clean", "ota-coexistence"])
        step = report["steps"][-1]
        self.assertTrue(step["ok"], step["detail"])
        self.assertEqual(client.calls, [("job1", ID_A)])
        self.assertEqual(report["ota"]["deployment"], "dep1")
        self.assertEqual(report["ota"]["device"], ID_A)
        self.assertEqual(report["ota"]["value"], pair.state[pair.a]["demo.power"])
        for key in ("pausedMs", "offlineMs", "reconnectMs"):
            self.assertIsInstance(report["ota"][key], int)
        self.assertEqual(report["failed"], 0)

    def test_the_ota_step_fails_when_a_never_pauses(self):
        pair = ScriptedPair(quirks={"ota-never-pauses"})
        client = FakeBackendClient(pair)
        report = h.run_steps(pair.a, pair.b, options=dict(OTA_FAST, backend_client=client))
        step = report["steps"][-1]
        self.assertEqual(step["name"], "ota-coexistence")
        self.assertFalse(step["ok"])
        self.assertIn("paused", step["detail"])
        self.assertEqual(report["failed"], 1)

    def test_the_ota_step_fails_when_the_backend_refuses(self):
        pair = ScriptedPair()
        client = FakeBackendClient(pair, response={"error": "Unknown build job1"})
        report = h.run_steps(pair.a, pair.b, options=dict(OTA_FAST, backend_client=client))
        step = report["steps"][-1]
        self.assertFalse(step["ok"])
        self.assertIn("Unknown build", step["detail"])

    def test_without_a_job_there_is_no_ota_step_and_device_a_can_be_overridden(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        self.assertNotIn("ota-coexistence", [s["name"] for s in report["steps"]])
        client = FakeBackendClient(pair)
        h.run_steps(pair.a, pair.b, options=dict(OTA_FAST, backend_client=client, device_a="ATECH-000000000001"))
        self.assertEqual(client.calls, [("job1", "ATECH-000000000001")])


BENCH_FAST = dict(FAST, bench=True, bench_sets=20, bench_gap_s=0.0, bench_pings=5, bench_poll_s=0.0, bench_resets=2)


class BenchmarkTest(unittest.TestCase):
    def test_bench_steps_follow_status_paired_and_record_numbers(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=BENCH_FAST)
        names = [s["name"] for s in report["steps"]]
        at = names.index("status-paired")
        self.assertEqual(names[at + 1:at + 5], ["bench-delivery", "bench-latency", "bench-memory", "bench-reconnect"])
        self.assertEqual(report["failed"], 0, [s for s in report["steps"] if not s["ok"]])
        bench = report["bench"]
        self.assertEqual(bench["delivery"]["sent"], 20)
        self.assertEqual(bench["delivery"]["finalSeq"], 20)
        self.assertNotIn("received", bench["delivery"])
        self.assertEqual(bench["delivery"]["dropped"], 0)
        self.assertEqual(bench["delivery"]["rate"], 1.0)
        self.assertEqual(bench["latency"]["samples"], 5)
        for key in ("p50Ms", "p95Ms", "maxMs"):
            self.assertIsInstance(bench["latency"][key], int)
        self.assertEqual(bench["latency"]["pollMs"], 0)
        self.assertEqual(bench["memory"], {"A": {"heap": 210000, "minHeap": 190000}, "B": {"heap": 205000, "minHeap": 185000}})
        self.assertEqual(bench["reconnect"]["samples"], 2)
        for key in ("minMs", "medianMs", "maxMs"):
            self.assertIsInstance(bench["reconnect"][key], int)
        self.assertIn("p95", h.render_markdown(report))
        self.assertIn("finalSeq 20 of 20", h.render_markdown(report))
        self.assertIn("reconnect", h.render_markdown(report))

    def test_bench_measures_loss_without_judging_it(self):
        pair = ScriptedPair(quirks={"lossy"})
        report = h.run_steps(pair.a, pair.b, options=dict(BENCH_FAST, skip_reboot=True, latency_timeout_s=0.3))
        delivery = next(s for s in report["steps"] if s["name"] == "bench-delivery")
        self.assertTrue(delivery["ok"], delivery["detail"])
        bench = report["bench"]["delivery"]
        self.assertLess(bench["rate"], 1.0)
        self.assertEqual(bench["dropped"], 4)
        self.assertEqual(bench["finalSeq"], int(pair.state[pair.b]["bench.seq"]))

    def test_bench_reconnect_is_recorded_as_skipped_without_the_reset(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(BENCH_FAST, skip_reboot=True))
        self.assertIn("skipped", report["bench"]["reconnect"])
        self.assertEqual(report["failed"], 0)

    def test_without_bench_there_are_no_bench_steps(self):
        pair = ScriptedPair()
        report = h.run_steps(pair.a, pair.b, options=dict(FAST, skip_reboot=True))
        self.assertFalse(any(s["name"].startswith("bench-") for s in report["steps"]))
        self.assertIsNone(report["bench"])

    def test_percentile_is_nearest_rank(self):
        self.assertEqual(h.percentile([10, 20, 30, 40], 50), 20)
        self.assertEqual(h.percentile([10, 20, 30, 40], 95), 40)
        self.assertEqual(h.percentile([7], 50), 7)

    def test_main_passes_the_bench_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", "/dev/cu.usbserial-1,/dev/cu.usbserial-2", "--report-dir", tmp, "--settle", "0", "--bench",
                           "--bench-sets", "10", "--bench-pings", "3"], board_factory=scripted_factory([]), boot_wait_s=0)
            self.assertEqual(code, 0)
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
        self.assertEqual(report["bench"]["delivery"]["sent"], 10)
        self.assertEqual(report["bench"]["latency"]["samples"], 3)


    def test_main_passes_the_link_option(self):
        made = []
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", "/dev/cu.usbserial-1,/dev/cu.usbserial-2", "--report-dir", tmp, "--settle", "0", "--link", "ble"],
                          board_factory=scripted_factory(made), boot_wait_s=0)
            self.assertEqual(code, 1, "the scripted pair runs ESP-NOW, so a run that must prove Bluetooth fails")
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
        self.assertEqual(report["link"], {"requested": "ble", "kind": {"A": "espnow", "B": "espnow"}})


class FlashBinTest(unittest.TestCase):
    PORTS = "/dev/cu.usbserial-1,/dev/cu.usbserial-2"

    def test_flash_bin_writes_each_image_to_the_app_slot_before_the_run(self):
        calls = []

        def flasher(port, path, offset):
            calls.append((port, path, offset))
            return True

        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", self.PORTS, "--flash-bin", "left.bin,right.bin", "--report-dir", tmp, "--settle", "0"],
                          board_factory=scripted_factory([]), flasher=flasher, boot_wait_s=0)
            self.assertEqual(code, 0)
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
        self.assertEqual(calls, [("/dev/cu.usbserial-1", "left.bin", "0x10000"), ("/dev/cu.usbserial-2", "right.bin", "0x10000")])
        self.assertEqual(report["flashed"], {"A": "left.bin", "B": "right.bin"})

    def test_a_failed_flash_stops_before_the_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", self.PORTS, "--flash-bin", "left.bin,right.bin", "--report-dir", tmp],
                          board_factory=scripted_factory([]), flasher=lambda port, path, offset: False, boot_wait_s=0)
            self.assertEqual(code, 1)
            self.assertEqual(os.listdir(tmp), [], "no run report when flashing failed")

    def test_flash_bin_needs_one_image_per_board_and_ota_build_needs_a_backend(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(h.main(["--ports", self.PORTS, "--flash-bin", "only.bin", "--report-dir", tmp],
                                    board_factory=scripted_factory([]), flasher=lambda *a: True, boot_wait_s=0), 1)
            self.assertEqual(h.main(["--ports", self.PORTS, "--ota-build", "job1", "--report-dir", tmp],
                                    board_factory=scripted_factory([]), boot_wait_s=0), 1)

    def test_run_label_lands_in_the_report(self):
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", self.PORTS, "--report-dir", tmp, "--settle", "0", "--run-label", "stock"], board_factory=scripted_factory([]), boot_wait_s=0)
            self.assertEqual(code, 0)
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
            self.assertEqual(report["run"], "stock")
            self.assertIn("Run: **stock**", h.render_markdown(report))
            code = h.main(["--ports", self.PORTS, "--report-dir", tmp, "--settle", "0"], board_factory=scripted_factory([]), boot_wait_s=0)
            self.assertEqual(code, 0)
            runs = sorted(os.listdir(tmp))
            with open(os.path.join(tmp, runs[-1], "report.json")) as f:
                report = json.load(f)
            self.assertIsNone(report["run"])

    def test_main_wires_the_profile_and_the_backend_client(self):
        made = []
        clients = []

        def client_factory(url, key):
            clients.append((url, key))
            return FakeBackendClient(made[0])

        factory = scripted_factory(made)
        with tempfile.TemporaryDirectory() as tmp:
            code = h.main(["--ports", self.PORTS, "--report-dir", tmp, "--settle", "0", "--profile", "offline",
                           "--ota-build", "job7", "--backend", "http://localhost:3000", "--backend-key", "k"],
                          board_factory=factory, backend_client_factory=client_factory, boot_wait_s=0)
            self.assertEqual(code, 0)
            run = os.listdir(tmp)[0]
            with open(os.path.join(tmp, run, "report.json")) as f:
                report = json.load(f)
        self.assertEqual(clients, [("http://localhost:3000", "k")])
        self.assertEqual(report["profile"]["requested"], "offline")
        self.assertEqual(report["ota"]["build"], "job7")
        self.assertIn("ota-coexistence", [s["name"] for s in report["steps"]])

    def test_esptool_flash_command_targets_the_esp32s3_app_slot(self):
        runs = []
        ok = h.flash_bin("/dev/cu.usbserial-9", "image.bin", "0x10000", runner=lambda command: runs.append(command) or 0, esptool="esptool-x")
        self.assertTrue(ok)
        self.assertEqual(len(runs), 2, "erase otadata, then write the image")
        self.assertEqual(runs[0][0], "esptool-x")
        self.assertIn("erase_region", runs[0])
        self.assertIn("0xE000", runs[0])
        self.assertEqual(runs[1][-3:], ["write_flash", "0x10000", "image.bin"])
        self.assertIn("esp32s3", runs[1])
        self.assertIn("/dev/cu.usbserial-9", runs[1])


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
