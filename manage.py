# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
#!/usr/bin/env python
"""Django's command-line utility for administrative tasks."""
import os
import sys
from dotenv import load_dotenv

from crank import telemetry

def main():
    load_dotenv()

    """Run administrative tasks."""
    os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'crank.settings')
    try:
        from django.core.management import execute_from_command_line
    except ImportError as exc:
        raise ImportError(
            "Couldn't import Django. Are you sure it's installed and "
            "available on your PYTHONPATH environment variable? Did you "
            "forget to activate a virtual environment?"
        ) from exc
    # The reloader's parent only watches files and restarts the child.
    reloader_parent = (
        "runserver" in sys.argv[1:]
        and "--noreload" not in sys.argv
        and os.environ.get("RUN_MAIN") != "true"
    )
    if not reloader_parent:
        telemetry.start()
    try:
        execute_from_command_line(sys.argv)
    except Exception as exc:
        telemetry.record_error(exc)
        raise
    finally:
        telemetry.stop()


if __name__ == '__main__':
    main()
