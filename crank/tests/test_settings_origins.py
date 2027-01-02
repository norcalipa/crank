# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Each environment lists its own allowed CORS and CSRF origins.

Settings are chosen by ``ENV`` at import time, so every environment is loaded in
a fresh interpreter and exercised through the real CORS and CSRF middleware.
"""
import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]

PROD_ORIGINS = ["https://crank.fyi", "https://www.crank.fyi"]
STAGING_ORIGINS = ["http://staging.crank.fyi"]
DEV_CORS_ORIGINS = ["http://local.crank.fyi", "http://local.crank.fyi:8000"]
DEV_CSRF_ORIGINS = ["http://local.crank.fyi"]

PROBE = """
import json, sys

import django
django.setup()

from corsheaders.middleware import CorsMiddleware
from django.conf import settings
from django.http import HttpResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.test import RequestFactory

host, https, origins = json.loads(sys.argv[1])
factory = RequestFactory()
extra = {"HTTP_HOST": host}
if https:
    extra["HTTP_X_FORWARDED_PROTO"] = "https"
token = "a" * 32

def view(request):
    return HttpResponse()

def probe(origin):
    post = factory.post("/", {"csrfmiddlewaretoken": token}, HTTP_ORIGIN=origin, **extra)
    post.COOKIES[settings.CSRF_COOKIE_NAME] = token
    csrf = CsrfViewMiddleware(view)
    csrf.process_request(post)
    refusal = csrf.process_view(post, view, (), {})
    read = CorsMiddleware(view)(factory.get("/", HTTP_ORIGIN=origin, **extra))
    return {
        "post_accepted": refusal is None,
        "cors_allowed": read.get("access-control-allow-origin") == origin,
    }

print(json.dumps({
    "env": settings.ENV,
    "cors": settings.CORS_ALLOWED_ORIGINS,
    "csrf": settings.CSRF_TRUSTED_ORIGINS,
    "probes": {origin: probe(origin) for origin in origins},
}))
"""


@lru_cache(maxsize=None)
def load(env_name, host, https, origins):
    env = dict(
        os.environ,
        ENV=env_name,
        DJANGO_SETTINGS_MODULE="crank.settings",
        SECRET_KEY="settings-origins-test-key",
        REDIS_MASTER_URL="redis://localhost:6379/0",
    )
    result = subprocess.run(
        [sys.executable, "-c", PROBE, json.dumps([host, https, origins])],
        cwd=REPO_ROOT, env=env, capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout.strip().splitlines()[-1])
    assert loaded["env"] == env_name
    return loaded


OTHER_ORIGINS = (
    "http://staging.crank.fyi",
    "http://local.crank.fyi",
    "http://local.crank.fyi:8000",
    "http://crank.fyi",
    "http://www.crank.fyi",
    "https://cloudflareinsights.com",
)


def load_prod():
    return load("prod", "crank.fyi", True, tuple(PROD_ORIGINS) + OTHER_ORIGINS)


def test_production_lists_only_its_own_https_origins():
    loaded = load_prod()
    assert sorted(loaded["cors"]) == PROD_ORIGINS
    assert sorted(loaded["csrf"]) == PROD_ORIGINS


@pytest.mark.parametrize("origin", PROD_ORIGINS)
def test_production_allows_its_own_origins(origin):
    assert load_prod()["probes"][origin] == {"post_accepted": True, "cors_allowed": True}


@pytest.mark.parametrize("origin", OTHER_ORIGINS)
def test_production_refuses_other_origins(origin):
    assert load_prod()["probes"][origin] == {"post_accepted": False, "cors_allowed": False}


@pytest.mark.parametrize("env_name,host,cors,csrf", [
    ("staging", "staging.crank.fyi", STAGING_ORIGINS, STAGING_ORIGINS),
    ("dev", "local.crank.fyi", DEV_CORS_ORIGINS, DEV_CSRF_ORIGINS),
])
def test_staging_and_dev_work_with_their_own_origins(env_name, host, cors, csrf):
    loaded = load(env_name, host, False, tuple(cors))
    assert loaded["cors"] == cors
    assert loaded["csrf"] == csrf
    assert all(probe["cors_allowed"] for probe in loaded["probes"].values())
    # The page the environment serves can post its own forms.
    assert loaded["probes"][f"http://{host}"]["post_accepted"]
