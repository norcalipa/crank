# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""OTLP export: off unless configured, harmless to its caller, free of user data.

The first classes drive ``crank.telemetry`` in this process against an HTTP
server standing in for OpenObserve. The last ones start the real commands with
production settings and read the bytes those processes send.
"""

import base64
import builtins
import datetime
import functools
import gzip
import http.client
import ipaddress
import logging
import os
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from django.db import connection
from django.http import HttpResponse
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import path
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

import manage
from crank import release, telemetry, urls as crank_urls
from crank.services import monitoring

REPO_ROOT = Path(__file__).resolve().parents[2]
# Built at run time so that the tracked-file scan never matches this file.
TOKEN = "o2oi_" + "t" * 24
FAILING = "telemetry export is failing"
RECOVERED = "telemetry export has recovered"
# What an endless answer stops at, and how much of it a client that does not
# read the body can be sent before its socket buffers are full.
ENDLESS_BYTES = 256 * 1024 * 1024
UNREAD_BYTES = 32 * 1024 * 1024


class FakeServer:
    """Records what it is sent and answers as told."""

    def __init__(self):
        self.requests = []
        self.status = 200
        self.headers = {}
        self.hang = False
        self.released = threading.Event()
        # A different status for the paths that end with a key of this, and for
        # the log stream named by one.
        self.statuses = {}
        # Bytes to answer with, headers included. ``endless`` follows them.
        self.raw = None
        # A chunk to repeat as a body, and the pause between two of them.
        self.endless = None
        self.delay = 0.0
        self.written = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                owner.requests.append((self.path, self.headers, body))
                if owner.hang:
                    owner.released.wait(30)
                    if owner.hang:
                        return
                if owner.raw is not None:
                    self.wfile.write(owner.raw)
                    if owner.endless is None:
                        return
                else:
                    status = owner.status
                    for key, other in owner.statuses.items():
                        if self.path.endswith(key) or self.headers["stream-name"] == key:
                            status = other
                    self.send_response(status)
                    for name, value in owner.headers.items():
                        self.send_header(name, value)
                    if owner.endless is None:
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    self.end_headers()
                written = 0
                try:
                    while written < ENDLESS_BYTES and not owner.released.is_set():
                        self.wfile.write(owner.endless)
                        written += len(owner.endless)
                        time.sleep(owner.delay)
                except OSError:
                    pass
                owner.written.append(written)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_port}/api/default"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.released.set()
        self.server.shutdown()
        self.server.server_close()

    def spans(self):
        found = []
        for target, headers, body in list(self.requests):
            if target.endswith("/v1/traces"):
                request = ExportTraceServiceRequest.FromString(body)
                for resource in request.resource_spans:
                    for scope in resource.scope_spans:
                        found += [(_values(resource.resource.attributes), span) for span in scope.spans]
        return found

    def records(self):
        """``(stream, resource attributes, record attributes)`` for every log record."""
        found = []
        for target, headers, body in list(self.requests):
            if target.endswith("/v1/logs"):
                request = ExportLogsServiceRequest.FromString(body)
                for resource in request.resource_logs:
                    for scope in resource.scope_logs:
                        found += [
                            (
                                headers["stream-name"],
                                _values(resource.resource.attributes),
                                _values(record.attributes),
                            )
                            for record in scope.log_records
                        ]
        return found

    def of_type(self, record_type):
        return [a for _, _, a in self.records() if a.get("record_type") == record_type]


def _value(any_value):
    kind = any_value.WhichOneof("value")
    if kind == "kvlist_value":
        return _values(any_value.kvlist_value.values)
    return getattr(any_value, kind)


def _values(attributes):
    return {item.key: _value(item.value) for item in attributes}


def _refused_url():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    return f"http://127.0.0.1:{port}/api/default"


def _serve_tls(fake, directory):
    """Make ``fake`` speak TLS and return the certificate to trust it by."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.timezone.utc)
    address = x509.IPAddress(ipaddress.ip_address("127.0.0.1"))
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(x509.SubjectAlternativeName([address]), critical=False)
        .sign(key, hashes.SHA256())
    )
    pem = directory / "server.pem"
    pem.write_bytes(
        certificate.public_bytes(serialization.Encoding.PEM)
        + key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(pem)
    fake.server.socket = context.wrap_socket(fake.server.socket, server_side=True)
    return str(pem)


def _environment(endpoint, token=TOKEN):
    return mock.patch.dict(
        os.environ,
        {telemetry.ENDPOINT_VARIABLE: endpoint, telemetry.TOKEN_VARIABLE: token},
    )


def _telemetry_threads():
    return [t for t in threading.enumerate() if t.name == "crank-telemetry"]


def _wait_for(condition, seconds=10):
    deadline = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("condition was not met in time")
        time.sleep(0.02)


class ExportingMixin:
    """Export to a fake server for the length of one test."""

    def setUp(self):
        super().setUp()
        self.server = FakeServer()
        self.addCleanup(self.server.close)
        environment = _environment(self.server.url)
        environment.start()
        self.addCleanup(environment.stop)
        self.addCleanup(telemetry.stop)
        heartbeat = mock.patch.object(telemetry, "_last_heartbeat", None)
        heartbeat.start()
        self.addCleanup(heartbeat.stop)
        telemetry.start()


# Views for the request tests ---------------------------------------------------


def _boom(request, value=None):
    raise ValueError("secret-message")


def _query(request):
    with connection.cursor() as cursor:
        cursor.execute("SELECT 1")
        cursor.execute("SELECT 2")
    return HttpResponse("ok")


def _unavailable(request):
    return HttpResponse(status=503)


urlpatterns = [
    path("boom/<str:value>/", _boom),
    path("query/", _query),
    path("unavailable/", _unavailable),
    *crank_urls.urlpatterns,
]


# In this process ---------------------------------------------------------------


class InertTests(SimpleTestCase):
    def test_missing_empty_or_blank_settings_leave_export_off(self):
        threads = len(threading.enumerate())
        for endpoint, token in (
            (None, TOKEN), ("http://127.0.0.1:1", None), ("", TOKEN),
            ("http://127.0.0.1:1", ""), ("  ", TOKEN), ("http://127.0.0.1:1", " \n"),
        ):
            with self.subTest(endpoint=endpoint, token=token is not None):
                with mock.patch.dict(os.environ):
                    for name, value in (
                        (telemetry.ENDPOINT_VARIABLE, endpoint),
                        (telemetry.TOKEN_VARIABLE, token),
                    ):
                        os.environ.pop(name, None)
                        if value is not None:
                            os.environ[name] = value
                    with self.assertNoLogs(level="DEBUG"):
                        telemetry.start()
                        telemetry.install()
                        telemetry.emit("crank_app", {"record_type": "heartbeat"})
                        telemetry.record_span("GET /", {}, 1, 2)
                        telemetry.record_error(ValueError())
                        telemetry.stop()
                self.assertFalse(telemetry.active())
                self.assertEqual(len(threading.enumerate()), threads)

    def test_the_middleware_only_passes_the_request_on(self):
        response = object()
        middleware = telemetry.TelemetryMiddleware(lambda request: response)
        self.assertIs(middleware(object()), response)

    def test_a_start_that_fails_warns_once_and_stays_off(self):
        with _environment("http://127.0.0.1:1"):
            with mock.patch.object(telemetry, "_Exporter", side_effect=ImportError("no sdk")):
                with self.assertLogs("crank.telemetry", "WARNING") as logs:
                    telemetry.start()
        self.assertFalse(telemetry.active())
        self.assertEqual(len(logs.records), 1)
        self.assertIn("ImportError", logs.output[0])

    def test_start_is_idempotent_and_opens_no_connection(self):
        server = FakeServer()
        self.addCleanup(server.close)
        self.addCleanup(telemetry.stop)
        with _environment(server.url + "/"):
            telemetry.start()
            exporter = telemetry._exporter
            telemetry.start()
        self.assertIs(telemetry._exporter, exporter)
        self.assertEqual(len(_telemetry_threads()), 1)
        telemetry.stop()
        self.assertEqual(server.requests, [])
        self.assertEqual(_telemetry_threads(), [])

    def test_start_before_django_is_ready_leaves_installing_to_ready(self):
        self.addCleanup(telemetry.stop)
        with _environment("http://127.0.0.1:1"), mock.patch("django.apps.apps.ready", False):
            telemetry.start()
        self.assertIsNone(telemetry._handler)
        telemetry.stop()
        with _environment("http://127.0.0.1:1"), mock.patch("django.apps.apps.ready", False):
            telemetry.start()
        telemetry.install()
        telemetry.install()
        for name in (None, "users"):
            handlers = [h for h in logging.getLogger(name).handlers if h is telemetry._handler]
            self.assertEqual(len(handlers), 1, name)


class RequestSpanTests(ExportingMixin, TestCase):
    def setUp(self):
        super().setUp()
        override = override_settings(ROOT_URLCONF=__name__)
        override.enable()
        self.addCleanup(override.disable)
        self.client.raise_request_exception = False

    def spans(self):
        telemetry.stop()
        return [span for _, span in self.server.spans()]

    def test_a_span_has_five_attributes_and_nothing_else(self):
        inbound = "00-" + "1" * 32 + "-" + "2" * 16 + "-01"
        self.client.post("/query/?q=typed", HTTP_TRACEPARENT=inbound)
        (span,) = self.spans()
        attributes = _values(span.attributes)
        self.assertEqual(set(attributes), set(telemetry.SPAN_KEYS))
        self.assertEqual(attributes["http.request.method"], "POST")
        self.assertEqual(attributes["http.route"], "/query/")
        self.assertEqual(attributes["http.response.status_code"], 200)
        self.assertEqual(attributes["db.query_count"], 2)
        self.assertGreater(attributes["db.duration_ms"], 0)
        self.assertEqual(span.name, "POST /query/")
        self.assertEqual(span.parent_span_id, b"")
        self.assertNotEqual(span.trace_id, bytes.fromhex("1" * 32))
        self.assertEqual((list(span.events), list(span.links)), ([], []))
        self.assertEqual((span.status.code, span.status.message), (0, ""))
        self.assertGreaterEqual(span.end_time_unix_nano, span.start_time_unix_nano)

    def test_the_index_route_is_a_slash_and_an_unknown_method_is_other(self):
        self.client.generic("SECRETMETHOD", "/")
        (span,) = self.spans()
        self.assertEqual(_values(span.attributes)["http.route"], "/")
        self.assertEqual(_values(span.attributes)["http.request.method"], "OTHER")

    def test_a_server_error_marks_the_span_without_text(self):
        self.client.get("/unavailable/")
        self.client.get("/boom/secret-value/")
        spans = self.spans()
        self.assertEqual([s.status.code for s in spans], [2, 2])
        self.assertEqual([s.status.message for s in spans], ["", ""])
        self.assertEqual([list(s.events) for s in spans], [[], []])

    def test_unmatched_paths_and_probes_have_no_span(self):
        self.assertEqual(self.client.get("/no-such-page/secret/").status_code, 404)
        self.client.get("/", HTTP_USER_AGENT="kube-probe/1.28")
        self.client.get("/healthz/ready/")
        self.assertEqual(self.spans(), [])

    def test_an_unhandled_error_sends_one_record(self):
        response = self.client.get("/boom/secret-value/")
        self.assertEqual(response.status_code, 500)
        telemetry.stop()
        (error,) = self.server.of_type("error")
        self.assertEqual(error["exception_type"], "ValueError")
        self.assertEqual(error["route"], "/boom/<str:value>/")
        self.assertEqual(error["method"], "GET")
        self.assertIn("crank/tests/test_telemetry.py:", error["frames"])
        self.assertTrue(error["frames"].endswith(":_boom"))
        self.assertLessEqual(len(error["frames"].split("\n")), 6)
        # django.request logs the same exception; it is not sent again.
        self.assertEqual(self.server.of_type("log"), [])
        self.assertNotIn(b"secret", b"".join(body for _, _, body in self.server.requests))

    def test_a_heartbeat_follows_a_ready_probe_at_most_every_five_minutes(self):
        clock = mock.patch.object(telemetry.time, "monotonic", return_value=1000.0)
        with clock as now:
            self.client.get("/healthz/ready/")
            now.return_value = 1299.0
            self.client.get("/healthz/ready/")
            now.return_value = 1300.0
            self.client.get("/healthz/ready/")
        telemetry.stop()
        self.assertEqual(len(self.server.of_type("heartbeat")), 2)

    def test_no_heartbeat_when_the_probe_fails(self):
        with mock.patch("crank.views.health.MigrationExecutor", side_effect=OSError):
            self.assertEqual(self.client.get("/healthz/ready/").status_code, 503)
        telemetry.stop()
        self.assertEqual(self.server.of_type("heartbeat"), [])

    def test_a_telemetry_failure_never_reaches_the_request(self):
        exporter = telemetry._exporter
        broken = RuntimeError("broken")
        failures = (
            mock.patch.object(exporter, "add_span", side_effect=broken),
            mock.patch.object(exporter, "add_log", side_effect=broken),
            mock.patch.object(monitoring, "span_attributes", side_effect=broken),
            mock.patch.object(monitoring, "record_heartbeat", side_effect=broken),
            mock.patch.object(monitoring, "record_error", side_effect=broken),
            mock.patch.object(telemetry, "record_error", side_effect=broken),
            mock.patch("django.db.backends.base.base.BaseDatabaseWrapper.execute_wrapper",
                       side_effect=broken),
        )
        for failure in failures:
            with self.subTest(failure=failure.attribute), failure:
                telemetry._last_heartbeat = None
                self.assertEqual(self.client.get("/query/").status_code, 200)
                self.assertEqual(self.client.get("/healthz/ready/").status_code, 200)
                self.assertEqual(self.client.get("/boom/x/").status_code, 500)

    def test_the_receiver_ignores_a_signal_without_an_exception(self):
        with mock.patch.object(telemetry, "record_error") as record:
            telemetry._request_exception(sender=None, request=None)
        record.assert_not_called()

    def test_an_error_before_the_url_is_resolved_has_no_route(self):
        try:
            raise KeyError("secret")
        except KeyError:
            telemetry._request_exception(sender=None, request=None)
        telemetry.stop()
        (error,) = self.server.of_type("error")
        self.assertNotIn("route", error)
        self.assertNotIn("method", error)


class RecordTests(ExportingMixin, SimpleTestCase):
    def test_every_record_carries_the_release_and_the_token(self):
        monitoring.record_event("scheduled_run", {"status": "succeeded"})
        monitoring.record_heartbeat()
        telemetry.record_span("GET /", {}, 1, 2)
        telemetry.stop()
        records = self.server.records()
        self.assertEqual([stream for stream, _, _ in records], ["crank_operation", "crank_app"])
        resources = [resource for _, resource, _ in records] + [r for r, _ in self.server.spans()]
        expected = {"service.name": "crank", "service.version": release.git_sha()}
        self.assertEqual(resources, [expected] * 3)
        credentials = base64.b64encode(f"crank:{TOKEN}".encode()).decode()
        for target, headers, _ in self.server.requests:
            self.assertEqual(headers["Authorization"], f"Basic {credentials}")
            if target == "/api/default/v1/traces":
                self.assertEqual(headers["stream-name"], "crank")

    def test_only_the_four_metrics_are_sent(self):
        for name in sorted(monitoring.METRIC_NAMES) + ["user@example.com"]:
            monitoring.record_metric(name, 2)
        telemetry.stop()
        sent = self.server.of_type("metric")
        self.assertEqual({m["metric_name"] for m in sent}, monitoring.METRIC_NAMES)
        self.assertEqual(len(sent), 4)
        self.assertEqual({m["value"] for m in sent}, {2.0})

    def test_nested_counts_are_kept_and_unsendable_values_are_dropped(self):
        telemetry.emit("crank_app", {
            "record_type": "agent_run",
            "counts": {"items_seen": 3, "deeper": {"x": 1}},
            "none": None,
            "huge": 2**70,
            "nan": float("nan"),
            "object": object(),
            "list": [1],
            "flag": True,
            "surrogate": "a\udcff",
            "long": "x" * 9000,
        })
        telemetry.emit("some_other_stream", {"record_type": "heartbeat"})
        telemetry.stop()
        (record,) = self.server.of_type("agent_run")
        self.assertEqual(record["counts"], {"items_seen": 3})
        self.assertEqual(set(record), {"record_type", "counts", "surrogate", "long", "flag"})
        self.assertEqual(record["surrogate"], "a?")
        self.assertEqual(len(record["long"]), 4000)
        self.assertEqual(len(self.server.records()), 1)

    def test_a_warning_sends_where_it_was_logged_and_never_what_it_said(self):
        def fail():
            raise LookupError("secret-exception")

        logger = logging.getLogger("crank.test_telemetry")
        logger.info("secret-info")
        logger.warning("secret %s", "secret-argument")
        try:
            fail()
        except LookupError:
            logger.exception("secret-message")
        logging.getLogger("users").critical("secret-user")
        telemetry.stop()
        first, second, third = self.server.of_type("log")
        self.assertEqual(
            set(first), {"record_type", "logger", "level", "file", "line", "function"}
        )
        self.assertEqual(first["logger"], "crank.test_telemetry")
        self.assertEqual(first["level"], "WARNING")
        self.assertEqual(first["file"], "crank/tests/test_telemetry.py")
        self.assertGreater(first["line"], 0)
        self.assertEqual(second["level"], "ERROR")
        self.assertEqual(second["exception_type"], "LookupError")
        self.assertTrue(second["frames"].endswith(":fail"))
        self.assertEqual((third["logger"], third["level"]), ("users", "CRITICAL"))
        self.assertNotIn(b"secret", b"".join(body for _, _, body in self.server.requests))

    def test_one_record_is_sent_once_when_two_loggers_hold_the_handler(self):
        # Without ``propagate: False`` a "users" record reaches the root too.
        logging.getLogger("users").warning("x")
        telemetry.stop()
        self.assertEqual(len(self.server.of_type("log")), 1)

    def test_records_with_no_other_handler_are_still_printed(self):
        lonely = logging.getLogger("crank.test_telemetry.lonely")
        with mock.patch.object(logging.getLogger(), "handlers", [telemetry._handler]):
            with mock.patch.object(logging, "lastResort") as last_resort:
                last_resort.level = logging.WARNING
                lonely.warning("printed")
                handled = logging.NullHandler()
                lonely.addHandler(handled)
                self.addCleanup(lonely.removeHandler, handled)
                lonely.warning("handled elsewhere")
        self.assertEqual(
            [c.args[0].msg for c in last_resort.handle.call_args_list], ["printed"]
        )

    def test_a_logger_that_does_not_propagate_and_has_no_handler_is_printed(self):
        record = logging.LogRecord("crank.test_telemetry.island", 30, "f", 1, "m", (), None)
        island = logging.getLogger(record.name)
        with mock.patch.object(island, "propagate", False):
            self.assertFalse(telemetry._handler._handled_elsewhere(record))

    def test_the_handler_skips_its_own_and_the_sdk_loggers(self):
        for name, level in (
            ("crank.telemetry", 30), ("opentelemetry.sdk", 30),
            ("django.server", 40), ("django.request", 30),
        ):
            telemetry._handler.handle(logging.LogRecord(name, level, "f", 1, "m", (), None))
        telemetry.stop()
        self.assertEqual(self.server.records(), [])

    def test_a_telemetry_failure_never_reaches_the_caller(self):
        broken = RuntimeError("broken")
        with mock.patch.object(monitoring, "record_log", side_effect=broken):
            logging.getLogger("crank.test_telemetry").warning("x")
        with mock.patch.object(telemetry._exporter, "add_log", side_effect=broken):
            telemetry.emit("crank_app", {"record_type": "heartbeat"})
        with mock.patch.object(monitoring, "record_error", side_effect=broken):
            telemetry.record_error(ValueError())
        with mock.patch.object(telemetry._exporter, "stop", side_effect=broken):
            exporter = telemetry._exporter
            telemetry.stop()
        self.assertFalse(telemetry.active())
        exporter.stop()

    def test_loading_the_middleware_restores_a_replaced_handler(self):
        # What a second ``django.setup()`` does with the production settings.
        with mock.patch.object(logging.getLogger(), "handlers", []):
            telemetry.TelemetryMiddleware(lambda request: None)
            self.assertEqual(logging.getLogger().handlers, [telemetry._handler])

    def test_installing_that_fails_warns_and_leaves_requests_alone(self):
        with mock.patch(
            "django.core.signals.got_request_exception.connect", side_effect=RuntimeError
        ):
            with self.assertLogs("crank.telemetry", "WARNING"):
                telemetry.install()

    def test_each_queue_holds_at_most_2048_records(self):
        exporter = telemetry._exporter
        with mock.patch.object(exporter, "_paused_until", time.monotonic() + 60):
            for _ in range(telemetry.QUEUE_LIMIT + 5):
                telemetry.emit("crank_app", {"record_type": "heartbeat"})
                telemetry.record_span("GET /", {}, 1, 2)
            self.assertEqual(len(exporter._logs), 2048)
            self.assertEqual(len(exporter._spans), 2048)
        telemetry.stop()
        self.assertEqual(len(self.server.records()), 2048)
        self.assertEqual(len(self.server.spans()), 2048)

    def test_spans_of_another_tracer_and_other_attributes_are_not_sent(self):
        provider = telemetry._exporter.provider
        with provider.get_tracer("django").start_as_current_span("GET /secret") as span:
            span.set_attribute("url.full", "secret")
        with provider.get_tracer("crank").start_as_current_span("GET /") as span:
            span.set_attribute("url.query", "secret")
            span.set_attribute("http.route", "/")
            span.add_event("secret")
            span.record_exception(ValueError("secret"))
        telemetry.stop()
        ((_, sent),) = self.server.spans()
        self.assertEqual(_values(sent.attributes), {"http.route": "/"})
        self.assertEqual(sent.parent_span_id, b"")
        self.assertNotIn(b"secret", self.server.requests[0][2])


class _FastExport:
    """A fake server, and a sender that does not make a test wait."""

    def setUp(self):
        self.server = FakeServer()
        self.addCleanup(self.server.close)
        self.addCleanup(telemetry.stop)
        for name, value in (("INTERVAL_SECONDS", 0.02), ("PAUSE_SECONDS", 0.1)):
            patcher = mock.patch.object(telemetry, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def start(self, url=None):
        with _environment(url or self.server.url):
            telemetry.start()
        return telemetry._exporter

    def heartbeat(self):
        telemetry.emit("crank_app", {"record_type": "heartbeat"})


class EndpointFailureTests(_FastExport, SimpleTestCase):
    """One warning when export starts failing, one when it recovers."""

    def test_each_failure_warns_once_then_once_on_recovery(self):
        for status, headers in (
            (401, {}), (500, {}), (503, {"Retry-After": "3600"}), (429, {"Retry-After": "3600"}),
        ):
            with self.subTest(status=status):
                self.server.status, self.server.headers = status, headers
                self.server.requests.clear()
                with self.assertLogs(level="WARNING") as logs:
                    exporter = self.start()
                    self.heartbeat()
                    _wait_for(lambda: exporter._failing)
                    for _ in range(3):
                        self.heartbeat()
                        time.sleep(0.15)
                    sent = len(self.server.requests)
                    self.server.status = 200
                    self.heartbeat()
                    _wait_for(lambda: not exporter._failing)
                    telemetry.stop()
                # No retry: at most one request for each pause.
                self.assertLessEqual(sent, 4)
                messages = [r.getMessage() for r in logs.records]
                self.assertEqual(len(messages), 2, messages)
                self.assertTrue(messages[0].startswith(FAILING))
                self.assertEqual(messages[1], RECOVERED)

    def test_an_error_the_sdk_would_retry_is_sent_once(self):
        # ``Retry-After`` is not read, so no answer is retried.
        for status in (429, 502, 503, 504):
            with self.subTest(status=status):
                self.server.status = status
                self.server.requests.clear()
                with self.assertLogs("crank.telemetry", "WARNING"):
                    exporter = self.start()
                    self.heartbeat()
                    _wait_for(lambda: exporter._failing and exporter._sending_since is None)
                    telemetry.stop()
                self.assertEqual(len(self.server.requests), 1)

    def test_a_failure_pauses_all_export(self):
        self.server.status = 500
        with mock.patch.object(telemetry, "PAUSE_SECONDS", 30.0):
            with self.assertLogs("crank.telemetry", "WARNING"):
                exporter = self.start()
                self.heartbeat()
                _wait_for(lambda: exporter._failing)
                telemetry.record_span("GET /", {}, 1, 2)
                telemetry.emit("crank_operation", {"event_name": "x"})
                time.sleep(0.2)
                telemetry.stop()
        self.assertEqual(len(self.server.requests), 1)

    def test_a_refused_connection_warns_once(self):
        with self.assertLogs(level="WARNING") as logs:
            exporter = self.start(_refused_url())
            self.heartbeat()
            _wait_for(lambda: exporter._failing)
            started = time.monotonic()
            telemetry.stop()
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(len(logs.records), 1)

    def test_a_hung_endpoint_costs_the_caller_nothing_and_the_exit_little(self):
        self.server.hang = True
        with mock.patch.object(telemetry, "BATCH_TIMEOUT_SECONDS", 30.0):
            with mock.patch.object(telemetry, "FLUSH_SECONDS", 0.3):
                with self.assertLogs(level="WARNING") as logs:
                    self.start()
                    started = time.monotonic()
                    for _ in range(1000):
                        self.heartbeat()
                    self.assertLess(time.monotonic() - started, 0.5)
                    _wait_for(lambda: self.server.requests)
                    started = time.monotonic()
                    telemetry.stop()
                    self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(len(logs.records), 1)
        self.assertIn(FAILING, logs.output[0])
        self.server.released.set()

    def test_the_batch_limit_is_two_seconds(self):
        self.server.hang = True
        with self.assertLogs("crank.telemetry", "WARNING"):
            exporter = self.start()
            self.heartbeat()
            started = time.monotonic()
            _wait_for(lambda: exporter._failing)
        self.assertGreater(time.monotonic() - started, 1.5)
        self.assertLess(time.monotonic() - started, 3.0)
        self.server.released.set()

    def test_the_sender_survives_an_error_of_its_own(self):
        exporter = self.start()
        with mock.patch.object(exporter, "_batches", side_effect=RuntimeError):
            with self.assertLogs("crank.telemetry", "WARNING"):
                self.heartbeat()
                _wait_for(lambda: exporter._failing)
        _wait_for(lambda: not exporter._failing)
        self.assertTrue(exporter._thread.is_alive())

    def test_large_queues_go_in_batches(self):
        with mock.patch.object(telemetry, "INTERVAL_SECONDS", 60.0):
            self.start()
            for _ in range(telemetry.BATCH_LIMIT + 1):
                self.heartbeat()
                telemetry.record_span("GET /", {}, 1, 2)
            telemetry.stop()
        self.assertEqual(len(self.server.requests), 4)


class HostileAnswerTests(_FastExport, SimpleTestCase):
    """Only the status line of an answer is read."""

    def send_one(self, exporter, server):
        """Send one record and wait until the sender is done with the answer."""
        started = time.monotonic()
        self.heartbeat()
        _wait_for(lambda: server.requests and exporter._sending_since is None, 5)
        self.assertLess(time.monotonic() - started, 5)

    def test_headers_are_never_read(self):
        # Each answer is one that ``http.client`` itself rejects or never
        # finishes, so an upgrade that reads headers again fails here.
        ok = b"HTTP/1.1 200 OK\r\n"
        large = b"".join(b"X-%d: %s\r\n" % (n, b"x" * 60000) for n in range(101))
        cookies = b"".join(b"Set-Cookie2: c%d=v\r\n" % n for n in range(101))
        for name, raw, endless in (
            ("large", ok + large + b"\r\n", None),
            ("one line too long", ok + b"X: " + b"x" * 70000 + b"\r\n\r\n", None),
            ("repeated", ok + b"X: y\r\n" * 101 + b"\r\n", None),
            ("Set-Cookie2", ok + cookies + b"\r\n", None),
            ("endless", ok, b"X: y\r\n" * 8192),
        ):
            with self.subTest(answer=name):
                server = self.server
                server.raw, server.endless = raw, endless
                server.requests.clear()
                server.written.clear()
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start()
                    self.send_one(exporter, server)
                    self.assertFalse(exporter._failing)
                    if endless:
                        _wait_for(lambda: server.written)
                        self.assertLess(server.written[0], UNREAD_BYTES)
                    session = exporter._log_exporters["crank_app"]._client._transport._session
                    self.assertEqual(len(session.cookies), 0)
                    telemetry.stop()
                warn.assert_not_called()

    def test_an_interim_or_unknown_answer_is_a_failure_and_is_read_once(self):
        interim = b"HTTP/1.1 100 Continue\r\n\r\n"
        for name, raw, endless in (
            ("endless 100 Continue", interim, interim * 4096),
            ("switching protocols", b"HTTP/1.1 101 Switching Protocols\r\n\r\n", None),
            ("unknown protocol", b"HTTP/2.0 200 OK\r\n\r\n", None),
            ("status line too long", b"HTTP/1.1 200 " + b"x" * 70000 + b"\r\n\r\n", None),
        ):
            with self.subTest(answer=name):
                server = self.server
                server.raw, server.endless = raw, endless
                server.requests.clear()
                server.written.clear()
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start()
                    self.send_one(exporter, server)
                    self.assertTrue(exporter._failing)
                    if endless:
                        _wait_for(lambda: server.written)
                        self.assertLess(server.written[0], UNREAD_BYTES)
                    telemetry.stop()
                self.assertEqual(warn.call_count, 1)

    def test_a_connection_with_unread_bytes_is_never_reused(self):
        session = telemetry._session()
        self.addCleanup(session.close)
        self.server.headers = {"X-Unread": "y"}
        response = session.post(self.server.url, timeout=5)
        self.assertTrue(response.raw._original_response.will_close is True)
        self.assertEqual(dict(response.headers), {})
        self.assertEqual(response.status_code, 200)

    def test_headers_are_not_read_over_tls(self):
        with tempfile.TemporaryDirectory() as directory:
            certificate = _serve_tls(self.server, Path(directory))
            self.server.raw = b"HTTP/1.1 200 OK\r\n" + b"X: y\r\n" * 101 + b"\r\n"
            url = self.server.url.replace("http://", "https://")
            with mock.patch.dict(os.environ, {"OTEL_EXPORTER_OTLP_CERTIFICATE": certificate}):
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start(url)
                    self.send_one(exporter, self.server)
                    self.assertFalse(exporter._failing)
                    telemetry.stop()
        warn.assert_not_called()

    def test_no_body_is_read_whatever_the_answer(self):
        chunk = b"x" * 65536
        elsewhere = {"Location": "/elsewhere"}
        huge = {"Content-Length": str(10**12)}
        compressed = {"Content-Encoding": "gzip"}
        for name, status, headers, body, delay, failing in (
            ("endless", 200, {}, chunk, 0, False),
            ("huge", 200, huge, chunk, 0, False),
            ("gzip", 200, compressed, gzip.compress(bytes(2**24)), 0, False),
            ("slow", 200, {}, b"x", 0.05, False),
            ("slow gzip", 200, compressed, b"\x1f", 0.05, False),
            ("moved", 302, elsewhere, chunk, 0, True),
            ("temporary", 307, elsewhere, chunk, 0, True),
            ("no location", 302, {}, chunk, 0, True),
            ("error", 500, {}, chunk, 0, True),
        ):
            with self.subTest(answer=name):
                server = self.server
                server.status, server.headers = status, headers
                server.endless, server.delay = body, delay
                server.requests.clear()
                server.written.clear()
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start()
                    started = time.monotonic()
                    self.heartbeat()
                    # The server only stops writing once the client has closed.
                    _wait_for(lambda: server.written)
                    self.assertLess(time.monotonic() - started, 5)
                    _wait_for(lambda: exporter._sending_since is None)
                    self.assertEqual(exporter._failing, failing)
                    telemetry.stop()
                self.assertLess(server.written[0], UNREAD_BYTES)
                self.assertEqual(warn.call_count, int(failing))
                # A redirect is not followed.
                self.assertEqual([t for t, _, _ in server.requests], ["/api/default/v1/logs"])

    def test_cookies_are_neither_kept_nor_sent_back(self):
        self.server.headers = {"Set-Cookie": "id=" + "c" * 4000}
        exporter = self.start()
        for sent in (1, 2, 3):
            self.heartbeat()
            _wait_for(lambda: len(self.server.requests) == sent)
        telemetry.stop()
        self.assertEqual([h["Cookie"] for _, h, _ in self.server.requests], [None] * 3)
        session = exporter._log_exporters["crank_app"]._client._transport._session
        self.assertEqual(len(session.cookies), 0)

    def test_a_bad_header_neither_loops_nor_reaches_the_console(self):
        for name, raw, source in (
            (
                "no colon",
                b"HTTP/1.1 200 OK\r\nnot a header\r\nContent-Length: 0\r\n\r\n",
                "urllib3.connection",
            ),
            (
                "length and chunked",
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n"
                b"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
                "urllib3.response",
            ),
        ):
            with self.subTest(answer=name):
                self.server.raw = raw
                source = logging.getLogger(source)
                with mock.patch.object(source, "disabled", False):
                    # A client that parses the headers does complain.
                    with self.assertLogs(source, "WARNING"):
                        requests.post(self.server.url, timeout=5)
                    self.server.requests.clear()
                    exporter = self.start()
                    with self.assertNoLogs("urllib3", "WARNING"):
                        self.heartbeat()
                        _wait_for(lambda: self.server.requests)
                        time.sleep(0.3)
                    self.assertEqual(len(self.server.requests), 1)
                    self.assertFalse(exporter._failing)
                    telemetry.stop()

    def test_what_the_sender_thread_logs_is_not_sent(self):
        exporter = self.start()
        sending = exporter._log_exporters["crank_app"]
        export = sending.export

        def noisy(batch):
            logging.getLogger("urllib3.connection").warning("from the sender")
            return export(batch)

        with mock.patch.object(sending, "export", side_effect=noisy), mock.patch.object(
            logging.getLogger(), "handlers", [telemetry._handler]
        ), mock.patch.object(logging.getLogger("urllib3.connection"), "disabled", False):
            self.heartbeat()
            _wait_for(lambda: self.server.requests)
            time.sleep(0.3)
        self.assertEqual(len(self.server.requests), 1)

    def test_a_batch_stuck_in_flight_is_reported_once(self):
        # A span and a record each notice it: a command may only have records.
        for name, notice in (
            ("span", lambda: telemetry.record_span("GET /", {}, 1, 2)),
            ("record", self.heartbeat),
        ):
            with self.subTest(noticed_by=name):
                self.server.hang = True
                self.server.released.clear()
                self.server.requests.clear()
                with mock.patch.object(telemetry, "BATCH_TIMEOUT_SECONDS", 30.0):
                    with mock.patch.object(telemetry, "STUCK_SECONDS", 0.2):
                        with self.assertLogs("crank.telemetry", "WARNING") as logs:
                            exporter = self.start()
                            self.heartbeat()
                            _wait_for(lambda: self.server.requests)
                            self.heartbeat()
                            self.assertFalse(exporter._failing)
                            time.sleep(0.25)
                            notice()
                            self.assertTrue(exporter._failing)
                            self.heartbeat()
                            self.server.hang = False
                            self.server.released.set()
                            _wait_for(lambda: not exporter._failing)
                            telemetry.stop()
                messages = [r.getMessage() for r in logs.records]
                self.assertEqual(len(messages), 2, messages)
                self.assertTrue(messages[0].startswith(FAILING))
                self.assertEqual(messages[1], RECOVERED)

    def test_one_failing_signal_neither_starves_the_other_nor_recovers_early(self):
        def span():
            telemetry.record_span("GET /", {}, 1, 2)

        def record(stream):
            return functools.partial(telemetry.emit, stream, {"record_type": "heartbeat"})

        senders = {
            "traces": span,
            "crank_app": record("crank_app"),
            "crank_operation": record("crank_operation"),
        }
        for broken, healthy in (
            ("traces", "crank_app"),
            ("crank_app", "traces"),
            ("crank_operation", "crank_app"),
            ("crank_app", "crank_operation"),
        ):
            with self.subTest(broken=broken, healthy=healthy):
                key = "/v1/traces" if broken == "traces" else broken
                self.server.statuses = {key: 500}
                self.server.requests.clear()

                def sent(signal):
                    return sum(
                        t.endswith("/v1/traces")
                        if signal == "traces"
                        else h["stream-name"] == signal and t.endswith("/v1/logs")
                        for t, h, _ in list(self.server.requests)
                    )

                def more():
                    # The failing one is always first in the queue.
                    senders[broken]()
                    senders[healthy]()

                def keep_sending(condition):
                    _wait_for(lambda: more() or condition())

                with self.assertLogs("crank.telemetry", "WARNING") as logs:
                    exporter = self.start()
                    keep_sending(lambda: sent(broken) >= 4 and sent(healthy) >= 3)
                    self.assertTrue(exporter._failing)
                    self.server.statuses = {}
                    keep_sending(lambda: not exporter._failing)
                    telemetry.stop()
                messages = [r.getMessage() for r in logs.records]
                self.assertEqual(len(messages), 2, messages)
                self.assertEqual(messages[1], RECOVERED)

    def test_a_healthy_signal_alone_does_not_report_recovery(self):
        self.server.statuses = {"/v1/traces": 500}
        with self.assertLogs("crank.telemetry", "WARNING") as logs:
            exporter = self.start()
            telemetry.record_span("GET /", {}, 1, 2)
            _wait_for(lambda: exporter._failing)
            for sent in range(2, 7):
                self.heartbeat()
                _wait_for(lambda: len(self.server.requests) == sent)
            _wait_for(lambda: exporter._sending_since is None)
            time.sleep(0.2)
            self.assertTrue(exporter._failing)
            telemetry.stop()
        self.assertEqual(len(logs.records), 1)

    def test_an_outage_ends_without_another_record_for_every_signal(self):
        def heartbeat_and_span():
            self.heartbeat()
            telemetry.record_span("GET /", {}, 1, 2)

        def all_tried():
            heartbeat_and_span()
            streams = {h["stream-name"] for _, h, _ in list(self.server.requests)}
            return streams == {telemetry.TRACE_STREAM, *telemetry.LOG_STREAMS}

        def recovered():
            heartbeat_and_span()
            return not exporter._failing

        self.server.status = 500
        with mock.patch.object(telemetry, "HEARTBEAT_SECONDS", 0.5):
            with self.assertLogs("crank.telemetry", "WARNING") as logs:
                exporter = self.start()
                telemetry.emit("crank_operation", {"event_name": "x"})
                _wait_for(lambda: exporter._failing)
                _wait_for(all_tried)
                self.server.status = 200
                # No ``crank_operation`` record is written again.
                _wait_for(recovered)
                self.assertEqual(exporter._broken, set())
                self.server.status = 500
                self.heartbeat()
                _wait_for(lambda: exporter._failing)
                telemetry.stop()
        messages = [r.getMessage() for r in logs.records]
        self.assertEqual(len(messages), 3, messages)
        self.assertTrue(messages[0].startswith(FAILING))
        self.assertEqual(messages[1], RECOVERED)
        self.assertTrue(messages[2].startswith(FAILING))

    def test_a_stream_that_keeps_failing_is_not_reported_as_recovered(self):
        self.server.statuses = {"crank_operation": 500}
        with mock.patch.object(telemetry, "HEARTBEAT_SECONDS", 1.0):
            with self.assertLogs("crank.telemetry", "WARNING") as logs:
                exporter = self.start()
                # Well past the quiet spell that would end an outage.
                until = time.monotonic() + 2.5
                again = 0.0
                while time.monotonic() < until:
                    # Seldom enough that some passes hold only healthy records.
                    if time.monotonic() >= again:
                        telemetry.emit("crank_operation", {"event_name": "x"})
                        again = time.monotonic() + 0.3
                    self.heartbeat()
                    time.sleep(0.02)
                self.assertTrue(exporter._failing)
                telemetry.stop()
        self.assertEqual(len(logs.records), 1, logs.output)

    def test_a_quiet_spell_needs_a_delivery_and_forgets_the_broken_signal(self):
        with mock.patch.object(telemetry, "INTERVAL_SECONDS", 60.0):
            with mock.patch.object(telemetry, "PAUSE_SECONDS", 0.0):
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start()
                    self.server.statuses = {"crank_operation": 500}
                    telemetry.emit("crank_operation", {"event_name": "x"})
                    exporter._flush()
                    self.server.statuses = {}
                    # As if the quiet spell had passed.
                    exporter._paused_until -= telemetry.HEARTBEAT_SECONDS + 1
                    # Nothing is queued, so nothing shows that export works.
                    exporter._flush()
                    self.assertTrue(exporter._failing)
                    self.heartbeat()
                    exporter._flush()
                    self.assertFalse(exporter._failing)
                    # Another signal's short outage ends at its next delivery.
                    self.server.statuses = {"crank_app": 500}
                    self.heartbeat()
                    exporter._flush()
                    self.assertTrue(exporter._failing)
                    self.server.statuses = {}
                    self.heartbeat()
                    exporter._flush()
                    self.assertFalse(exporter._failing)
                    telemetry.stop()
        self.assertEqual(warn.call_count, 4, warn.call_args_list)

    def test_a_signal_that_works_again_before_another_fails_has_recovered(self):
        with mock.patch.object(telemetry, "INTERVAL_SECONDS", 60.0):
            with mock.patch.object(telemetry, "PAUSE_SECONDS", 0.0):
                with mock.patch.object(telemetry, "_warn") as warn:
                    exporter = self.start()
                    self.server.statuses = {"crank_app": 500}
                    self.heartbeat()
                    exporter._flush()
                    # In one pass the records now get through and the span fails.
                    self.server.statuses = {"/v1/traces": 500}
                    exporter._logs_first = True
                    self.heartbeat()
                    telemetry.record_span("GET /", {}, 1, 2)
                    exporter._flush()
                    self.server.statuses = {}
                    telemetry.record_span("GET /", {}, 1, 2)
                    exporter._flush()
                    self.assertFalse(exporter._failing)
                    telemetry.stop()
        self.assertEqual(warn.call_args.args, (RECOVERED,))

class EnvironmentTests(_FastExport, SimpleTestCase):
    """Variables the SDK and ``requests`` read change nothing that matters."""

    def assert_sent_as_configured(self):
        self.heartbeat()
        telemetry.record_span("GET /", {}, 1, 2)
        telemetry.stop()
        credentials = base64.b64encode(f"crank:{TOKEN}".encode()).decode()
        self.assertEqual(
            [h["Authorization"] for _, h, _ in self.server.requests],
            [f"Basic {credentials}"] * 2,
        )
        expected = {"service.name": "crank", "service.version": release.git_sha()}
        ((resource, _),) = self.server.spans()
        ((_, log_resource, _),) = self.server.records()
        self.assertEqual((resource, log_resource), (expected, expected))

    def test_a_proxy_receives_nothing(self):
        proxy = FakeServer()
        self.addCleanup(proxy.close)
        address = proxy.url.removesuffix("/api/default")
        variables = {name: address for name in ("HTTP_PROXY", "http_proxy", "ALL_PROXY")}
        with mock.patch.dict(os.environ, {**variables, "NO_PROXY": "", "no_proxy": ""}):
            self.start()
            self.assert_sent_as_configured()
        self.assertEqual(proxy.requests, [])

    def test_surprising_sdk_variables_change_nothing_that_matters(self):
        headers = "Authorization=Basic%20other,stream-name=other"
        with mock.patch.dict(os.environ, {
            "OTEL_EXPORTER_OTLP_HEADERS": headers,
            "OTEL_EXPORTER_OTLP_TRACES_HEADERS": headers,
            "OTEL_EXPORTER_OTLP_LOGS_HEADERS": headers,
            "OTEL_RESOURCE_ATTRIBUTES": "user.name=someone,service.name=other",
            "OTEL_SERVICE_NAME": "other",
            "OTEL_TRACES_SAMPLER": "always_off",
        }):
            self.start()
            self.assert_sent_as_configured()


class FrameTests(SimpleTestCase):
    def frames(self, call):
        try:
            call()
        except LookupError as error:
            return monitoring._exception_attributes(error)["frames"].split("\n")

    def library(self, depth):
        """A function that raises ``depth`` frames deep in an installed package."""
        scope = {}
        source = "def dive(n):\n    if not n:\n        raise LookupError\n    dive(n - 1)\n"
        # The leading "<" keeps coverage from looking for the file.
        exec(compile(source, "<x>/site-packages/package/module.py", "exec"), scope)
        # Not a lambda: that would be a crank frame of its own.
        return functools.partial(scope["dive"], depth - 1)

    def test_the_innermost_crank_frame_replaces_the_oldest_of_six(self):
        frames = self.frames(self.library(9))
        self.assertEqual(len(frames), 6)
        self.assertTrue(frames[0].startswith("crank/tests/test_telemetry.py:"), frames)
        self.assertTrue(frames[0].endswith(":frames"), frames)
        self.assertTrue(all(f.startswith("package/module.py:") for f in frames[1:]))

    def test_a_trace_with_no_crank_frame_is_left_as_it_is(self):
        try:
            self.library(9)()
        except LookupError as error:
            trace = error.__traceback__.tb_next
            frames = monitoring._exception_attributes(
                LookupError().with_traceback(trace)
            )["frames"].split("\n")
        self.assertEqual(len(frames), 6)
        self.assertTrue(all(f.startswith("package/module.py:") for f in frames), frames)

    def test_the_query_counter_takes_no_frame(self):
        def query():
            telemetry._QueryCounter()(
                lambda *args: self.library(1)(), "SELECT 1", (), False, {}
            )

        self.assertNotIn("crank/telemetry.py", "".join(self.frames(query)))


class StartupErrorTests(ExportingMixin, SimpleTestCase):
    def test_an_error_before_monitoring_can_be_imported_sends_its_type_only(self):
        real = builtins.__import__

        def broken(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "crank.services" and "monitoring" in (fromlist or ()):
                raise ImportError("Django did not start")
            return real(name, globals, locals, fromlist, level)

        class Odd(Exception):
            pass

        with mock.patch.object(builtins, "__import__", broken):
            __import__("os")  # Every other import still works.
            telemetry.record_error(KeyError("secret"), route="/x/", method="GET")
            telemetry.record_error(Odd("secret"))
        telemetry.stop()
        first, second = self.server.of_type("error")
        self.assertEqual(first, {"record_type": "error", "exception_type": "KeyError"})
        self.assertTrue(second["exception_type"].startswith("crank.tests.test_telemetry."))


class ManageTests(SimpleTestCase):
    def run_main(self, argv, run_main=None, error=None):
        with mock.patch.dict(os.environ), mock.patch.object(sys, "argv", ["manage.py", *argv]):
            os.environ.pop("RUN_MAIN", None)
            if run_main:
                os.environ["RUN_MAIN"] = run_main
            with mock.patch(
                "django.core.management.execute_from_command_line", side_effect=error
            ) as execute, mock.patch.multiple(
                telemetry, start=mock.DEFAULT, stop=mock.DEFAULT, record_error=mock.DEFAULT
            ) as patched:
                try:
                    manage.main()
                finally:
                    self.patched = patched
                    execute.assert_called_once()

    def test_the_reloader_parent_starts_no_exporter(self):
        for argv, run_main, starts in (
            (["runserver", "0.0.0.0:8080"], None, False),
            (["runserver"], "true", True),
            (["runserver", "--noreload"], None, True),
            (["agent_noop"], None, True),
            ([], None, True),
        ):
            with self.subTest(argv=argv, run_main=run_main):
                self.run_main(argv, run_main)
                self.assertEqual(self.patched["start"].called, starts)
                self.patched["stop"].assert_called_once_with()
                self.patched["record_error"].assert_not_called()

    def test_an_unhandled_error_is_recorded_and_still_raised(self):
        error = RuntimeError("secret")
        with self.assertRaises(RuntimeError):
            self.run_main(["agent_noop"], error=error)
        self.patched["record_error"].assert_called_once_with(error)
        self.patched["stop"].assert_called_once_with()

    def test_an_exit_is_not_an_error(self):
        with self.assertRaises(SystemExit):
            self.run_main(["agent_noop"], error=SystemExit(1))
        self.patched["record_error"].assert_not_called()
        self.patched["stop"].assert_called_once_with()


class ReleaseTests(SimpleTestCase):
    def test_the_release_file_is_the_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "RELEASE"
            with mock.patch.dict(os.environ, {}, clear=True):
                with mock.patch.object(release, "_RELEASE_FILE", file):
                    self.assertEqual(release.git_sha(), "unknown")
                    file.write_text("0" * 40 + "\n", encoding="utf-8")
                    self.assertEqual(release.git_sha(), "0" * 40)
                    os.environ["GIT_SHA"] = "from-the-environment"
                    self.assertEqual(release.git_sha(), "from-the-environment")
                    del os.environ["GIT_SHA"]
                    file.write_text("<not a commit>", encoding="utf-8")
                    self.assertEqual(release.git_sha(), "unknown")

    def test_the_image_build_writes_it(self):
        workflow = (REPO_ROOT / ".github/workflows/build-image.yml").read_text(encoding="utf-8")
        self.assertLess(
            workflow.index("git rev-parse HEAD > RELEASE"),
            workflow.index("docker/build-push-action"),
        )
        self.assertEqual(release._RELEASE_FILE, REPO_ROOT / "RELEASE")


class SourcePathTests(SimpleTestCase):
    def test_a_path_never_says_where_the_code_is_installed(self):
        for given, expected in (
            ("/usr/lib/python3.13/site-packages/django/db/utils.py", "django/db/utils.py"),
            (str(REPO_ROOT / "crank/urls.py"), "crank/urls.py"),
            ("/home/someone/private/script.py", "script.py"),
        ):
            self.assertEqual(monitoring._source_path(given), expected)

    def test_an_exception_type_outside_builtins_keeps_its_module(self):
        class Odd(Exception):
            pass

        name = monitoring._exception_attributes(Odd())["exception_type"]
        self.assertTrue(name.startswith("crank.tests.test_telemetry."))


# In new processes, with production settings ------------------------------------

_SETTINGS = """\
from crank.settings import *

DATABASES = {{"default": {{"ENGINE": "django.db.backends.sqlite3", "NAME": {db!r}}}}}
ROOT_URLCONF = "scratch_app.urls"
INSTALLED_APPS = [*INSTALLED_APPS, "scratch_app"]
"""

_URLS = """\
import logging

from django.db import connection
from django.urls import path
from django.views.decorators.csrf import csrf_exempt

from crank.urls import urlpatterns as crank_patterns


@csrf_exempt
def boom(request, value):
    with connection.cursor() as cursor:
        cursor.execute("SELECT %s AS sqlsecretcolumn", ["sqlsecretparameter"])
    logger = logging.getLogger("scratch")
    logger.warning("logsecretmessage %s", request.POST.get("field"))
    logging.getLogger("users").error("usersecret %s", value)
    logging.getLogger("django.security.DisallowedHost").error(
        "Invalid HTTP_HOST header: %r", "hostnamesecret.example"
    )
    logging.getLogger("django.db.backends").warning(
        "(%s) %s", "SELECT sqlsecretcolumn", ["sqlsecretparameter"]
    )
    logging.getLogger("django.request").error("requestsecret %s", request.path)
    raise ValueError("exceptionsecret " + value + request.POST.get("field", ""))


urlpatterns = [
    path("boom/<str:value>/", boom),
    *crank_patterns,
]
"""

_COMMAND = """\
import logging

from django.core.management.base import BaseCommand
from django.db import connection


class Command(BaseCommand):
    def handle(self, *args, **options):
        logging.getLogger("scratch.command").warning("commandlogsecret")
        with connection.cursor() as cursor:
            cursor.execute("SELECT %s AS sqlsecretcolumn", ["sqlsecretparameter"])
        raise RuntimeError("commandsecret " + " ".join(["exceptionsecret"]))
"""


class ScratchProject:
    """A scratch settings module that adds a failing view and command."""

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        for name, text in (
            ("scratch_settings.py", _SETTINGS.format(db=str(self.scratch / "db.sqlite3"))),
            ("scratch_app/__init__.py", ""),
            ("scratch_app/urls.py", _URLS),
            ("scratch_app/management/__init__.py", ""),
            ("scratch_app/management/commands/__init__.py", ""),
            ("scratch_app/management/commands/boom.py", _COMMAND),
        ):
            file = self.scratch / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(text, encoding="utf-8")
        self.env = dict(
            os.environ,
            ENV="prod",
            PYTHONPATH=os.pathsep.join(
                filter(None, [str(self.scratch), os.environ.get("PYTHONPATH")])
            ),
            DJANGO_SETTINGS_MODULE="scratch_settings",
            SECRET_KEY="test-only-not-a-secret",
            AGENT_RUN_ENABLED="true",
            AGENT_NOOP_ENABLED="true",
        )
        for name in (telemetry.ENDPOINT_VARIABLE, telemetry.TOKEN_VARIABLE, "RUN_MAIN"):
            self.env.pop(name, None)

    def export_to(self, url):
        self.env[telemetry.ENDPOINT_VARIABLE] = url
        self.env[telemetry.TOKEN_VARIABLE] = TOKEN

    def manage(self, *args, status=0):
        result = subprocess.run(
            [sys.executable, "manage.py", *args],
            cwd=REPO_ROOT, env=self.env, capture_output=True, text=True, timeout=300,
        )
        self.assertEqual(result.returncode, status, result.stderr[-3000:])
        return result.stdout + result.stderr

    def serve(self):
        """Start ``runserver`` with its reloader, as the image does."""
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.log = self.scratch / "runserver.log"
        with self.log.open("w") as output:
            server = subprocess.Popen(
                [sys.executable, "manage.py", "runserver", f"127.0.0.1:{self.port}"],
                cwd=REPO_ROOT, env=self.env, stdout=output, stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        self.addCleanup(server.wait, 30)
        self.addCleanup(_kill_group, server.pid)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline and server.poll() is None:
            try:
                return self.request("GET", "/no-such-page/")
            except OSError:
                time.sleep(0.2)
        self.fail(self.log.read_text(encoding="utf-8")[-3000:])

    def request(self, method, target, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.request(method, target, body=body, headers=headers or {})
            response = conn.getresponse()
            response.read()
            return response.status
        finally:
            conn.close()


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


class RawBytesTests(ScratchProject, SimpleTestCase):
    """Nothing a visitor typed or a query held is in the bytes that are sent."""

    def test_requests_and_commands_send_no_user_data(self):
        server = FakeServer()
        self.addCleanup(server.close)
        self.export_to(server.url)
        self.manage("migrate", "--noinput")
        self.manage("boom", status=1)
        self.serve()
        trace = "abad1dea" * 4
        hostile = {
            "Cookie": "sessionid=cookiesecret; csrftoken=" + "c" * 32,
            "User-Agent": "agentsecret/1.0",
            "Referer": "https://referersecret.example/",
            "X-Secret-Header": "headersecret",
            "Authorization": "Bearer bearersecret",
            "traceparent": f"00-{trace}-{'f00dfeed' * 2}-01",
            "tracestate": "vendor=statesecret",
            "Host": "hostsecret.example",
        }
        requests = (
            ("GET", "/accounts/google/login/callback/?code=oauthcodesecret&state=oauthstatesecret"),
            ("GET", "/help/?q=typedquerysecret"),
            ("GET", "/api/job-matches/987654321/?token=querysecret"),
            ("GET", "/no-such-page/pathsecret/"),
            ("METHODSECRET", "/help/"),
        )
        for method, target in requests:
            self.request(method, target, headers=hostile)
        status = self.request(
            "POST", "/boom/pathvaluesecret/?q=querysecret", body="field=formsecret",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        self.assertEqual(status, 500, self.log.read_text(encoding="utf-8")[-3000:])
        _wait_for(
            lambda: any(a.get("method") == "POST" for a in server.of_type("error"))
            and len(server.spans()) >= 5,
            30,
        )

        sent = b"".join(body for _, _, body in server.requests)
        for marker in (
            b"secret", b"987654321", b"SELECT", b"METHODSECRET", bytes.fromhex(trace),
            trace.encode(), b"f00dfeed", bytes.fromhex("f00dfeed"), TOKEN.encode(),
        ):
            self.assertNotIn(marker.lower(), sent.lower(), marker)

        # The check above is only worth something if the records did arrive.
        errors = {a["exception_type"]: a for a in server.of_type("error")}
        # The callback fails here because no Google application is configured.
        oauth = "allauth.socialaccount.models.SocialApp.DoesNotExist"
        self.assertEqual(set(errors), {"RuntimeError", "ValueError", oauth})
        self.assertEqual(errors[oauth]["route"], "/accounts/google/login/callback/")
        self.assertEqual(errors["ValueError"]["route"], "/boom/<str:value>/")
        self.assertEqual(len(server.of_type("error")), 3)
        logged = {a["logger"] for a in server.of_type("log")}
        # "scratch.command" is logged by a command, which loads no middleware.
        self.assertLessEqual(
            {
                "scratch", "scratch.command", "users", "django.security.DisallowedHost",
                "django.db.backends", "django.request",
            },
            logged,
        )
        # runserver's access log repeats django.request, and 404s are not errors.
        self.assertNotIn("django.server", logged)
        self.assertEqual(
            [a["level"] for a in server.of_type("log") if a["logger"] == "django.request"],
            ["ERROR"],
        )
        routes = {_values(span.attributes)["http.route"] for _, span in server.spans()}
        self.assertLessEqual(
            {"/help/", "/boom/<str:value>/", "/accounts/google/login/callback/",
             "/api/job-matches/<int:match_id>/"},
            routes,
        )


class DeadEndpointTests(ScratchProject, SimpleTestCase):
    def timed(self):
        started = time.monotonic()
        output = self.manage("agent_noop")
        return time.monotonic() - started, output

    def test_a_command_ends_at_most_three_seconds_later(self):
        self.manage("migrate", "--noinput")
        baseline = max(self.timed()[0] for _ in range(2))
        hung = FakeServer()
        hung.hang = True
        self.addCleanup(hung.close)
        cases = {"refused": _refused_url(), "hung": hung.url}
        for status, headers in (
            (401, {}), (500, {}), (503, {"Retry-After": "3600"}),
        ):
            server = FakeServer()
            server.status, server.headers = status, headers
            self.addCleanup(server.close)
            cases[status] = server.url
        for name, url in cases.items():
            with self.subTest(endpoint=name):
                self.export_to(url)
                elapsed, output = self.timed()
                self.assertLess(elapsed - baseline, 3.0)
                self.assertIn("noop: succeeded", output)
                self.assertEqual(output.count(FAILING), 1, output[-3000:])
                self.assertNotIn(TOKEN, output)

    def test_a_server_answers_as_usual(self):
        self.export_to(_refused_url())
        self.manage("migrate", "--noinput")
        self.assertEqual(self.serve(), 404)
        slowest = 0
        for _ in range(8):
            started = time.monotonic()
            self.assertEqual(self.request("GET", "/help/"), 200)
            slowest = max(slowest, time.monotonic() - started)
            time.sleep(0.5)
        self.assertLess(slowest, 2)
        log = self.log.read_text(encoding="utf-8")
        self.assertEqual(log.count(FAILING), 1, log[-3000:])


_BLOCKED = "raise ImportError('opentelemetry is blocked')\n"

_PROBE = """\
import sys, threading
sys.path.insert(0, {root!r})
from crank import telemetry
telemetry.start()
import django
django.setup()
from django.test import Client
print(Client().get("/no-such-page/").status_code, telemetry.active())
print(sorted(m for m in sys.modules if m.startswith("opentelemetry")))
print(threading.active_count())
telemetry.stop()
"""


_LOGGERS_PROBE = """\
import logging, sys
sys.path.insert(0, {root!r})
from crank import telemetry
telemetry.start()
import django
django.setup()
# The second setup, which ``runserver`` causes; it also loads the middleware.
import crank.wsgi
for name, level in (
    ("crank.probe", 30), ("users", 40), ("django", 30), ("django.security.probe", 30),
    ("django.db.backends", 30), ("django.db.backends.schema", 40),
    ("django.request", 40), ("django.request", 30), ("django.server", 40),
):
    logging.getLogger(name).log(level, "messagesecret %s", "argumentsecret")
telemetry.stop()
"""


class DjangoLoggerTests(ScratchProject, SimpleTestCase):
    def test_each_event_is_one_record_under_every_logging_setting(self):
        for environment in ("dev", "staging", "prod"):
            with self.subTest(environment=environment):
                server = FakeServer()
                self.addCleanup(server.close)
                self.export_to(server.url)
                self.env["ENV"] = environment
                result = subprocess.run(
                    [sys.executable, "-c", _LOGGERS_PROBE.format(root=str(REPO_ROOT))],
                    cwd=REPO_ROOT, env=self.env, capture_output=True, text=True,
                    timeout=300,
                )
                self.assertEqual(result.returncode, 0, result.stderr[-3000:])
                expected = [
                    ("crank.probe", "WARNING"),
                    ("django", "WARNING"),
                    ("django.db.backends", "WARNING"),
                    ("django.db.backends.schema", "ERROR"),
                    ("django.request", "ERROR"),
                    ("django.security.probe", "WARNING"),
                ]
                # The second setup disables "users" under the dev settings, so
                # it is not printed there either.
                if environment != "dev":
                    expected.append(("users", "ERROR"))
                self.assertEqual(
                    sorted((a["logger"], a["level"]) for a in server.of_type("log")),
                    expected,
                )
                sent = b"".join(body for _, _, body in server.requests)
                self.assertNotIn(b"secret", sent)


class StartupTests(ScratchProject, SimpleTestCase):
    def probe(self):
        result = subprocess.run(
            [sys.executable, "-c", _PROBE.format(root=str(REPO_ROOT))],
            cwd=REPO_ROOT, env=self.env, capture_output=True, text=True, timeout=300,
        )
        self.assertEqual(result.returncode, 0, result.stderr[-3000:])
        return result.stdout.splitlines(), result.stderr

    def test_without_configuration_nothing_is_loaded_started_or_logged(self):
        server = FakeServer()
        self.addCleanup(server.close)
        baseline = self.probe()
        self.env[telemetry.ENDPOINT_VARIABLE] = server.url
        self.env[telemetry.TOKEN_VARIABLE] = "  "
        lines, errors = self.probe()
        self.assertEqual(lines, ["404 False", "[]", "1"])
        self.assertNotIn("telemetry", errors)
        self.assertEqual((lines, errors.count("\n")), (baseline[0], baseline[1].count("\n")))
        self.assertEqual(server.requests, [])

    def test_a_start_that_django_fails_sends_the_type_of_the_error(self):
        server = FakeServer()
        self.addCleanup(server.close)
        self.export_to(server.url)
        with (self.scratch / "scratch_settings.py").open("a", encoding="utf-8") as settings:
            settings.write('INSTALLED_APPS += ["missing_secret_app"]\n')
        self.manage("agent_noop", status=1)
        self.assertEqual(
            server.of_type("error"),
            [{"record_type": "error", "exception_type": "ModuleNotFoundError"}],
        )
        self.assertEqual(len(server.records()), 1)

    def test_an_invalid_sdk_limit_leaves_export_off_with_one_warning(self):
        server = FakeServer()
        self.addCleanup(server.close)
        self.export_to(server.url)
        self.env["OTEL_ATTRIBUTE_COUNT_LIMIT"] = "many"
        lines, errors = self.probe()
        self.assertEqual(lines[0], "404 False")
        self.assertEqual(errors.count("telemetry export is off"), 1, errors[-3000:])
        self.assertEqual(server.requests, [])

    def test_without_the_sdk_the_app_starts_and_serves_with_one_warning(self):
        blocked = self.scratch / "opentelemetry"
        blocked.mkdir()
        (blocked / "__init__.py").write_text(_BLOCKED, encoding="utf-8")
        self.export_to("http://127.0.0.1:1/api/default")
        self.manage("migrate", "--noinput")
        self.assertIn("noop: succeeded", self.manage("agent_noop"))
        self.assertEqual(self.serve(), 404)
        self.assertEqual(self.request("GET", "/help/"), 200)
        log = self.log.read_text(encoding="utf-8")
        self.assertEqual(log.count("telemetry export is off"), 1, log[-3000:])
        self.assertIn("ImportError", log)
