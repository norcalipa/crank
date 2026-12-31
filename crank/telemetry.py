# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""The single exit for telemetry records.

``crank.services.monitoring`` and ``crank.services.agent_runs`` decide what may
leave the process; this module only carries it. Nothing is sent yet. It sits
outside ``crank.services`` so that it can be imported before Django is ready.
"""

from __future__ import annotations

from typing import Any, Mapping


def emit(stream: str, attributes: Mapping[str, Any]) -> None:
    """Accept one record for ``stream``. A no-op until export is added."""
