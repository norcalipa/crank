# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""The single exit for telemetry records: OTLP over HTTP to OpenObserve.

``crank.services.monitoring`` and ``crank.services.agent_runs`` decide what may
leave the process; this module only carries it. It sits outside
``crank.services`` so that it can be imported before Django is ready.

Export is off unless both ``OTEL_EXPORTER_OTLP_ENDPOINT`` and
``OPENOBSERVE_INGEST_TOKEN`` are set. While it is off, no SDK module is
imported, no thread is started and nothing is logged.

Telemetry never slows or breaks its caller. Records go into bounded queues and
one daemon thread sends them. Each socket operation gets two seconds, only the
status line of an answer is read, a batch is never kept for a later
attempt, one failure pauses all export in the process, and the flush at exit is
bounded.
"""

from __future__ import annotations

import base64
import collections
import logging
import math
import os
import sys
import threading
import time
from contextlib import ExitStack
from typing import Any, Mapping

ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_ENDPOINT"
TOKEN_VARIABLE = "OPENOBSERVE_INGEST_TOKEN"
# The HTTP Basic user name. OpenObserve finds an ingestion token by its value and
# organization, so a token created under another name (crank-2) works with it.
TOKEN_NAME = "crank"

TRACE_STREAM = "crank"
LOG_STREAMS = ("crank_operation", "crank_app")
TRACER_NAME = "crank"
# The only attributes a request span may carry. ``monitoring`` builds them and
# the processor checks them again, so no other instrumentation can add one.
SPAN_KEYS = (
    "http.request.method",
    "http.route",
    "http.response.status_code",
    "db.query_count",
    "db.duration_ms",
)

QUEUE_LIMIT = 2048
BATCH_LIMIT = 512
INTERVAL_SECONDS = 2.0
BATCH_TIMEOUT_SECONDS = 2.0
PAUSE_SECONDS = 30.0
# A command may end at most three seconds later than with export off, and that
# includes loading the SDK.
FLUSH_SECONDS = 2.5
HEARTBEAT_SECONDS = 300.0
# A batch still being sent after this long is reported as a failure.
STUCK_SECONDS = 30.0
READINESS_ROUTE = "healthz/ready/"

_STRING_LIMIT = 4000
_INT_LIMIT = 2**63
_THREAD_NAME = "crank-telemetry"
# Where the log handler is attached. The production settings stop "django" and
# "django.db.backends" from reaching the root.
_HANDLED_LOGGERS = (None, "users", "django", "django.db.backends")

logger = logging.getLogger("crank.telemetry")

_exporter = None
_handler = None
_last_heartbeat = None


def _warn(message: str, *args: Any) -> None:
    # Django's logging setup disables loggers that existed before it, unless the
    # settings say otherwise, and this one is created before that setup.
    logger.disabled = False
    logger.warning(message, *args)


def _configuration() -> tuple[str, str]:
    return (
        os.environ.get(ENDPOINT_VARIABLE, "").strip().rstrip("/"),
        os.environ.get(TOKEN_VARIABLE, "").strip(),
    )


def _clean(value: Any, nested: bool = True) -> Any:
    """Return ``value`` if OTLP can carry it, bounded, and otherwise ``None``."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if -_INT_LIMIT <= value < _INT_LIMIT else None
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return value[:_STRING_LIMIT].encode("utf-8", "replace").decode("utf-8")
    if nested and isinstance(value, Mapping):
        return _clean_attributes(value, nested=False)
    return None


def _clean_attributes(attributes: Mapping[str, Any], nested: bool = True) -> dict:
    cleaned = {str(key): _clean(value, nested) for key, value in attributes.items()}
    return {key: value for key, value in cleaned.items() if value is not None}


def _session() -> Any:
    """A ``requests`` session that reads only the status line of an answer."""
    import http.client

    import requests
    from urllib3.connection import HTTPConnection, HTTPSConnection
    from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool

    # This replaces private parts of http.client and urllib3. The tests with
    # hostile headers in HostileAnswerTests fail if an upgrade bypasses it.
    class _StatusLineResponse(http.client.HTTPResponse):
        def begin(self):
            # Headers can take hundreds of megabytes to parse, and any number
            # of "100 Continue" answers can come before them. Read neither.
            version, status, reason = self._read_status()
            if not version.startswith("HTTP/1."):
                raise http.client.UnknownProtocol(version)
            self.version = 11
            self.status, self.reason = status, reason.strip()
            self.headers = self.msg = http.client.HTTPMessage()
            # Unread bytes are left on the connection.
            self.will_close = True

    class _Connection(HTTPConnection):
        response_class = _StatusLineResponse

    class _TLSConnection(HTTPSConnection):
        response_class = _StatusLineResponse

    class _Pool(HTTPConnectionPool):
        ConnectionCls = _Connection

    class _TLSPool(HTTPSConnectionPool):
        ConnectionCls = _TLSConnection

    class _Adapter(requests.adapters.HTTPAdapter):
        def init_poolmanager(self, *args, **kwargs):
            super().init_poolmanager(*args, **kwargs)
            self.poolmanager.pool_classes_by_scheme = {"http": _Pool, "https": _TLSPool}

    class _Session(requests.Session):
        def request(self, method, url, **kwargs):
            kwargs["stream"] = True
            response = super().request(method, url, **kwargs)
            # Closed unread: a body can be huge, endless, slow or compressed.
            response.close()
            if response.status_code >= 300:
                # The SDK counts a redirect as delivered, and nothing was. It
                # would also retry some errors, without the ``Retry-After``
                # header that says when.
                response.status_code = 400
            return response

    session = _Session()
    session.mount("http://", _Adapter())
    session.mount("https://", _Adapter())
    # No proxy and no netrc: either could replace the address or the token.
    session.trust_env = False
    return session


class _Exporter:
    """Bounded queues and the one thread that empties them."""

    def __init__(self, endpoint: str, token: str) -> None:
        # Imported here so that nothing loads while export is off.
        from opentelemetry.logs import LogRecord, SeverityNumber
        from opentelemetry.context import Context
        from opentelemetry.exporter.otlp.proto.http import Compression
        from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        from opentelemetry.sdk.logs import ReadableLogRecord
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
        from opentelemetry.sdk.trace.sampling import ALWAYS_ON
        from opentelemetry.sdk.util.instrumentation import InstrumentationScope
        from opentelemetry.trace import SpanKind, Status, StatusCode

        from crank.release import git_sha

        # The SDK logs a line for every failed batch. One warning from here
        # replaces them.
        sdk_logger = logging.getLogger("opentelemetry")
        sdk_logger.setLevel(logging.CRITICAL + 1)
        sdk_logger.propagate = False
        sdk_logger.addHandler(logging.NullHandler())

        self._spans = collections.deque(maxlen=QUEUE_LIMIT)
        self._logs = collections.deque(maxlen=QUEUE_LIMIT)

        self._log_record = LogRecord
        self._readable_log = ReadableLogRecord
        self._severity = SeverityNumber
        self._context = Context
        self._span_kind = SpanKind
        self._status = Status
        self._status_code = StatusCode
        self._scope = InstrumentationScope(TRACER_NAME)
        # Built directly: ``Resource.create`` would add what the environment says.
        self._resource = Resource({"service.name": "crank", "service.version": git_sha()})

        session = _session()
        credentials = base64.b64encode(f"{TOKEN_NAME}:{token}".encode()).decode()

        def options(path, stream):
            return {
                "endpoint": f"{endpoint}/v1/{path}",
                "headers": {
                    "Authorization": f"Basic {credentials}",
                    "stream-name": stream,
                },
                "timeout": BATCH_TIMEOUT_SECONDS,
                "compression": Compression.NoCompression,
                "session": session,
            }

        self._span_exporter = OTLPSpanExporter(**options("traces", TRACE_STREAM))
        self._log_exporters = {
            stream: OTLPLogExporter(**options("logs", stream)) for stream in LOG_STREAMS
        }

        spans = self._spans

        class _Processor(SpanProcessor):
            def on_end(self, span):
                if span.instrumentation_scope.name != TRACER_NAME:
                    return
                status = span.status.status_code
                # A copy with no parent, events, links or status text.
                spans.append(
                    ReadableSpan(
                        name=span.name,
                        context=span.context,
                        resource=span.resource,
                        attributes={
                            key: span.attributes[key]
                            for key in SPAN_KEYS
                            if key in span.attributes
                        },
                        kind=span.kind,
                        status=Status(status),
                        start_time=span.start_time,
                        end_time=span.end_time,
                        instrumentation_scope=span.instrumentation_scope,
                    )
                )

        # Not set as the global provider: only this module creates its spans.
        self.provider = TracerProvider(
            sampler=ALWAYS_ON, resource=self._resource, shutdown_on_exit=False
        )
        self.provider.add_span_processor(_Processor())
        self._tracer = self.provider.get_tracer(TRACER_NAME)

        self._paused_until = 0.0
        self._failing = False
        self._warning_lock = threading.Lock()
        # The signals whose last batch failed, and which one goes first.
        self._broken: set[str] = set()
        self._logs_first = False
        self._sending_since: float | None = None
        self._stopping = threading.Event()
        self._thread = threading.Thread(
            target=self._run, name=_THREAD_NAME, daemon=True
        )
        self._thread.start()

    def add_span(
        self, name: str, attributes: Mapping[str, Any], start_ns: int, end_ns: int, error: bool
    ) -> None:
        self._check_stuck()
        # An empty context makes this a root span, whatever the caller sent.
        span = self._tracer.start_span(
            name,
            context=self._context(),
            kind=self._span_kind.SERVER,
            attributes=_clean_attributes(attributes),
            start_time=start_ns,
        )
        if error:
            span.set_status(self._status(self._status_code.ERROR))
        span.end(end_time=end_ns)

    def add_log(self, stream: str, attributes: Mapping[str, Any]) -> None:
        if stream not in LOG_STREAMS:
            return
        self._check_stuck()
        attributes = _clean_attributes(attributes)
        level = attributes.get("level") if attributes.get("record_type") == "log" else None
        if attributes.get("record_type") == "error":
            level = "ERROR"
        severity = {
            "WARNING": self._severity.WARN,
            "ERROR": self._severity.ERROR,
            "CRITICAL": self._severity.FATAL,
        }.get(level, self._severity.INFO)
        now = time.time_ns()
        record = self._log_record(
            timestamp=now,
            observed_timestamp=now,
            context=self._context(),
            severity_number=severity,
            severity_text=severity.name,
            attributes=attributes,
        )
        self._logs.append((stream, self._readable_log(record, self._resource, self._scope)))

    def _run(self) -> None:
        stopping = False
        while not stopping:
            stopping = self._stopping.wait(INTERVAL_SECONDS)
            self._flush()

    def _flush(self) -> None:
        """Send what is queued now, unless export is paused."""
        if time.monotonic() < self._paused_until:
            return
        sent: set[str] = set()
        try:
            for signal, exporter, batch in self._batches():
                self._sending_since = time.monotonic()
                result = exporter.export(batch).name
                self._sending_since = None
                if result != "SUCCESS":
                    self._broken -= sent
                    self._broken.add(signal)
                    # So that the signal that failed cannot starve the other.
                    self._logs_first = signal == "traces"
                    self._failed()
                    return
                sent.add(signal)
        except Exception:  # noqa: BLE001 - the sender must outlive any one batch
            self._sending_since = None
            self._failed()
            return
        self._broken -= sent
        # A broken signal may have nothing more to send for a long time, so a
        # quiet spell ends the failure too. One that is broken and seldom used
        # is then reported again at its next failure.
        quiet = time.monotonic() - self._paused_until > HEARTBEAT_SECONDS
        # Only now: one signal can succeed while the other still fails.
        if sent and self._failing and (quiet or not self._broken):
            self._broken.clear()
            self._failing = False
            _warn("telemetry export has recovered")

    def _batches(self):
        """Yield ``(signal, exporter, records)``, taking each batch only when next."""
        signals = [self._span_batches, self._log_batches]
        if self._logs_first:
            signals.reverse()
        for batches in signals:
            yield from batches()

    def _span_batches(self):
        remaining = len(self._spans)
        while remaining > 0:
            size = min(remaining, BATCH_LIMIT)
            remaining -= size
            batch = [self._spans.popleft() for _ in range(size)]
            yield "traces", self._span_exporter, batch

    def _log_batches(self):
        remaining = len(self._logs)
        while remaining > 0:
            size = min(remaining, BATCH_LIMIT)
            remaining -= size
            streams = collections.defaultdict(list)
            for _ in range(size):
                stream, record = self._logs.popleft()
                streams[stream].append(record)
            # Each stream is a signal of its own, and a broken one goes last.
            for stream in sorted(streams, key=self._broken.__contains__):
                yield stream, self._log_exporters[stream], streams[stream]

    def _check_stuck(self) -> None:
        # An answer whose status line trickles in restarts the socket timeout for
        # ever, so the sender cannot report this itself.
        since = self._sending_since
        if since is not None and time.monotonic() - since > STUCK_SECONDS:
            self._warn_failing()

    def _failed(self) -> None:
        self._paused_until = time.monotonic() + PAUSE_SECONDS
        self._warn_failing()

    def _warn_failing(
        self,
        message: str = (
            "telemetry export is failing; records are dropped or held in a bounded queue"
        ),
    ) -> None:
        with self._warning_lock:
            if self._failing:
                return
            self._failing = True
        # Outside the lock: a log handler may queue a record of its own.
        _warn(message)

    def stop(self) -> None:
        self._stopping.set()
        self._thread.join(FLUSH_SECONDS)
        if self._thread.is_alive():
            self._warn_failing(
                "telemetry export is failing; the last records were not sent in time"
            )


def active() -> bool:
    return _exporter is not None


def start() -> None:
    """Start exporting if it is configured. Opens no connection."""
    global _exporter
    endpoint, token = _configuration()
    if _exporter is not None or not (endpoint and token):
        return
    try:
        _exporter = _Exporter(endpoint, token)
    except Exception as error:  # noqa: BLE001 - crank runs without telemetry
        _warn("telemetry export is off: it could not start (%s)", type(error).__name__)
        return
    apps = sys.modules.get("django.apps")
    if apps is not None and apps.apps.ready:
        install()


def stop() -> None:
    """Flush for a bounded time, then stop exporting."""
    global _exporter, _handler
    exporter = _exporter
    if exporter is None:
        return
    try:
        if _handler is not None:
            for name in _HANDLED_LOGGERS:
                logging.getLogger(name).removeHandler(_handler)
            _handler = None
            from django.core.signals import got_request_exception

            got_request_exception.disconnect(dispatch_uid=__name__)
        exporter.stop()
    except Exception:  # noqa: BLE001 - stopping must not replace the exit status
        pass
    _exporter = None


def emit(stream: str, attributes: Mapping[str, Any]) -> None:
    """Queue one record for ``stream``. Never raises and never waits."""
    exporter = _exporter
    if exporter is None:
        return
    try:
        exporter.add_log(stream, attributes)
    except Exception:  # noqa: BLE001 - telemetry never breaks its caller
        return


def record_span(
    name: str, attributes: Mapping[str, Any], start_ns: int, end_ns: int, error: bool = False
) -> None:
    """Queue one request span. Never raises and never waits."""
    exporter = _exporter
    if exporter is None:
        return
    try:
        exporter.add_span(name, attributes, start_ns, end_ns, error)
    except Exception:  # noqa: BLE001 - telemetry never breaks its caller
        return


def record_error(error: BaseException, route: str | None = None, method: str | None = None) -> None:
    """Report an unhandled error once: its type and where it was raised."""
    if _exporter is None:
        return
    try:
        try:
            from crank.services import monitoring
        except Exception:  # noqa: BLE001 - Django itself failed to start
            _record_startup_error(error)
        else:
            monitoring.record_error(error, route=route, method=method)
        # So that the log record made for the same exception is not sent too.
        error._crank_reported = True
    except Exception:  # noqa: BLE001 - telemetry never breaks its caller
        return


def _record_startup_error(error: BaseException) -> None:
    """Name the type of an error raised before ``monitoring`` can be imported."""
    kind = type(error)
    name = kind.__qualname__
    if kind.__module__ != "builtins":
        name = f"{kind.__module__}.{name}"
    emit("crank_app", {"record_type": "error", "exception_type": name})


def heartbeat() -> None:
    """Send a heartbeat, at most once every five minutes."""
    global _last_heartbeat
    now = time.monotonic()
    if _last_heartbeat is not None and now - _last_heartbeat < HEARTBEAT_SECONDS:
        return
    _last_heartbeat = now
    from crank.services import monitoring

    monitoring.record_heartbeat()


class _LogHandler(logging.Handler):
    """Report where a warning or error was logged, never what it said."""

    def emit(self, record: logging.LogRecord) -> None:
        try:
            # A handler on the root logger stops Python printing records that
            # have no other handler, so print those here as before.
            if logging.lastResort is not None and not self._handled_elsewhere(record):
                logging.lastResort.handle(record)
            if record.name == logger.name or record.name.startswith("opentelemetry"):
                return
            # Anything else logged while sending would cause the next send.
            if record.threadName == _THREAD_NAME:
                return
            # runserver's access log repeats what django.request reports.
            if record.name == "django.server":
                return
            # Every unknown path is a warning here, and scanners try thousands.
            if record.name == "django.request" and record.levelno < logging.ERROR:
                return
            if getattr(record, "_crank_sent", False):
                return
            record._crank_sent = True
            error = record.exc_info[1] if record.exc_info else None
            if getattr(error, "_crank_reported", False):
                return
            from crank.services import monitoring

            monitoring.record_log(record)
        except Exception:  # noqa: BLE001 - logging must not fail because of telemetry
            return

    @staticmethod
    def _handled_elsewhere(record: logging.LogRecord) -> bool:
        current = logging.getLogger(record.name)
        while current is not None:
            if any(not isinstance(handler, _LogHandler) for handler in current.handlers):
                return True
            if not current.propagate:
                return False
            current = current.parent
        return False


def _request_exception(sender, request=None, **kwargs) -> None:
    try:
        error = sys.exc_info()[1]
        if error is None:
            return
        match = getattr(request, "resolver_match", None)
        record_error(
            error,
            route=None if match is None else "/" + match.route,
            method=getattr(request, "method", None),
        )
    except Exception:  # noqa: BLE001 - the error response must still be built
        return


def install() -> None:
    """Attach the log handler and the request error receiver, when exporting.

    Called from ``CrankConfig.ready()``, after Django's logging setup, and again
    when the middleware loads: ``runserver`` imports ``crank.wsgi``, which runs
    that setup a second time and, with the production settings, replaces the
    root handlers without running ``ready()`` again. Safe to repeat.
    """
    global _handler
    if _exporter is None:
        return
    try:
        from django.core.signals import got_request_exception

        # Imported now, not from inside a log call.
        from crank.services import monitoring  # noqa: F401

        if _handler is None:
            _handler = _LogHandler(level=logging.WARNING)
        # A handler that is already attached is not added twice.
        for name in _HANDLED_LOGGERS:
            logging.getLogger(name).addHandler(_handler)
        got_request_exception.connect(_request_exception, dispatch_uid=__name__)
    except Exception as error:  # noqa: BLE001 - crank runs without error records
        _warn("telemetry error records are off (%s)", type(error).__name__)


class _QueryCounter:
    """Count and time database queries without looking at them."""

    def __init__(self) -> None:
        self.count = 0
        self.seconds = 0.0

    def __call__(self, execute, sql, params, many, context):
        started = time.perf_counter()
        try:
            return execute(sql, params, many, context)
        finally:
            self.count += 1
            self.seconds += time.perf_counter() - started


class TelemetryMiddleware:
    """One span for each request that matches a route, probes excepted."""

    def __init__(self, get_response) -> None:
        self.get_response = get_response
        install()

    def __call__(self, request):
        if _exporter is None:
            return self.get_response(request)
        queries = _QueryCounter()
        watched = ExitStack()
        try:
            from django.db import connections

            for alias in connections:
                watched.enter_context(connections[alias].execute_wrapper(queries))
        except Exception:  # noqa: BLE001 - serve the request uncounted
            pass
        started = time.time_ns()
        with watched:
            response = self.get_response(request)
        try:
            self._record(request, response, queries, started)
        except Exception:  # noqa: BLE001 - telemetry never breaks a request
            pass
        return response

    @staticmethod
    def _record(request, response, queries, started) -> None:
        match = request.resolver_match
        if match is None:
            return
        status = response.status_code
        if match.route == READINESS_ROUTE:
            if status == 200:
                heartbeat()
            return
        # The liveness probe asks for the home page.
        if request.META.get("HTTP_USER_AGENT", "").startswith("kube-probe/"):
            return
        from crank.services import monitoring

        attributes = monitoring.span_attributes(
            request.method,
            "/" + match.route,
            status,
            queries.count,
            queries.seconds * 1000,
        )
        record_span(
            f"{attributes['http.request.method']} {attributes['http.route']}",
            attributes,
            started,
            time.time_ns(),
            error=status >= 500,
        )
