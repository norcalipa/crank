# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Real MySQL two-connection races for versioned match recompute (issue #475).

Production runs MySQL, where ``select_for_update`` genuinely blocks a second
connection instead of the SQLite default suite's "database is locked"
failure. This module proves two of the invariants issue #475 exists to
guarantee, with real two-connection semantics (Django opens one connection
per thread):

1. **Snapshot/publish ordering.** Two ``recompute_user`` calls for the same
   user, barrier-synchronized so both open their snapshot before either
   publishes, must serialize on the ``MatchResultState`` row lock: exactly
   one generation ends up current, no duplicate ``JobMatch`` rows are
   created, and neither call raises.
2. **Dismiss vs. publish.** A dismiss racing a concurrent ranker-version-bump
   publish must not lose the dismissal: the view layer's dismiss path locks
   the same ``MatchResultState`` row :func:`crank.agents.jobs.match_persist.publish`
   locks (issue #475 review finding 3), so the two are serialized regardless
   of which wins the race.
3. **The older-run-finishes-last CAS (issue #475 review round 2, MINOR
   finding 4).** A run that opens its snapshot first but is held back while
   a second, independent run snapshots and fully publishes must be
   discarded when it finally publishes. This is forced with real thread
   coordination around the snapshot/publish boundary — not a barrier
   before both full calls, which can degenerate into one side simply
   observing ``CURRENT`` instead of exercising the discard path.
4. **Deletion vs. publish.** A user deleted concurrently with an in-flight
   publish for that user must never raise; the publish must cleanly report
   ``USER_GONE``.
5. **Concurrent snapshot vs. an in-flight publish.** A snapshot attempted
   while a publish holds the ``MatchResultState`` row lock must block until
   the publish's transaction commits, proving the two are serialized
   rather than racing to read a half-updated row.

6. **Account deletion vs. publish and priorities writes (issue #654).**
   :func:`crank.services.account_deletion.delete_account` locks the rows a
   writer holds before the account row, so neither side deadlocks.

The default suite runs SQLite, where a second writer connection would
deadlock at the file level rather than exercise ``select_for_update``
ordering, so this module skips there — patterned on
``crank/tests/test_mysql_concurrency.py`` and
``crank/tests/services/test_score_mysql_race.py``.

To run this module against a real MySQL server (InnoDB required, pymysql
from requirements.txt):

    # The DB user must be allowed to create and drop scratch
    # ``test_<DB_NAME>`` databases: use a disposable MySQL server, or grant
    # the standard test-database wildcard to the runner's user, e.g.
    #   GRANT ALL PRIVILEGES ON `test\\_%`.* TO '<user>'@'%';
    SECRET_KEY=test REDIS_MASTER_URL=redis://localhost:6379/0 \
    DB_NAME=crank_test DB_USER=<user> DB_PASS=<password> \
    DB_HOST=127.0.0.1 DB_PORT=3306 \
    python -m pytest crank/tests/services/test_match_recompute_mysql_race.py \
        --ds crank.settings.mysql_test --create-db -v

CI runs the default SQLite suite; this module is the operator-run MySQL
variant. The full pytest run stays green either way because the module
skips on non-MySQL backends.
"""
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from types import SimpleNamespace
from unittest import mock, skipUnless

from django.contrib import admin
from django.contrib.auth.models import User
from django.core.cache import cache
from django.db import connection, connections, transaction
from django.test import RequestFactory, TransactionTestCase, override_settings
from django.utils import timezone

from crank.admin import CompanyCorrectionAdmin
from crank.agents.jobs.match_persist import (
    PublishOutcome,
    ensure_match_result_state,
    open_snapshot,
    publish,
)
from crank.agents.jobs.matching import rank_listings
from crank.agents.jobs.ranking_config import DEFAULT_CONFIG, RankingConfig
from crank.models.company_correction import CompanyCorrection
from crank.models.company_profile import CompanyFieldEvidence
from crank.models.job import JobListing, JobSourceCatalog
from crank.models.job_match import JobMatch, MatchResultState
from crank.models.job_search import JobSearchConversation, JobSearchMessage
from crank.models.monitoring import OperationalChangeAudit
from crank.models.organization import Organization
from crank.models.preference import UserPreference, UserPreferenceAudit
from crank.services.account_deletion import delete_account
from crank.services.match_recompute import RecomputeStatus, recompute_user
from crank.services.preferences import apply_patch_to_user


def make_listing(source, organization, *, title="Engineer"):
    now = timezone.now()
    return JobListing.all_objects.create(
        source=source,
        external_id=title.lower(),
        canonical_url=f"https://jobs.example.test/{title.lower()}",
        employer_name=organization.name,
        title=title,
        first_seen_at=now - timedelta(days=1),
        last_seen_at=now,
        status=JobListing.Status.ACTIVE,
        organization=organization,
    )


@override_settings(
    CACHES={
        "default": {
            "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
            "LOCATION": "match-recompute-mysql-race-tests",
        }
    }
)
@skipUnless(connection.vendor == "mysql", "requires a MySQL (InnoDB) test database")
class MySqlRecomputeRaceTests(TransactionTestCase):
    """Two-connection races for the snapshot -> compute -> CAS-publish path.

    ``TransactionTestCase`` is required: ``TestCase`` wraps each test in a
    transaction, so a second connection could never observe the writes and
    ``select_for_update`` could never block a contender.
    """

    def setUp(self):
        cache.clear()
        self.user = User.objects.create_user("owner", password="secret")
        self.organization = Organization.objects.create(name="Acme")
        self.source = JobSourceCatalog.objects.create(
            name="Synthetic",
            adapter_key="synthetic.v1",
            base_url="https://jobs.example.test",
            approval_state=JobSourceCatalog.ApprovalState.APPROVED,
            enabled=True,
        )
        self.listing = make_listing(self.source, self.organization)
        self.pref = UserPreference.objects.create(user=self.user, revision=0)

    def tearDown(self):
        # Writer threads get their own connections; close every one so the
        # test runner's teardown (flush) is not blocked by lingering sessions.
        connections.close_all()

    def test_two_connection_concurrent_recompute_serializes_and_yields_one_current(self):
        barrier = threading.Barrier(2, timeout=30)

        def _run(reason):
            try:
                barrier.wait(timeout=30)
                outcome = recompute_user(self.user, reason=reason)
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [
                executor.submit(_run, "race-a"),
                executor.submit(_run, "race-b"),
            ]
            results = [future.result(timeout=60) for future in futures]

        self.assertEqual(
            [status for status, _ in results],
            ["ok", "ok"],
            f"concurrent recompute surfaced an error: {results}",
        )
        outcomes = sorted(outcome.status for _, outcome in results)
        # Whichever call's snapshot lock-acquisition is second sees the
        # first's published generation and is already CURRENT; there is no
        # way for one call to discard the other's result on a single,
        # unmodified user, so the pair is either two PUBLISHED (interleaved
        # snapshots, both genuinely necessary) or one PUBLISHED + one
        # CURRENT (the common case) -- never a DISCARDED_STALE or FAILED.
        self.assertTrue(
            set(outcomes).issubset(
                {RecomputeStatus.PUBLISHED, RecomputeStatus.CURRENT}
            ),
            f"unexpected outcome mix: {outcomes}",
        )
        self.assertEqual(JobMatch.objects.filter(user=self.user).count(), 1)
        state = MatchResultState.objects.get(user=self.user)
        self.assertIsNotNone(state.current_generation)
        self.assertEqual(state.issued_generation, state.current_generation)

    def test_two_connection_dismiss_races_ranker_version_bump_publish_without_loss(self):
        recompute_user(self.user, reason="preference")
        match = JobMatch.objects.get(user=self.user)
        self.assertFalse(match.dismissed)

        barrier = threading.Barrier(2, timeout=30)

        def _dismiss():
            try:
                barrier.wait(timeout=30)
                state = ensure_match_result_state(self.user)
                now = timezone.now()
                with transaction.atomic():
                    MatchResultState.objects.select_for_update().filter(
                        pk=state.pk
                    ).first()
                    JobMatch.objects.filter(
                        user=self.user,
                        listing_id=match.listing_id,
                        dismissed=False,
                    ).update(dismissed=True, modified=now)
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        def _publish_version_bump():
            try:
                barrier.wait(timeout=30)
                v2 = RankingConfig(version="2.0.0-race")
                outcome = recompute_user(self.user, reason="race", config=v2, force=True)
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [
                executor.submit(_dismiss),
                executor.submit(_publish_version_bump),
            ]
            results = [future.result(timeout=60) for future in futures]

        self.assertEqual(
            [status for status, _ in results],
            ["ok", "ok"],
            f"dismiss/publish race surfaced an error: {results}",
        )
        # Every version-row for (user, listing) must end up dismissed,
        # regardless of which of the two writers committed first.
        rows = JobMatch.objects.filter(user=self.user, listing_id=match.listing_id)
        self.assertGreaterEqual(rows.count(), 1)
        self.assertTrue(
            all(row.dismissed for row in rows),
            f"a version row lost its dismissal: {[(r.ranker_version, r.dismissed) for r in rows]}",
        )

    def test_older_snapshot_publishing_last_is_discarded_stale(self):
        """Force the plan's core CAS scenario (issue #475 review round 2,
        MINOR finding 4): run A opens its snapshot (ticket 1) and is held
        back; run B independently snapshots *and* fully publishes (ticket
        2) while A waits; A then tries to publish its stale ticket 1 and
        must be discarded, never overwriting B's newer generation."""
        snapshot_a = open_snapshot(self.user, config=DEFAULT_CONFIG, max_listings=500)
        self.assertEqual(snapshot_a.ticket, 1)

        outcome_b = recompute_user(self.user, reason="race-b", force=True)
        self.assertEqual(outcome_b.status, RecomputeStatus.PUBLISHED)
        self.assertEqual(outcome_b.generation, 2)

        ranked_a = rank_listings(
            snapshot_a.listings,
            snapshot_a.criteria,
            DEFAULT_CONFIG,
            evidence=snapshot_a.evidence,
        )
        outcome_a = publish(snapshot_a, ranked_a)

        self.assertEqual(outcome_a, PublishOutcome.DISCARDED_STALE)
        state = MatchResultState.objects.get(user=self.user)
        self.assertEqual(state.current_generation, 2)
        self.assertEqual(JobMatch.objects.filter(user=self.user).count(), 1)

    def _snapshot_and_ranked(self):
        snapshot = open_snapshot(self.user, config=DEFAULT_CONFIG, max_listings=500)
        ranked = rank_listings(
            snapshot.listings, snapshot.criteria, DEFAULT_CONFIG, evidence=snapshot.evidence
        )
        return snapshot, ranked

    def _run_pair(self, first, second):
        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(first), executor.submit(second)]
            results = [future.result(timeout=60) for future in futures]
        self.assertEqual(
            [status for status, _ in results],
            ["ok", "ok"],
            f"deletion/publish race surfaced an error: {results}",
        )
        return results

    def test_delete_wins_after_snapshot_publish_reports_user_gone(self):
        """Explicit phases (issue #475 review round 3, MINOR finding 4): the
        snapshot is taken, the delete commits, and only then does the
        publish run -- it must cleanly report ``USER_GONE``."""
        snapshot, ranked = self._snapshot_and_ranked()
        user_id = self.user.pk
        deleted = threading.Event()

        def _delete():
            try:
                User.objects.filter(pk=user_id).delete()
                deleted.set()
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                deleted.set()
                return ("error", exc)
            finally:
                connections.close_all()

        def _publish():
            try:
                self.assertTrue(deleted.wait(timeout=30))
                return ("ok", publish(snapshot, ranked))
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        results = self._run_pair(_delete, _publish)
        self.assertEqual(results[1][1], PublishOutcome.USER_GONE)
        self.assertFalse(User.objects.filter(pk=user_id).exists())
        self.assertFalse(JobMatch.objects.filter(user_id=user_id).exists())

    def test_publish_wins_delete_blocks_on_state_lock_until_commit(self):
        """Explicit phases: the publish holds the ``MatchResultState`` row
        lock (SLEEP inside the transaction) before the delete starts; the
        delete must wait for the publish to commit, so the publish reports
        ``PUBLISHED`` and the delete finishes strictly after it."""
        snapshot, ranked = self._snapshot_and_ranked()
        user_id = self.user.pk
        publish_locked = threading.Event()
        marks = {}

        def _publish():
            try:
                with transaction.atomic():
                    MatchResultState.objects.select_for_update().filter(
                        user_id=user_id
                    ).first()
                    publish_locked.set()
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT SLEEP(0.5)")
                    outcome = publish(snapshot, ranked)
                marks["publish_committed"] = time.monotonic()
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        def _delete():
            try:
                self.assertTrue(publish_locked.wait(timeout=30))
                User.objects.filter(pk=user_id).delete()
                marks["delete_finished"] = time.monotonic()
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        results = self._run_pair(_publish, _delete)
        self.assertEqual(results[0][1], PublishOutcome.PUBLISHED)
        self.assertGreaterEqual(marks["delete_finished"], marks["publish_committed"])
        self.assertFalse(User.objects.filter(pk=user_id).exists())
        self.assertFalse(MatchResultState.objects.filter(user_id=user_id).exists())

    def test_concurrent_snapshot_serializes_behind_an_in_flight_publish(self):
        """A snapshot attempted while a publish holds the
        ``MatchResultState`` row lock must block until the publish's
        transaction commits (issue #475 review round 2, MINOR finding 4):
        MySQL's ``SLEEP()`` inside the locked transaction gives the
        concurrent snapshot a real window to attempt -- and be forced to
        wait for -- the lock before the publish releases it."""
        snapshot = open_snapshot(self.user, config=DEFAULT_CONFIG, max_listings=500)
        ranked = rank_listings(
            snapshot.listings, snapshot.criteria, DEFAULT_CONFIG, evidence=snapshot.evidence
        )
        lock_held = threading.Event()

        def _slow_publish():
            try:
                with transaction.atomic():
                    MatchResultState.objects.select_for_update().filter(
                        user_id=self.user.pk
                    ).first()
                    lock_held.set()
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT SLEEP(0.5)")
                    outcome = publish(snapshot, ranked)
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        def _concurrent_snapshot():
            try:
                lock_held.wait(timeout=30)
                started = time.monotonic()
                result = open_snapshot(
                    self.user, config=DEFAULT_CONFIG, max_listings=500, force=True
                )
                elapsed = time.monotonic() - started
                return ("ok", (result, elapsed))
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [
                executor.submit(_slow_publish),
                executor.submit(_concurrent_snapshot),
            ]
            results = [future.result(timeout=60) for future in futures]

        self.assertEqual(
            [status for status, _ in results],
            ["ok", "ok"],
            f"snapshot/publish race surfaced an error: {results}",
        )
        publish_outcome = results[0][1]
        self.assertEqual(publish_outcome, PublishOutcome.PUBLISHED)
        _snapshot_result, elapsed = results[1][1]
        # The snapshot could only proceed once the publish's transaction
        # released the row lock at commit, so it must have waited for
        # roughly the sleep duration rather than reading a half-updated row.
        self.assertGreaterEqual(elapsed, 0.3)

    def _delete_against(self, hold, then_write):
        """Run ``delete_account`` while a writer holds one of the reader's rows.

        ``hold`` takes the writer's row lock; ``then_write`` adds a row that
        points at the account, once the delete has had time to block.
        """
        user_id = self.user.pk
        held = threading.Event()

        def _writer():
            try:
                with transaction.atomic():
                    hold()
                    held.set()
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT SLEEP(0.5)")
                    outcome = then_write()
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                held.set()
                return ("error", exc)
            finally:
                connections.close_all()

        def _delete():
            try:
                self.assertTrue(held.wait(timeout=30))
                delete_account(user_id)
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        results = self._run_pair(_writer, _delete)
        self.assertFalse(User.objects.filter(pk=user_id).exists())
        self.assertFalse(JobMatch.objects.filter(user_id=user_id).exists())
        self.assertFalse(UserPreference.objects.filter(user_id=user_id).exists())
        self.assertFalse(UserPreferenceAudit.objects.filter(user_id=user_id).exists())
        return results[0][1]

    def test_delete_account_waits_for_an_in_flight_match_publish(self):
        snapshot, ranked = self._snapshot_and_ranked()
        user_id = self.user.pk

        outcome = self._delete_against(
            lambda: MatchResultState.objects.select_for_update().get(user_id=user_id),
            lambda: publish(snapshot, ranked),
        )

        self.assertEqual(outcome, PublishOutcome.PUBLISHED)

    def test_delete_account_waits_for_a_priorities_save(self):
        outcome = self._delete_against(
            lambda: UserPreference.objects.select_for_update().get(user=self.user),
            lambda: apply_patch_to_user(self.user, {"set": {"notes": "remote"}}),
        )

        self.assertTrue(outcome["changed"])

    def test_delete_account_waits_for_an_assistant_turn(self):
        """A turn claims its conversation and then adds its messages."""
        chat = JobSearchConversation.objects.create(owner=self.user)

        self._delete_against(
            lambda: JobSearchConversation.objects.filter(pk=chat.pk).update(
                active=True
            ),
            lambda: JobSearchMessage.objects.create(
                conversation=chat, role="assistant", content="reply"
            ),
        )

        self.assertFalse(
            JobSearchMessage.objects.filter(conversation_id=chat.pk).exists()
        )

    def _correction(self):
        staff = User.objects.create_user("moderator", is_staff=True)
        correction = CompanyCorrection.objects.create(
            requester=self.user,
            organization=self.organization,
            field_key=CompanyFieldEvidence.FieldKey.RTO_POLICY,
            proposed_value="Remote",
            evidence_url="https://corrections.example.org/proof",
            idempotency_key=uuid.uuid4(),
        )
        correction.admin_note = "ask the reader"
        request = RequestFactory().post("/")
        request.user = staff
        model_admin = CompanyCorrectionAdmin(CompanyCorrection, admin.site)
        form = SimpleNamespace(changed_data=["admin_note"])

        def _save():
            model_admin.save_model(request, correction, form, change=True)

        return model_admin, _save

    def _assert_note_blanked(self):
        note = OperationalChangeAudit.objects.get(action="note")
        self.assertEqual(note.new_value, {"admin_note": ""})

    def test_delete_account_blanks_a_note_saved_while_it_runs(self):
        model_admin, save = self._correction()
        saved = threading.Event()
        real_audit = model_admin._audit

        def _slow_audit(*args):
            # The correction row is updated and locked; the note is not yet in.
            saved.set()
            time.sleep(0.5)
            real_audit(*args)

        def _staff():
            try:
                with mock.patch.object(model_admin, "_audit", _slow_audit):
                    save()
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                saved.set()
                return ("error", exc)
            finally:
                connections.close_all()

        def _delete():
            try:
                self.assertTrue(saved.wait(timeout=30))
                delete_account(self.user.pk)
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        self._run_pair(_staff, _delete)
        self._assert_note_blanked()

    def test_publish_behind_a_delete_account_reports_user_gone(self):
        from crank.services import account_deletion

        snapshot, ranked = self._snapshot_and_ranked()
        user_id = self.user.pk
        locked = threading.Event()
        real_anonymise = account_deletion._anonymise_admin_log

        def _slow_anonymise(user):
            locked.set()
            time.sleep(0.5)
            real_anonymise(user)

        def _delete():
            try:
                with mock.patch.object(
                    account_deletion, "_anonymise_admin_log", _slow_anonymise
                ):
                    delete_account(user_id)
                return ("ok", None)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                locked.set()
                return ("error", exc)
            finally:
                connections.close_all()

        def _publish():
            try:
                self.assertTrue(locked.wait(timeout=30))
                return ("ok", publish(snapshot, ranked))
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        results = self._run_pair(_delete, _publish)
        self.assertEqual(results[1][1], PublishOutcome.USER_GONE)
        self.assertFalse(User.objects.filter(pk=user_id).exists())

    def _run_locked_load_current_blocks_publish(self, *, outer_atomic):
        """The reader holds the state lock mid-materialization (the fail-closed
        locked read), signalled with explicit events; a concurrent publish
        must not finish until the reader commits."""
        from unittest import mock

        from crank.services import match_results

        recompute_user(self.user, reason="preference")
        snapshot, ranked = self._snapshot_and_ranked_force()
        real_queryset = match_results.current_generation_queryset
        in_materialization = threading.Event()
        release_reader = threading.Event()
        marks = {}

        def _held_queryset(user, *, generation=None):
            in_materialization.set()
            self.assertTrue(release_reader.wait(timeout=30))
            return real_queryset(user, generation=generation)

        def _reader():
            try:
                # Zero optimistic attempts: go straight to the locked read.
                with mock.patch.object(
                    match_results, "_LOAD_CURRENT_MAX_ATTEMPTS", 0
                ), mock.patch.object(
                    match_results, "current_generation_queryset", _held_queryset
                ):
                    if outer_atomic:
                        with transaction.atomic():
                            result = match_results.load_current(self.user)
                            marks["reader_done"] = time.monotonic()
                    else:
                        result = match_results.load_current(self.user)
                        marks["reader_done"] = time.monotonic()
                return ("ok", result)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        def _publisher():
            try:
                self.assertTrue(in_materialization.wait(timeout=30))
                threading.Timer(0.7, release_reader.set).start()
                outcome = publish(snapshot, ranked)
                marks["publish_done"] = time.monotonic()
                return ("ok", outcome)
            except Exception as exc:  # noqa: BLE001 - surfaced via the result
                return ("error", exc)
            finally:
                connections.close_all()

        results = self._run_pair(_reader, _publisher)
        state, rows = results[0][1]
        self.assertEqual(results[1][1], PublishOutcome.PUBLISHED)
        # The reader saw the pre-publish generation as one consistent pair...
        self.assertTrue(all(r.result_generation == state.current_generation for r in rows))
        # ...and the publish could only commit after the reader released.
        self.assertGreaterEqual(marks["publish_done"], marks["reader_done"])

    def _snapshot_and_ranked_force(self):
        snapshot = open_snapshot(
            self.user, config=DEFAULT_CONFIG, max_listings=500, force=True
        )
        ranked = rank_listings(
            snapshot.listings, snapshot.criteria, DEFAULT_CONFIG, evidence=snapshot.evidence
        )
        return snapshot, ranked

    def test_locked_load_current_blocks_publish_until_reader_commits(self):
        self._run_locked_load_current_blocks_publish(outer_atomic=False)

    def test_locked_load_current_inside_outer_atomic_blocks_publish_until_commit(self):
        self._run_locked_load_current_blocks_publish(outer_atomic=True)
