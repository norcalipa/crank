#!/usr/bin/env python3
# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Create and check crank's streams, alerts and ingestion tokens in OpenObserve.

    sync.py --url URL apply                  create or update streams and alerts
    sync.py --url URL check                  list every difference; change nothing
    sync.py --url URL token NAME --out PATH  write an ingestion token to a new file

The admin email and password are read from ZO_ROOT_USER_EMAIL and
ZO_ROOT_USER_PASSWORD, or prompted for. Streams come from streams.yml and alerts
from the `server_alerts` and `alerts` blocks of docs/monitoring.yaml. Alerts need
an alert destination named `owner`; until one exists they are skipped.

Exit status: 0 done or no difference, 1 a difference (`check`) or a change that
cannot be made (`apply`), 2 the server could not be asked or refused.

See docs/runbook-openobserve.md. Needs PyYAML.
"""

import argparse
import base64
import getpass
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
STREAMS_FILE = HERE / "streams.yml"
ALERTS_FILE = HERE.parents[1] / "docs" / "monitoring.yaml"

DESTINATION = "owner"
FREQUENCY_MINUTES = 5
SILENCE_MINUTES = 60
TOKEN_VARIABLE = "OPENOBSERVE_INGEST_TOKEN"
TIMEOUT_SECONDS = 30

_WINDOW_MINUTES = {"minute": 1, "hour": 60, "day": 1440}
_QUERY = re.compile(
    r"^SELECT\s+(?P<value>.+?)\s+FROM\s+(?P<stream>\w+)(?:\s+WHERE\s+(?P<where>.+))?$",
    re.DOTALL,
)
_COMPARISON = {"above": ">", "below": "<"}


class ApiError(Exception):
    """The server could not be reached, or refused a request."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the admin password to another address."""

    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, url, org, email, password):
        self.base = url.rstrip("/")
        self.org = urllib.parse.quote(org, safe="")
        credentials = base64.b64encode(f"{email}:{password}".encode()).decode()
        self._authorization = f"Basic {credentials}"
        # No proxy: the address is on the local network or the tailnet.
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect
        )

    def request(self, method, path, body=None, missing_ok=False):
        """Return the decoded answer, or None for a 404 when `missing_ok`.

        An error names the method, path and status only: a response body can
        hold an ingestion token.
        """
        request = urllib.request.Request(
            self.base + path,
            data=None if body is None else json.dumps(body).encode(),
            method=method,
            headers={
                "Authorization": self._authorization,
                "Content-Type": "application/json",
            },
        )
        try:
            with self._opener.open(request, timeout=TIMEOUT_SECONDS) as response:
                return json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            if error.code == 404 and missing_ok:
                return None
            hint = " (wrong email or password?)" if error.code == 401 else ""
            raise ApiError(f"{method} {path}: HTTP {error.code}{hint}") from None
        except (OSError, http.client.HTTPException, ValueError) as error:
            reason = getattr(error, "reason", error)
            raise ApiError(f"{method} {path}: {reason}") from None


# Streams ---------------------------------------------------------------------


def load_streams(path=STREAMS_FILE):
    return yaml.safe_load(Path(path).read_text(encoding="utf-8"))["streams"]


def stream_difference(client, stream):
    """Return `(exists, missing fields, fields of another type)`."""
    path = f"/api/{client.org}/streams/{stream['name']}/schema?type={stream['type']}"
    answer = client.request("GET", path, missing_ok=True)
    if answer is None:
        return False, dict(stream["fields"]), {}
    actual = {field["name"]: field["type"] for field in answer.get("schema") or []}
    missing = {n: t for n, t in stream["fields"].items() if n not in actual}
    wrong = {
        n: (actual[n], t)
        for n, t in stream["fields"].items()
        if n in actual and actual[n] != t
    }
    return True, missing, wrong


def _type_message(stream, name, types):
    return (
        f"stream {stream['name']}: field {name} is {types[0]}, not {types[1]} "
        "(a type cannot be changed; delete the stream and apply again)"
    )


def apply_stream(client, stream):
    """Create the stream or add its missing fields. Return what cannot be fixed."""
    exists, missing, wrong = stream_difference(client, stream)
    path = f"/api/{client.org}/streams/{stream['name']}"
    query = f"?type={stream['type']}"
    fields = [{"name": n, "type": t} for n, t in missing.items()]
    if not exists:
        client.request("POST", path + query, {"fields": fields, "settings": {}})
        print(f"created stream {stream['name']}")
    elif missing:
        updates = [{"name": n, "data_type": t} for n, t in missing.items()]
        client.request("PUT", f"{path}/update_fields{query}", {"fields": updates})
        print(f"added to stream {stream['name']}: {', '.join(missing)}")
    return [_type_message(stream, n, types) for n, types in wrong.items()]


def check_stream(client, stream):
    exists, missing, wrong = stream_difference(client, stream)
    if not exists:
        return [f"stream {stream['name']}: does not exist"]
    problems = [f"stream {stream['name']}: field {n} is missing" for n in missing]
    return problems + [_type_message(stream, n, types) for n, types in wrong.items()]


# Alerts ----------------------------------------------------------------------


def window_minutes(window):
    match = re.fullmatch(r"(\d+) (minute|hour|day)s?", window)
    if not match:
        raise ValueError(f"unsupported window: {window!r}")
    return int(match.group(1)) * _WINDOW_MINUTES[match.group(2)]


def alert_body(alert):
    """The OpenObserve alert for one entry of `server_alerts`.

    An SQL alert fires on the number of rows returned, so the comparison goes in
    HAVING and the trigger is one row or more.
    """
    match = _QUERY.match(" ".join(alert["sql"].split()))
    if not match:
        raise ValueError(f"alert {alert['name']}: sql must be SELECT x FROM stream [WHERE y]")
    value, stream, where = match.group("value", "stream", "where")
    sql = f"SELECT {value} AS value FROM {stream}"
    if where:
        sql += f" WHERE {where}"
    sql += f" HAVING {value} {_COMPARISON[alert['operator']]} {alert['threshold']}"
    return {
        "name": alert["name"],
        "stream_type": "logs",
        "stream_name": stream,
        "is_real_time": False,
        "query_condition": {"type": "sql", "sql": sql},
        "trigger_condition": {
            "period": window_minutes(alert["window"]),
            "operator": ">=",
            "threshold": 1,
            "frequency": FREQUENCY_MINUTES,
            "frequency_type": "minutes",
            "silence": SILENCE_MINUTES,
        },
        "destinations": [DESTINATION],
        "enabled": alert.get("enabled", True),
        "description": alert["recovery"],
    }


def load_alerts(path=ALERTS_FILE):
    document = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    entries = document["server_alerts"] + document["alerts"]
    return [alert_body(alert) for alert in entries]


def alert_differences(wanted, actual, prefix=""):
    """Name every setting in `wanted` that `actual` holds differently.

    The server adds settings of its own, so only the wanted ones are compared.
    """
    differences = []
    for key, value in wanted.items():
        found = (actual or {}).get(key)
        if isinstance(value, dict):
            differences += alert_differences(value, found, f"{prefix}{key}.")
        elif found != value:
            differences.append(prefix + key)
    return differences


def list_alerts(client):
    return client.request("GET", f"/api/v2/{client.org}/alerts")["list"]


def has_destination(client):
    path = f"/api/{client.org}/alerts/destinations/{DESTINATION}"
    return client.request("GET", path, missing_ok=True) is not None


def compare_alerts(client, alerts, listed):
    """Yield `(wanted, id or None, names of the differing settings)`."""
    ids = {item["name"]: item["alert_id"] for item in listed}
    for wanted in alerts:
        identifier = ids.get(wanted["name"])
        differences = []
        if identifier:
            actual = client.request("GET", f"/api/v2/{client.org}/alerts/{identifier}")
            differences = alert_differences(wanted, actual)
        yield wanted, identifier, differences


# Commands --------------------------------------------------------------------


def _skipped(name, reason):
    print(f"skipped alert {name}: {reason}")


def apply(client, streams, alerts):
    problems = []
    for stream in streams:
        problems += apply_stream(client, stream)
    destination = has_destination(client)
    reason = f"no alert destination named '{DESTINATION}'"
    skipped = 0
    for wanted, identifier, differences in list(compare_alerts(client, alerts, list_alerts(client))):
        name = wanted["name"]
        if identifier and not differences:
            continue
        if not destination:
            _skipped(name, reason)
            skipped += 1
        elif identifier:
            client.request("PUT", f"/api/v2/{client.org}/alerts/{identifier}", wanted)
            print(f"updated alert {name}: {', '.join(differences)}")
        else:
            client.request("POST", f"/api/v2/{client.org}/alerts", wanted)
            print(f"created alert {name}")
    for problem in problems:
        print(problem)
    if skipped:
        print(
            f"{skipped} alert(s) skipped, so nothing will be sent for them. "
            f"Create the destination '{DESTINATION}' and run apply again."
        )
    print("apply finished" + (" with problems" if problems else ""))
    return 1 if problems else 0


def check(client, streams, alerts):
    differences, pending = [], []
    for stream in streams:
        differences += check_stream(client, stream)
    destination = has_destination(client)
    listed = list_alerts(client)
    for wanted, identifier, settings in compare_alerts(client, alerts, listed):
        name = wanted["name"]
        if identifier:
            differences += [f"alert {name}: {setting} differs" for setting in settings]
        elif destination:
            differences.append(f"alert {name}: does not exist")
        else:
            pending.append(name)
    # A renamed or removed alert stays on the server and keeps sending. Nothing
    # is deleted here: the owner may have added it by hand.
    wanted_names = {wanted["name"] for wanted in alerts}
    disabled = []
    for item in listed:
        if item["name"] in wanted_names:
            continue
        if item.get("enabled", True):
            differences.append(f"alert {item['name']}: enabled but not in monitoring.yaml")
        else:
            disabled.append(item["name"])
    for name in disabled:
        print(f"IGNORED alert {name}: not in monitoring.yaml, and disabled")
    for difference in differences:
        print(f"DIFFERENT {difference}")
    for name in pending:
        print(
            f"PENDING SETUP alert {name}: not created, "
            f"no alert destination named '{DESTINATION}'"
        )
    print(f"{len(differences)} difference(s), {len(pending)} alert(s) pending setup")
    return 1 if differences else 0


def write_token(client, name, out):
    """Write `OPENOBSERVE_INGEST_TOKEN=...` to a new file only its owner can read."""
    if os.path.lexists(out):
        raise ApiError(f"{out} already exists; choose a new file")
    path = f"/api/{client.org}/ingestion-tokens"

    def find():
        return next(
            (t for t in client.request("GET", path)["data"] if t["name"] == name), None
        )

    token = find()
    reused = token is not None
    if not reused:
        client.request("POST", path, {"name": name})
        token = find()
    if not token or not token.get("enabled"):
        raise ApiError(
            f"token {name} is disabled or was not created; choose a name not used before"
        )
    descriptor = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        os.fchmod(handle.fileno(), 0o600)
        handle.write(f"{TOKEN_VARIABLE}={token['token']}\n")
    print(f"wrote {TOKEN_VARIABLE} for token {name} to {out}")
    if reused:
        print(
            f"token {name} already existed, so its value has not changed. "
            "To rotate, use a name not used before."
        )
    return 0


def _parser():
    parser = argparse.ArgumentParser(
        description=__doc__.splitlines()[0], allow_abbrev=False
    )
    parser.add_argument("--url", required=True, help="for example http://host:30580")
    parser.add_argument("--org", default="default")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("apply", help="create or update streams and alerts")
    commands.add_parser("check", help="list differences; change nothing")
    token = commands.add_parser("token", help="write an ingestion token to a file")
    token.add_argument("name")
    token.add_argument("--out", required=True, help="a file that does not exist yet")
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        email = os.environ.get("ZO_ROOT_USER_EMAIL") or input("OpenObserve email: ")
        password = os.environ.get("ZO_ROOT_USER_PASSWORD") or getpass.getpass(
            "OpenObserve password: "
        )
        client = Client(args.url, args.org, email, password)
        if args.command == "token":
            return write_token(client, args.name, args.out)
        command = apply if args.command == "apply" else check
        return command(client, load_streams(), load_alerts())
    except (ApiError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
