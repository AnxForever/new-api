"""Offline regressions for request-level alerts and the Vibi incident lifecycle."""
import copy
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location("anx_monitor", Path(__file__).with_name("anx_monitor.py"))
monitor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(monitor)
NOW = 100000


class MonitorTests(unittest.TestCase):
    def setUp(self):
        self.con = sqlite3.connect(":memory:")
        self.addCleanup(self.con.close)
        self.con.executescript('''
            create table logs(id integer primary key, request_id text, created_at integer,
                type integer, channel_id integer, "group" text, content text, other text,
                model_name text, quota integer, user_id integer);
            create index idx_logs_request_id on logs(request_id);
            create index idx_created_at_id on logs(created_at,id);
            create table channels(id integer primary key, name text, status integer, base_url text, key text);
            create table users(id integer primary key, created_at integer, "group" text, access_token text);
            create table abilities("group" text, enabled integer);
            create table options(key text, value text);
            insert into channels values(1,'official',1,'',''),(2,'third-party',1,'','');
        ''')
        self.thresholds = {key: float(value) for key, value in monitor.DEFAULTS.items()}
        for name, value in (("service_active", True), ("deep_probe", (True, 200, '{"upstream_ok":true}')),
                            ("http_ok", (True, "ok")), ("log", None)):
            mock_patch = patch.object(monitor, name, return_value=value)
            mock_patch.start()
            self.addCleanup(mock_patch.stop)
        disk = patch.object(monitor.shutil, "disk_usage", return_value=SimpleNamespace(used=10, total=100))
        disk.start()
        self.addCleanup(disk.stop)
        clock = patch.object(monitor.time, "time", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def add_log(self, request, *, age=300, kind=5, channel=1, group="语音-官方", code="",
                status=400, content="", other=None, action=None, model="eleven-v3", quota=0,
                path="/v1/audio/speech"):
        if other is None:
            other = {"error_code": code, "status_code": status, "request_path": path}
            if action:
                other["admin_info"] = {"request_policy": [{"decision": {"action": action}}]}
            other = json.dumps(other)
        self.con.execute('insert into logs(request_id,created_at,type,channel_id,"group",content,other,model_name,quota,user_id) values(?,?,?,?,?,?,?,?,?,1)',
                         (request, NOW-age, kind, channel, group, content, other, model, quota))

    def metrics(self):
        return monitor.collect(self.con)

    def test_actual_sample_counts_requests_not_retries(self):
        for i in range(8):
            for attempt in range(4):
                content = ("status_code=400, 你用的音色「test-id」在这个账号用不了：找不到这个音色。"
                           "打开「音色工坊」页面（/voice-studio），在音色下拉列表里重新选一个") if i % 2 else (
                           "status_code=400, 「test-id」这个编号在 ElevenLabs 官方音色库里也找不到：可能已经下架，或者复制的时候少了几位。")
                if i == 0 and attempt == 0:
                    content = "status_code=400, 语音服务没有接受这次请求"
                self.add_log(str(i), age=330-attempt, content=content, path="/pg/audio/speech",
                             action="stop" if attempt == 3 else "retry")
        for i in range(2):
            self.add_log("ok"+str(i), kind=2, quota=500)
        metrics = self.metrics()
        self.assertEqual((metrics["calls_10m"], metrics["err_10m"]), (2, 8))
        stats = metrics["requests_10m"]
        self.assertEqual((stats["total"], stats["input"], stats["upstream"], stats["unknown"]), (10, 8, 0, 0))
        self.assertEqual(stats["failed"] / stats["total"], .8)
        self.assertEqual((stats["attempt_errors"], stats["attempt_upstream"], stats["approximate"]), (32, 0, 0))
        self.assertEqual(stats["attempt_groups"][0]["unknown"], 1)  # Legacy 401 was rewritten to generic 400.
        self.assertEqual(metrics["quota_10m"], 1000)
        alerts = monitor.evaluate(metrics, {**self.thresholds, "ERRORS_10M": 1})
        self.assertIn("input-errors:1:语音-官方", [a["key"] for a in alerts])
        self.assertFalse(any(a["key"].startswith(("error-rate", "upstream-errors")) for a in alerts))
        self.assertIn("80%", monitor.summary_body(metrics))

    def test_success_override_cross_window_pending_and_final_group(self):
        self.add_log("retry-success", age=900, status=401, channel=2, group="语音-第三方")
        self.add_log("retry-success", kind=2, channel=1)
        self.add_log("still-running", age=400, code="upstream_auth_failed")
        self.add_log("still-running", age=20, kind=2)
        self.add_log("older-success", age=2000, kind=2)
        self.add_log("older-success", age=300, code="upstream_auth_failed")
        metrics = self.metrics()
        stats = metrics["requests_10m"]
        self.assertEqual((stats["success"], stats["failed"], stats["pending"]), (1, 0, 1))
        self.assertEqual([(g["channel_id"], g["group"], g["success"]) for g in stats["groups"]], [(1, "语音-官方", 1)])
        self.assertEqual(stats["attempt_upstream"], 1)

    def test_missing_ids_malformed_json_unknown400_and_final_marker(self):
        self.add_log("", other="broken")
        self.add_log(None, other="[]")
        self.add_log("unknown-400", code="not_a_known_input_code", action="stop", content="private-user-text")
        self.add_log("auth", code="upstream_auth_failed", status=401, channel=2, group="语音-第三方", action="stop")
        metrics = self.metrics()
        stats = metrics["requests_10m"]
        self.assertEqual((stats["total"], stats["unknown"], stats["upstream"], stats["approximate"]), (4, 3, 1, 2))
        alerts = monitor.evaluate(metrics, {**self.thresholds, "ERRORS_10M": 1})
        self.assertTrue(any(a["key"].startswith("error-rate:") for a in alerts))
        self.assertTrue(any(a["key"].startswith("upstream-errors:") for a in alerts))
        self.assertNotIn("private-user-text", json.dumps(alerts))
        self.assertNotIn("private-user-text", monitor.summary_body(metrics))

    def test_unknown_submission_is_not_mistaken_for_input_or_confirmed_upstream(self):
        self.add_log("unknown-submit", code="speech_result_unknown", status=504, action="stop")
        self.add_log("upstream-400", code="upstream_auth_failed", status=400, action="stop")
        self.add_log("upstream-failed-400", code="speech_upstream_failed", status=400, action="stop")
        self.add_log("input", code="speech_input_invalid", status=400, action="stop")
        stats = self.metrics()["requests_10m"]
        self.assertEqual((stats["unknown"], stats["upstream"], stats["input"], stats["approximate"]), (1, 2, 1, 0))
        self.add_log("recent", age=30, kind=2)
        self.assertEqual(self.metrics()["requests_10m"]["pending"], 1)
        metrics = monitor.collect(self.con, {**self.thresholds, "REQUEST_SETTLE_SECONDS": 10})
        self.assertEqual((metrics["requests_10m"]["pending"], metrics["calls_10m"]), (0, 1))

    def test_lifecycle_first_repeat_two_runs_recovery_and_recurrence(self):
        state = {"alerts": {}, "last_summary": "old"}
        metrics = self.metrics()
        metrics.update(adapter_ok=False, adapter_status=503, upstream_ok=False)
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            self.assertEqual(monitor.handle_voice_incident(self.con, state, metrics, self.thresholds), 1)
            self.assertEqual(monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+600}, self.thresholds), 0)
            self.assertEqual(monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+3600}, self.thresholds), 1)
            good = {**metrics, "now": NOW+3900, "adapter_ok": True, "upstream_ok": True}
            self.assertEqual(monitor.handle_voice_incident(self.con, state, good, self.thresholds), 0)
            self.assertEqual(monitor.handle_voice_incident(self.con, state, good, self.thresholds), 0)
            good["now"] += 300
            self.assertEqual(monitor.handle_voice_incident(self.con, state, good, self.thresholds), 1)
            self.assertEqual(monitor.handle_voice_incident(self.con, state, {**good, "now": NOW+4500}, self.thresholds), 0)
            self.assertEqual(monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+4800}, self.thresholds), 1)
            self.assertEqual(mail.call_count, 4)
            self.assertIn("恢复", mail.call_args_list[2].args[1])

    def test_smtp_failure_old_state_unknown_health_and_flapping(self):
        state = {"alerts": {"upstream-down": NOW-300}}
        metrics = {**self.metrics(), "adapter_ok": False, "upstream_ok": False, "adapter_status": 503}
        with patch.object(monitor, "send_mail", return_value=False) as mail:
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            mail.assert_not_called()  # Inherit an already-sent legacy alert's cooldown.
            metrics["now"] += 3600
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            self.assertEqual(state["voice_incident"]["last_sent"], NOW-300)
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            for offset, upstream in ((3900, True), (4200, None), (4500, True), (4800, False), (5100, True)):
                monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+offset, "adapter_ok": True, "upstream_ok": upstream}, self.thresholds)
            self.assertFalse(any("恢复" in call.args[1] for call in mail.call_args_list))
            before = copy.deepcopy(state)
            monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+6000}, self.thresholds, dry=True)
            self.assertEqual(state, before)

    def test_legacy_voice_match_is_narrow_and_retry_stays_approximate(self):
        text = "status_code=400, 你用的音色「test-id」在这个账号用不了：找不到这个音色。"
        self.add_log("v1-input", content=text, action="stop")
        self.add_log("not-speech", content=text, path="/v1/images/generations", action="stop")
        self.add_log("wrong-status", content=text.replace("=400", "=401"), status=401, action="stop")
        self.add_log("pending-retry", code="upstream_auth_failed", action="retry")
        stats = self.metrics()["requests_10m"]
        self.assertEqual((stats["input"], stats["unknown"], stats["upstream"], stats["approximate"]), (1, 1, 2, 1))

    def test_stale_legacy_alert_cannot_trigger_false_recovery_and_samples_are_spaced(self):
        metrics = self.metrics()
        state = {"alerts": {"upstream-down": NOW-86400}}
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            monitor.handle_voice_incident(self.con, state, {**metrics, "now": NOW+300}, self.thresholds)
            mail.assert_not_called()
        state = {"alerts": {}, "voice_incident": {"active": True, "first_seen": NOW-600,
                 "last_sent": NOW-600, "success_streak": 0}}
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            for instant in (100199, 100200, 100438):
                monitor.handle_voice_incident(self.con, state, {**metrics, "now": instant}, self.thresholds)
            mail.assert_not_called()
            monitor.handle_voice_incident(self.con, state, {**metrics, "now": 100439}, self.thresholds)
            mail.assert_called_once()

    def test_probe_incident_detail_is_classified_without_echoing_body(self):
        metrics = {**self.metrics(), "adapter_ok": False, "adapter_status": 503, "upstream_ok": False}
        for detail, label in (("HTTP 401 secret-private-content", "HTTP 401"),
                              ("request timed out secret-private-content", "timeout"),
                              ("connection refused secret-private-content", "transport")):
            with self.subTest(detail=detail), patch.object(monitor, "send_mail", return_value=True) as mail:
                monitor.handle_voice_incident(self.con, {"alerts": {}},
                    {**metrics, "adapter_detail": json.dumps({"upstream_ok": False, "upstream_detail": detail})}, self.thresholds)
                self.assertIn(label, mail.call_args.args[2])
                self.assertNotIn("secret-private-content", mail.call_args.args[2])
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            monitor.handle_voice_incident(self.con, {"alerts": {}},
                {**metrics, "adapter_status": 0, "adapter_detail": "<urlopen error timed out secret-private-content>"}, self.thresholds)
            self.assertIn("timeout", mail.call_args.args[2])
            self.assertNotIn("secret-private-content", mail.call_args.args[2])

    def test_recovery_mail_failure_does_not_close_incident(self):
        metrics = self.metrics()
        state = {"alerts": {}, "voice_incident": {"active": True, "first_seen": NOW-600,
                 "last_sent": NOW-600, "success_streak": 0}}
        with patch.object(monitor, "send_mail", return_value=False) as mail:
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            metrics["now"] += 300
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            mail.assert_called_once()
            self.assertTrue(state["voice_incident"]["active"])
            self.assertEqual(state["voice_incident"]["last_sent"], NOW-600)
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            metrics["now"] += 300
            monitor.handle_voice_incident(self.con, state, metrics, self.thresholds)
            self.assertFalse(state["voice_incident"]["active"])
            self.assertIn("恢复", mail.call_args.args[1])
        state = {"alerts": {}}
        with patch.object(monitor, "send_mail", return_value=False):
            monitor.handle_voice_incident(self.con, state, {**metrics, "adapter_ok": False}, self.thresholds)
            self.assertEqual(state["voice_incident"]["last_sent"], 0)
        with patch.object(monitor, "send_mail", return_value=True) as mail:
            monitor.handle_voice_incident(self.con, state, {**metrics, "adapter_ok": False}, self.thresholds)
            mail.assert_called_once()

    def test_real_deep_probe_checks_authenticated_success_twice_on_failure(self):
        # setUp mocks the collector's health dependencies; exercise the real function separately.
        spec = importlib.util.spec_from_file_location("deep_monitor", Path(__file__).with_name("anx_monitor.py"))
        real = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(real)
        for first in ((True, 200, '{"upstream_ok":false}'), (True, 200, '{}'), (False, 503, '{}')):
            with self.subTest(first=first), patch.object(real, "probe", side_effect=[first, (True, 200, '{"upstream_ok":true}')]) as probe, \
                 patch.object(real.time, "sleep") as sleep, patch.object(real, "log"):
                self.assertTrue(real.deep_probe("http://localhost/health")[0])
                self.assertEqual(probe.call_count, 2)
                sleep.assert_called_once_with(real.ADAPTER_RETRY_SECONDS)
        with patch.object(real, "probe", return_value=(True, 200, '{"upstream_ok":true}')) as probe:
            self.assertTrue(real.deep_probe("http://localhost/health")[0])
            probe.assert_called_once()

    def test_image_channel_alerts_and_orbitix_dry_run_remain_intact(self):
        self.con.execute("update channels set status=2,base_url='https://example.invalid',key='test' where id=1")
        self.add_log("image-ok", kind=2, channel=2, model="gpt-image-2")
        for i in range(4):
            self.add_log("image-fail"+str(i), channel=1, model="gpt-image-2", status=500)
        metrics = self.metrics()
        self.assertEqual((metrics["img_ok_30m"], metrics["img_err_30m"]), (1, 4))
        alerts = monitor.evaluate(metrics, self.thresholds)
        self.assertIn("image-channel:1", [a["key"] for a in alerts])
        state = {"alerts": {}, "orbitix_probe": {"manages": [1], "ok_streak": 1}}
        before = copy.deepcopy(state)
        with patch.object(monitor.sys, "argv", ["monitor", "--dry-run"]), \
             patch.object(monitor.sqlite3, "connect", return_value=self.con), \
             patch.object(monitor, "load_state", return_value=state), \
             patch.object(monitor, "env_file", return_value={}), \
             patch.object(monitor, "collect_credits", return_value=None), \
             patch.object(monitor, "probe_image_models", return_value=(True, "HTTP 200")), \
             patch.object(monitor, "send_mail") as mail, patch.object(monitor, "save_state") as save, \
             patch.object(monitor, "admin_api") as api, patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(monitor.main(), 0)
            mail.assert_not_called()
            save.assert_not_called()
            api.assert_not_called()
        self.assertEqual(state, before)

    def test_quota_sum_is_not_deduplicated_or_shifted(self):
        self.add_log("same", kind=2, quota=100)
        self.add_log("same", kind=2, age=290, quota=200)
        self.add_log("unsettled", kind=2, age=10, quota=300)
        metrics = self.metrics()
        self.assertEqual(metrics["calls_10m"], 1)
        self.assertEqual((metrics["quota_10m"], metrics["quota_60m"]), (600, 600))

    def test_atomic_state_and_legacy_loading(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(monitor, "STATE", Path(directory)/"state.json"):
            monitor.STATE.write_text('{"orbitix_probe":{"manages":[61]}}')
            state = monitor.load_state()
            self.assertEqual(state["alerts"], {})
            with patch.object(monitor.os, "replace", side_effect=OSError("disk failure")):
                with self.assertRaises(OSError):
                    monitor.save_state({"alerts": {"new": NOW}})
            self.assertEqual(json.loads(monitor.STATE.read_text()), {"orbitix_probe": {"manages": [61]}})
            monitor.save_state(state)
            self.assertEqual(monitor.load_state()["orbitix_probe"], {"manages": [61]})
            self.assertEqual(len(list(Path(directory).iterdir())), 1)

    def test_dry_run_even_with_test_flag_has_no_writes_or_mail(self):
        state = {"alerts": {}, "orbitix_probe": {"manages": [61]}}
        before = copy.deepcopy(state)
        with patch.object(monitor.sys, "argv", ["monitor", "--dry-run", "--test"]), \
             patch.object(monitor.sqlite3, "connect", return_value=self.con), \
             patch.object(monitor, "load_state", return_value=state), \
             patch.object(monitor, "env_file", return_value={}), \
             patch.object(monitor, "collect_credits", return_value=None), \
             patch.object(monitor, "send_mail") as mail, \
             patch.object(monitor, "save_state") as save, \
             patch.object(monitor, "admin_api") as api, patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(monitor.main(), 0)
            mail.assert_not_called()
            save.assert_not_called()
            api.assert_not_called()
        self.assertEqual(state, before)


class VibiReenableTests(unittest.TestCase):
    """Channel 71 is off while Vibi is down; recovery is reported, not acted on."""

    def setUp(self):
        self.con = sqlite3.connect(":memory:")
        self.addCleanup(self.con.close)
        self.con.executescript(
            "create table channels(id integer primary key, name text, status integer);"
        )
        self.con.execute("insert into channels values(71,'vibi-tts-第三方',2)")
        self.state = {}
        self.mails = []
        mail = patch.object(monitor, "send_mail", side_effect=self._mail)
        mail.start()
        self.addCleanup(mail.stop)

    def _mail(self, con, subject, body):
        self.mails.append(subject)
        return True

    def _probe(self, *results):
        sequence = list(results)

        def call(timeout=None):
            return sequence.pop(0) if len(sequence) > 1 else sequence[0]

        patched = patch.object(monitor, "vibi_probe", side_effect=call)
        patched.start()
        self.addCleanup(patched.stop)

    def test_recovery_is_reported_after_two_rounds(self):
        self._probe((True, ""))
        self.assertEqual(monitor.handle_vibi_reenable(self.con, self.state), 0)
        self.assertEqual(self.mails, [])
        self.assertEqual(monitor.handle_vibi_reenable(self.con, self.state), 1)
        self.assertEqual(len(self.mails), 1)
        # The same outage is reported once, not every timer round.
        self.assertEqual(monitor.handle_vibi_reenable(self.con, self.state), 0)
        self.assertEqual(len(self.mails), 1)

    def test_one_failure_resets_the_streak(self):
        self._probe((True, ""), (False, "timeout"), (True, ""))
        monitor.handle_vibi_reenable(self.con, self.state)
        monitor.handle_vibi_reenable(self.con, self.state)
        self.assertEqual(self.mails, [])
        self.assertEqual(self.state["vibi_reenable"]["ok_streak"], 0)

    def test_an_enabled_channel_is_not_watched(self):
        self.con.execute("update channels set status=1 where id=71")
        probe = patch.object(monitor, "vibi_probe")
        self.addCleanup(probe.stop)
        mock = probe.start()
        self.assertEqual(monitor.handle_vibi_reenable(self.con, self.state), 0)
        mock.assert_not_called()
        self.assertEqual(self.mails, [])

    def test_dry_run_reports_without_mailing(self):
        self._probe((True, ""))
        monitor.handle_vibi_reenable(self.con, self.state)
        self.assertEqual(
            monitor.handle_vibi_reenable(self.con, self.state, dry=True), 0
        )
        self.assertEqual(self.mails, [])

    def test_a_missing_channel_row_is_silent(self):
        self.con.execute("delete from channels where id=71")
        self.assertEqual(monitor.handle_vibi_reenable(self.con, self.state), 0)


class SupportTicketTests(unittest.TestCase):
    """Every unresolved ticket is a person waiting; each one is mailed once."""

    def setUp(self):
        self.con = sqlite3.connect(":memory:")
        self.addCleanup(self.con.close)
        self.con.executescript(
            "create table assistant_support_tickets("
            " id text primary key, user_id integer, question text,"
            " status text, created_at integer);"
        )
        self.state = {}
        self.mails = []
        mail = patch.object(monitor, "send_mail", side_effect=self._mail)
        mail.start()
        self.addCleanup(mail.stop)
        clock = patch.object(monitor.time, "time", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def _mail(self, con, subject, body):
        self.mails.append((subject, body))
        return True

    def _ticket(self, ticket_id, user=7, status="open", age=600, question="音色用不了"):
        self.con.execute(
            "insert into assistant_support_tickets values(?,?,?,?,?)",
            (ticket_id, user, question, status, NOW - age),
        )

    def test_a_new_ticket_is_mailed_once(self):
        self._ticket("t1")
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 1)
        self.assertEqual(len(self.mails), 1)
        subject, body = self.mails[0]
        self.assertIn("1 张新工单", subject)
        self.assertIn("用户 #7", body)
        self.assertIn("/support-inbox", body)
        # The same ticket is not re-mailed on the next timer round.
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 0)
        self.assertEqual(len(self.mails), 1)

    def test_an_unanswered_ticket_is_reminded_again_after_the_repeat_window(self):
        self._ticket("t1")
        monitor.handle_support_tickets(self.con, self.state)
        later = NOW + monitor.SUPPORT_TICKET_REPEAT_SECONDS + 1
        with patch.object(monitor.time, "time", return_value=later):
            self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 1)
        self.assertEqual(len(self.mails), 2)
        self.assertIn("还有 1 张工单没处理", self.mails[1][0])

    def test_a_resolved_ticket_is_never_mailed(self):
        self._ticket("t1", status="resolved")
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 0)
        self.assertEqual(self.mails, [])

    def test_resolving_releases_the_state_slot(self):
        self._ticket("t1")
        monitor.handle_support_tickets(self.con, self.state)
        self.con.execute("update assistant_support_tickets set status='resolved'")
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 0)
        self.assertEqual(self.state[monitor.SUPPORT_TICKET_KEY]["seen"], [])
        self.assertEqual(self.state[monitor.SUPPORT_TICKET_KEY]["last_reminder"], {})

    def test_a_failed_mail_is_retried_next_round(self):
        self._ticket("t1")
        with patch.object(monitor, "send_mail", return_value=False):
            self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 0)
        self.assertEqual(self.state[monitor.SUPPORT_TICKET_KEY]["seen"], [])
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 1)

    def test_a_missing_table_is_silent(self):
        self.con.execute("drop table assistant_support_tickets")
        self.assertEqual(monitor.handle_support_tickets(self.con, self.state), 0)

    def test_dry_run_reports_without_mailing(self):
        self._ticket("t1")
        self.assertEqual(
            monitor.handle_support_tickets(self.con, self.state, dry=True), 0
        )
        self.assertEqual(self.mails, [])


class CreditsAlertTests(unittest.TestCase):
    """Official voice credits: only the pool's best usable balance may alert."""

    def setUp(self):
        self.thresholds = {key: float(value) for key, value in monitor.DEFAULTS.items()}

    def metrics(self, credits=None):
        counters = dict.fromkeys(
            ("total", "success", "failed", "input", "upstream", "unknown",
             "pending", "approximate", "attempt_errors", "attempt_upstream"), 0)
        counters.update(groups=[], attempt_groups=[])
        return {
            "now": NOW, "total_users": 3, "new_24h": 0,
            "services": {"new-api": True}, "facade_ok": True,
            "new_10m": 0, "new_60m": 0, "calls_10m": 0, "err_10m": 0,
            "active_users_10m": 0, "active_users_60m": 0,
            "quota_60m": 0, "models_60m": [],
            "requests_10m": dict(counters), "requests_60m": dict(counters),
            "request_settle_seconds": 180, "request_history_seconds": 86400,
            "img_ok_30m": 0, "img_err_30m": 0, "img_channels": [],
            "default_group_ok": True, "configured_default": "default",
            "invalid_groups": [], "disk_percent": 1.0, "credits": credits,
        }

    def account(self, key="ab12cd34", used=100000, limit=500000, remaining=400000,
                available=True, resting=False, reset=1797243291, error=""):
        return {"key_id": key, "available": available, "resting": resting, "error": error,
                "used": used, "limit": limit, "remaining": remaining, "reset_unix": reset}

    def credits(self, *accounts, reserve=2000):
        return {"checked_at": NOW, "health": {"ok": True, "detail": ""},
                "pool": {"total": len(accounts), "available": len(accounts), "resting": 0},
                "reserve": reserve, "accounts": list(accounts)}

    def keys(self, credits):
        return [alert["key"] for alert in monitor.evaluate(self.metrics(credits), self.thresholds)]

    def test_low_best_value_alerts_once_per_cooldown(self):
        low = self.credits(self.account(used=494000, remaining=6000))
        alerts = monitor.evaluate(self.metrics(low), self.thresholds)
        self.assertEqual([alert["key"] for alert in alerts], ["credits-low"])
        self.assertEqual(alerts[0]["cooldown"], 6 * 3600)
        state = {"alerts": {}, "last_summary": time.strftime("%Y-%m-%d")}
        self.assertEqual(self.run_main(low, state), 1)
        self.assertEqual(self.run_main(low, state), 0)
        self.assertEqual(state["alerts"]["credits-low"], NOW)

    def test_balance_above_both_thresholds_is_silent(self):
        healthy = self.credits(self.account(used=200000, remaining=300000))  # 60%
        self.assertEqual(self.keys(healthy), [])
        # Either bound is enough: 12% is under the percentage threshold although
        # the leaked headroom (58000) is far above the absolute minimum.
        percent_only = self.credits(self.account(used=440000, remaining=60000))
        self.assertEqual(self.keys(percent_only), ["credits-low"])

    def test_an_unreachable_endpoint_is_silent(self):
        for outcome in (None, {}, {"accounts": "broken"}):
            with self.subTest(credits=outcome):
                self.assertEqual(self.keys(outcome), [])
        self.assertIn("额度读取失败", monitor.summary_body(self.metrics(None)))
        with patch.object(monitor.urllib.request, "urlopen", side_effect=OSError("refused")):
            self.assertIsNone(monitor.collect_credits())

    def test_collect_credits_parses_a_report_and_rejects_junk(self):
        payload = self.credits(self.account())
        body = io.BytesIO(json.dumps(payload).encode())
        with patch.object(monitor.urllib.request, "urlopen", return_value=body):
            self.assertEqual(monitor.collect_credits(), payload)
        with patch.object(monitor.urllib.request, "urlopen", return_value=io.BytesIO(b"not json")):
            self.assertIsNone(monitor.collect_credits())

    def test_a_resting_key_never_sets_the_best_value(self):
        resting = self.account(key="resting1", used=499000, remaining=1000, resting=True)
        healthy = self.account(key="healthy1", used=200000, remaining=300000)
        self.assertEqual(self.keys(self.credits(resting, healthy)), [])
        # All keys resting is a normal pause, not an unreadable quota.
        quiet = self.credits(self.account(key="r1", used=None, limit=None, remaining=None,
                                          available=False, resting=True))
        self.assertEqual(self.keys(quiet), [])

    def test_zero_or_missing_limit_is_not_zero_percent(self):
        zero = self.account(used=0, limit=0, remaining=0)
        self.assertEqual(self.keys(self.credits(zero)), [])
        null_limit = self.account(used=None, limit=None, remaining=None, available=False)
        self.assertEqual(self.keys(self.credits(null_limit)), ["credits-unreadable"])

    def test_all_keys_unreadable_explains_the_adapter_outcome(self):
        unreadable = self.credits(
            self.account(key="dead1", used=None, limit=None, remaining=None, available=False,
                         error="status 401"),
        )
        alerts = monitor.evaluate(self.metrics(unreadable), self.thresholds)
        self.assertEqual([alert["key"] for alert in alerts], ["credits-unreadable"])
        self.assertEqual(alerts[0]["cooldown"], 1800)
        self.assertIn("429", alerts[0]["body"])
        self.assertIn("fail-closed", alerts[0]["body"])
        with patch.object(monitor, "adapter_allows_unverified_quota", return_value=True):
            body = monitor.evaluate(self.metrics(unreadable), self.thresholds)[0]["body"]
        self.assertIn("自行拒绝", body)
        self.assertNotIn("fail-closed", body)

    def test_summary_lists_each_key_percentage_and_reset_day(self):
        credits = self.credits(
            self.account(key="ab12cd34", used=100000, remaining=400000),
            self.account(key="resting1", used=None, limit=None, remaining=None,
                         available=False, resting=True),
            self.account(key="dead1", used=None, limit=None, remaining=None, available=False),
        )
        body = monitor.summary_body(self.metrics(credits))
        self.assertIn("官方语音额度: ", body)
        self.assertIn("ab12cd34 剩余 400000/500000 (80%)", body)
        self.assertIn("2026-12-14 重置", body)
        self.assertIn("resting1 休息中", body)
        self.assertIn("dead1 额度读取失败", body)

    def run_main(self, credits, state):
        """Run the real send/cooldown loop with every other handler stubbed."""
        with patch.object(monitor, "collect", return_value=self.metrics()), \
             patch.object(monitor, "collect_credits", return_value=credits), \
             patch.object(monitor.sys, "argv", ["monitor"]), \
             patch.object(monitor.sqlite3, "connect", return_value=object()), \
             patch.object(monitor, "load_state", return_value=state), \
             patch.object(monitor, "save_state"), \
             patch.object(monitor, "handle_voice_incident", return_value=0), \
             patch.object(monitor, "handle_orbitix"), \
             patch.object(monitor, "handle_vibi_reenable", return_value=0), \
             patch.object(monitor, "handle_support_tickets", return_value=0), \
             patch.object(monitor, "send_mail", return_value=True) as mail, \
             patch("sys.stdout", new_callable=io.StringIO):
            monitor.main()
        return sum("额度不足" in call.args[1] for call in mail.call_args_list)


if __name__ == "__main__":
    unittest.main()
