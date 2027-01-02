# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Tests for deleting a reader's account and its data (issue #654)."""

import uuid
from collections import Counter
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from allauth.account.models import EmailAddress, EmailConfirmation
from allauth.socialaccount.models import SocialAccount, SocialToken
from django.apps import apps
from django.contrib import admin
from django.contrib.admin.models import CHANGE, DELETION, LogEntry
from django.contrib.auth.models import Group, Permission, User
from django.contrib.contenttypes.models import ContentType
from django.contrib.sessions.backends.db import SessionStore
from django.contrib.sessions.models import Session
from django.db import DatabaseError, connection
from django.db.models import CASCADE, SET_NULL
from django.db.models.query import QuerySet
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone

from crank.models.company_correction import CompanyCorrection
from crank.models.company_profile import (
    CompanyFieldEvidence,
    CompanyProfileObservation,
)
from crank.models.company_request import CompanyRequest
from crank.models.conversation import Conversation, Message
from crank.models.employer import EmployerAlias
from crank.models.job import JobListing, JobSourceCatalog
from crank.models.job_match import JobMatch, MatchResultState
from crank.models.job_search import (
    JobSearchConversation,
    JobSearchMessage,
    JobSearchTurn,
)
from crank.models.monitoring import CapabilitySwitch, OperationalChangeAudit
from crank.models.organization import Organization
from crank.models.preference import UserPreference, UserPreferenceAudit
from crank.models.source import ApprovalState, SourceCatalog
from crank.services import company_evidence
from crank.services.account_deletion import (
    DELETED_ACCOUNT_LABEL,
    AccountDeletionRefused,
    delete_account,
)

#: Section 5.1's "Deleted" table: every table that must lose the reader's rows.
DELETED_TABLES = {
    "auth_user",
    "auth_user_groups",
    "auth_user_user_permissions",
    "account_emailaddress",
    "account_emailconfirmation",
    "socialaccount_socialaccount",
    "socialaccount_socialtoken",
    "crank_userpreference",
    "crank_userpreferenceaudit",
    "crank_jobsearchconversation",
    "crank_jobsearchmessage",
    "crank_jobsearchturn",
    "crank_conversation",
    "crank_message",
    "crank_jobmatch",
    "crank_matchresultstate",
    "crank_companyrequest",
    "crank_companycorrection",
    "django_session",
}

#: Tables where something the reader caused is meant to outlive the account.
KEPT_TABLES = {
    "django_admin_log",
    "crank_operationalchangeaudit",
    "crank_companyfieldevidence",
    "crank_organization",
    "crank_publicationevent",
}


def snapshot():
    """Every row of every table, as ``{table: Counter[row]}``."""
    tables = {}
    with connection.cursor() as cursor:
        for table in connection.introspection.table_names(cursor):
            cursor.execute(f"SELECT * FROM {connection.ops.quote_name(table)}")
            tables[table] = Counter(repr(row) for row in cursor.fetchall())
    return tables


def added(after, before):
    """Rows of ``after`` that ``before`` does not have, by table."""
    return {
        table: rows - before.get(table, Counter())
        for table, rows in after.items()
        if rows - before.get(table, Counter())
    }


def places_holding(markers):
    """``(table, column)`` pairs holding any marker, decoded sessions included."""
    found = set()
    with connection.cursor() as cursor:
        for table in connection.introspection.table_names(cursor):
            cursor.execute(f"SELECT * FROM {connection.ops.quote_name(table)}")
            columns = [column[0] for column in cursor.description]
            for row in cursor.fetchall():
                for column, value in zip(columns, row):
                    if any(m in str(value).lower() for m in markers):
                        found.add((table, column))
    for session in Session.objects.all():
        decoded = str(session.get_decoded()).lower()
        if any(m in decoded for m in markers):
            found.add(("django_session", "decoded"))
    return found


def log_entry(actor, model, object_id, text, action=CHANGE):
    return LogEntry.objects.create(
        user=actor,
        content_type=ContentType.objects.get_for_model(model),
        object_id=str(object_id),
        object_repr=text,
        action_flag=action,
    )


def make_session(user_id, uid, *, expired=False):
    store = SessionStore()
    store["_auth_user_id"] = str(user_id)
    store["account_authentication_methods"] = [
        {"method": "socialaccount", "provider": "google", "uid": uid}
    ]
    store.create()
    if expired:
        Session.objects.filter(pk=store.session_key).update(
            expire_date=timezone.now() - timedelta(minutes=1)
        )
    return store.session_key


class AccountDeletionTestCase(TestCase):
    MARKERS = ("zzmarker", "zzfirst", "zzlast", "zzuid")

    def setUp(self):
        self.staff = User.objects.create_user("moderator", is_staff=True)
        self.group = Group.objects.create(name="beta readers")
        source = JobSourceCatalog.objects.create(
            name="Synthetic",
            adapter_key="synthetic.v1",
            base_url="https://jobs.example.test",
            approval_state=JobSourceCatalog.ApprovalState.APPROVED,
            enabled=True,
        )
        self.listing = JobListing.all_objects.create(
            source=source,
            external_id="engineer",
            canonical_url="https://jobs.example.test/engineer",
            employer_name="Acme",
            title="Engineer",
            first_seen_at=timezone.now(),
            last_seen_at=timezone.now(),
            status=JobListing.Status.ACTIVE,
        )

    def fill(self, username, email, first, last, uid):
        """Give one reader a row in every table that can name or point at them."""
        user = User.objects.create_user(
            username, email=email, password="secret", first_name=first, last_name=last
        )
        user.groups.add(self.group)
        user.user_permissions.add(Permission.objects.first())
        address = EmailAddress.objects.create(user=user, email=email, primary=True)
        EmailConfirmation.create(address)
        social = SocialAccount.objects.create(
            user=user,
            provider="google",
            uid=uid,
            extra_data={"sub": uid, "email": email, "name": f"{first} {last}"},
        )
        SocialToken.objects.create(account=social, token=f"token-{uid}")
        preference = UserPreference.objects.create(user=user)
        UserPreferenceAudit.objects.create(
            user=user, action=UserPreferenceAudit.Action.CREATED
        )
        chat = JobSearchConversation.objects.create(owner=user)
        JobSearchMessage.objects.create(
            conversation=chat, role="user", content=f"I am {first} {last}, {email}"
        )
        JobSearchTurn.objects.create(conversation=chat, turn_key="turn-1")
        old_chat = Conversation.objects.create(user=user, title=f"{first}'s chat")
        Message.objects.create(conversation=old_chat, role="U", content=email)
        match = JobMatch.objects.create(
            user=user,
            listing=self.listing,
            preference_version=3,
            ranker_version="1",
            score=1.0,
            first_matched_at=timezone.now(),
            last_matched_at=timezone.now(),
        )
        MatchResultState.objects.create(user=user)

        # A suggestion that became a company, and an accepted correction.
        company = Organization.objects.create(name=f"Company {len(uid)} {uid[-2:]}")
        request = CompanyRequest.objects.create(
            requester=user,
            company_name=f"Suggested {uid[-2:]}",
            website_url="https://suggested.example.org",
            reason=f"{first} {last} works there",
            approved_organization=company,
        )
        correction = CompanyCorrection.objects.create(
            requester=user,
            organization=company,
            field_key=CompanyFieldEvidence.FieldKey.RTO_POLICY,
            proposed_value="Remote",
            evidence_url="https://corrections.example.org/proof",
            note=f"From {first} {last} <{email}>",
            idempotency_key=uuid.uuid4(),
        )
        evidence = company_evidence.accept_correction(
            correction, reviewer=self.staff, allow_stale=True
        )
        for target_type, target in (
            ("company_request", request),
            ("company_correction", correction),
        ):
            for action, old, new in (
                (
                    "note",
                    {"admin_note": f"first draft about {first}"},
                    {"admin_note": f"ask {first} {email}"},
                ),
                ("reject", {"status": "pending"}, {"status": "rejected"}),
            ):
                OperationalChangeAudit.record(
                    actor=self.staff,
                    target_type=target_type,
                    target_id=target.pk,
                    action=action,
                    old_value=old,
                    new_value=new,
                )

        # One admin-log entry for each model whose str() names the reader.
        for row in (user, address, social, preference, old_chat, match):
            log_entry(self.staff, type(row), row.pk, str(row)[:200])
        # Logged under an earlier username: only the row id finds it.
        log_entry(self.staff, User, user.pk, f"{username}-before-rename")
        # Rows that staff deleted earlier: only the text finds them.
        for model, text in (
            (User, username),
            (EmailAddress, email.upper()),
            (SocialAccount, username),
            (UserPreference, f"Preferences for {username}"),
            (Conversation, f"Conversation 9999 for {username}"),
            (JobMatch, f"Engineer (Acme) for {username}"),
        ):
            log_entry(self.staff, model, 999000 + user.pk, text, DELETION)

        keys = [make_session(user.pk, uid), make_session(user.pk, uid)]
        return user, keys, company, evidence

    def fill_reader(self):
        return self.fill(
            "zzmarker", "zzmarker@example.test", "Zzfirst", "Zzlast", "zzuid-111"
        )

    def fill_other(self):
        return self.fill("otto", "otto@example.test", "Otto", "Olsen", "uid-222")


class DeleteAccountTests(AccountDeletionTestCase):
    def test_removes_the_reader_from_every_table_and_leaves_the_other_alone(self):
        empty = snapshot()
        _, other_keys, _, _ = self.fill_other()
        before_reader = snapshot()
        user, keys, company, evidence = self.fill_reader()
        make_session(user.pk, "zzuid-111", expired=True)
        with_reader = snapshot()

        reader_rows = added(with_reader, before_reader)
        other_rows = added(before_reader, empty)
        # The fixture really does put both readers in every table at stake.
        self.assertLessEqual(DELETED_TABLES, set(reader_rows))
        self.assertLessEqual(DELETED_TABLES, set(other_rows))
        self.assertLessEqual(
            {
                ("auth_user", "username"),
                ("auth_user", "first_name"),
                ("auth_user", "last_name"),
                ("account_emailaddress", "email"),
                ("socialaccount_socialaccount", "uid"),
                ("django_admin_log", "object_repr"),
                ("django_session", "decoded"),
                ("crank_operationalchangeaudit", "new_value"),
            },
            places_holding(self.MARKERS),
        )

        delete_account(user.pk)

        self.assertEqual(places_holding(self.MARKERS), set())
        after = snapshot()
        # Every row that was there before the reader is there, unchanged.
        for table, rows in before_reader.items():
            self.assertEqual(rows - after[table], Counter(), table)
        # Nothing of the reader's is left where rows are deleted.
        for table in DELETED_TABLES:
            self.assertEqual(after[table], before_reader[table], table)
        self.assertEqual(set(added(after, before_reader)), KEPT_TABLES)
        for key in other_keys:
            self.assertTrue(Session.objects.filter(pk=key).exists())
        for key in keys:
            self.assertFalse(Session.objects.filter(pk=key).exists())

        # What stays.
        evidence.refresh_from_db()
        self.assertEqual(evidence.value_text, "Remote")
        self.assertTrue(Organization.objects.filter(pk=company.pk).exists())
        # The 13 entries about the reader are kept, renamed.
        self.assertEqual(
            LogEntry.objects.filter(object_repr=DELETED_ACCOUNT_LABEL).count(), 13
        )
        notes = OperationalChangeAudit.objects.filter(action="note")
        self.assertEqual(
            notes.filter(
                old_value={"admin_note": ""}, new_value={"admin_note": ""}
            ).count(),
            2,
        )
        self.assertEqual(notes.count(), 4)
        # The other rows about the reader's submissions keep what they say.
        self.assertEqual(
            OperationalChangeAudit.objects.filter(
                action="reject", new_value={"status": "rejected"}
            ).count(),
            4,
        )

    def test_expired_sessions_of_anyone_are_cleared(self):
        user = User.objects.create_user("reader")
        stale = make_session(self.staff.pk, "uid-staff", expired=True)
        anonymous = SessionStore()
        anonymous["draft"] = "x"
        anonymous.create()

        delete_account(user.pk)

        self.assertFalse(Session.objects.filter(pk=stale).exists())
        self.assertTrue(Session.objects.filter(pk=anonymous.session_key).exists())

    def test_admin_log_text_that_belongs_to_someone_else_is_left(self):
        reader = User.objects.create_user("reader", email="shared@example.test")
        # Another account whose username is the reader's address, and another
        # account that has the same address.
        namesake = User.objects.create_user("shared@example.test")
        address = EmailAddress.objects.create(user=namesake, email=reader.email)
        untouched = [
            log_entry(self.staff, User, namesake.pk, str(namesake)),
            log_entry(self.staff, EmailAddress, address.pk, str(address)),
            # Not one of the six models, though the text matches.
            log_entry(self.staff, Organization, 5, "reader"),
            # A longer username that merely ends the same way.
            log_entry(self.staff, UserPreference, 999, "Preferences for newsreader"),
            # A deleted row of someone whose address ends in the reader's.
            log_entry(
                self.staff, EmailAddress, 998, "not-shared@example.test", DELETION
            ),
        ]
        texts = [entry.object_repr for entry in untouched]

        delete_account(reader.pk)

        for entry, text in zip(untouched, texts):
            entry.refresh_from_db()
            self.assertEqual(entry.object_repr, text)

    def test_address_known_only_to_google_is_found(self):
        reader = User.objects.create_user("reader")
        SocialAccount.objects.create(
            user=reader,
            provider="google",
            uid="uid-1",
            extra_data={"email": "only-google@example.test"},
        )
        entry = log_entry(
            self.staff, EmailAddress, 999, "only-google@example.test", DELETION
        )

        delete_account(reader.pk)

        entry.refresh_from_db()
        self.assertEqual(entry.object_repr, DELETED_ACCOUNT_LABEL)

    def test_each_source_of_an_address_is_matched(self):
        reader = User.objects.create_user("reader", email="account@example.test")
        EmailAddress.objects.create(user=reader, email="added@example.test")
        entries = [
            log_entry(self.staff, User, 999, "account@example.test", DELETION),
            log_entry(self.staff, EmailAddress, 999, "added@example.test", DELETION),
        ]

        delete_account(reader.pk)

        for entry in entries:
            entry.refresh_from_db()
            self.assertEqual(entry.object_repr, DELETED_ACCOUNT_LABEL)

    def _note(self, target_type, target_id, text):
        OperationalChangeAudit.record(
            actor=self.staff,
            target_type=target_type,
            target_id=target_id,
            action="note",
            old_value={"admin_note": ""},
            new_value={"admin_note": text},
        )
        return OperationalChangeAudit.objects.latest("pk")

    def test_notes_on_others_submissions_with_the_same_id_are_left(self):
        reader = User.objects.create_user("reader")
        other = User.objects.create_user("other")
        company = Organization.objects.create(name="Noted company")

        def submissions(pk, requester, correction_requester):
            CompanyRequest.objects.create(
                pk=pk,
                requester=requester,
                company_name=f"Suggested {pk}",
                website_url=f"https://s{pk}.example.org",
            )
            CompanyCorrection.objects.create(
                pk=pk,
                requester=correction_requester,
                organization=company,
                field_key=CompanyFieldEvidence.FieldKey.RTO_POLICY,
                proposed_value="Remote",
                evidence_url="https://corrections.example.org/proof",
                idempotency_key=uuid.uuid4(),
            )

        # Request 7001 and correction 7002 are the reader's; the rows of the
        # other kind with those ids are somebody else's.
        submissions(7001, reader, other)
        submissions(7002, other, reader)
        mine = [
            self._note("company_request", 7001, "mine"),
            self._note("company_correction", 7002, "mine"),
        ]
        theirs = [
            self._note("company_correction", 7001, "theirs"),
            self._note("company_request", 7002, "theirs"),
        ]

        delete_account(reader.pk)

        for note in mine:
            note.refresh_from_db()
            self.assertEqual(note.new_value, {"admin_note": ""})
        for note in theirs:
            note.refresh_from_db()
            self.assertEqual(note.new_value, {"admin_note": "theirs"})

    def test_notes_about_submissions_already_gone_are_blanked(self):
        reader, _, company, _ = self.fill_reader()
        # Deleting the company takes its corrections and leaves their notes.
        company.delete()
        self.assertFalse(CompanyCorrection.objects.filter(requester=reader).exists())
        # Nobody can tell whose a vanished submission was, so this goes too.
        other = self._note("company_request", 987654, "about someone else")

        delete_account(reader.pk)

        self.assertEqual(places_holding(self.MARKERS), set())
        other.refresh_from_db()
        self.assertEqual(other.new_value, {"admin_note": ""})

    def test_account_already_gone_returns_quietly(self):
        user, _, _, _ = self.fill_reader()
        delete_account(user.pk)
        make_session(self.staff.pk, "uid-staff", expired=True)
        before = snapshot()

        self.assertIsNone(delete_account(user.pk))

        self.assertEqual(snapshot(), before)

    def test_locks_are_taken_in_order_with_the_account_last(self):
        user, _, _, _ = self.fill_reader()
        locked = []
        fetch_all = QuerySet._fetch_all

        def _record(queryset):
            if queryset.query.select_for_update and queryset._result_cache is None:
                self.assertTrue(connection.in_atomic_block)
                locked.append(queryset.model)
            fetch_all(queryset)

        with patch.object(QuerySet, "_fetch_all", _record):
            delete_account(user.pk)

        self.assertEqual(
            locked, [MatchResultState, JobSearchConversation, UserPreference, User]
        )


class DeleteAccountRefusalTests(AccountDeletionTestCase):
    def assert_refused(self, user, reason):
        make_session(self.staff.pk, "uid-staff", expired=True)
        before = snapshot()
        with self.assertRaises(AccountDeletionRefused) as caught:
            delete_account(user.pk)
        self.assertEqual(caught.exception.reason, reason)
        self.assertEqual(snapshot(), before)

    def test_staff_are_refused(self):
        # Made staff after the caller read the account: the locked row decides.
        user, _, _, _ = self.fill_reader()
        User.objects.filter(pk=user.pk).update(is_staff=True)
        self.assertFalse(user.is_staff)
        self.assert_refused(user, AccountDeletionRefused.STAFF)

    def test_superusers_are_refused(self):
        user, _, _, _ = self.fill_reader()
        User.objects.filter(pk=user.pk).update(is_superuser=True)
        self.assert_refused(user, AccountDeletionRefused.STAFF)

    def test_an_account_with_its_own_admin_log_entries_is_refused(self):
        user, _, _, _ = self.fill_reader()
        log_entry(user, Organization, 1, "Acme")
        self.assert_refused(user, AccountDeletionRefused.ADMIN_HISTORY)


class FormerStaffRefusalTests(TestCase):
    """Former staff who only used admin actions have no admin-log entries.

    Each test names them through the real writer of one link, empties every
    other link, and expects the refusal to rest on that one.
    """

    def setUp(self):
        self.former = User.objects.create_superuser("former", password="secret")
        self.client.force_login(self.former)

    def act(self, model, action, row, **extra):
        url = reverse(
            f"admin:{model._meta.app_label}_{model._meta.model_name}_changelist"
        )
        response = self.client.post(
            url,
            {"action": action, "_selected_action": [row.pk], "confirm": "yes", **extra},
        )
        self.assertEqual(response.status_code, 302)

    def assert_refused_for(self, kept):
        User.objects.filter(pk=self.former.pk).update(
            is_staff=False, is_superuser=False
        )
        Session.objects.all().delete()
        self.assertFalse(LogEntry.objects.filter(user=self.former).exists())
        for name in UserRelationInventoryTests.UNLINKED:
            label, field = name.rsplit(".", 1)
            rows = apps.get_model(label)._base_manager.filter(**{field: self.former})
            if name == kept:
                self.assertTrue(rows.exists(), name)
            else:
                rows.update(**{field: None})
        before = snapshot()

        with self.assertRaises(AccountDeletionRefused) as caught:
            delete_account(self.former.pk)

        self.assertEqual(
            caught.exception.reason, AccountDeletionRefused.ADMIN_HISTORY
        )
        self.assertEqual(snapshot(), before)

    def company(self, **kwargs):
        return Organization.objects.create(name="Reviewed company", **kwargs)

    def rating_source(self):
        return SourceCatalog.objects.create(
            organization=self.company(status=1, gives_ratings=True),
            adapter_key="rating.v1",
            base_url="https://ratings.example.test",
            approval_state=ApprovalState.APPROVED,
            enabled=True,
        )

    def test_source_catalog_audit_user(self):
        self.act(SourceCatalog, "disable_sources", self.rating_source())
        self.assert_refused_for("crank.SourceCatalogAudit.user")

    def test_operational_change_audit_actor(self):
        switch = CapabilitySwitch.objects.create(key="interactive_agent", enabled=True)
        self.act(CapabilitySwitch, "disable_capabilities", switch)
        self.assert_refused_for("crank.OperationalChangeAudit.actor")

    def test_crawl_run_requested_by(self):
        # Only the network call is replaced.
        with patch(
            "crank.services.crawl_runs._execute",
            return_value=SimpleNamespace(counts={}),
        ):
            self.act(SourceCatalog, "trigger_crawls", self.rating_source())
        self.assert_refused_for("crank.CrawlRun.requested_by")

    def test_company_profile_observation_reviewed_by(self):
        observation = CompanyProfileObservation.objects.create(
            source_url="https://jobs.example.test/about",
            observed_name="Acme",
            observed_at=timezone.now(),
        )
        # What the confirmation page carries: a digest of what was reviewed.
        reviewed = admin.site._registry[CompanyProfileObservation]
        self.act(
            CompanyProfileObservation,
            "reject_observations",
            observation,
            observation_digest=reviewed.observations_digest([observation]),
        )
        self.assert_refused_for("crank.CompanyProfileObservation.reviewed_by")

    def test_company_correction_reviewed_by(self):
        correction = CompanyCorrection.objects.create(
            requester=User.objects.create_user("suggester"),
            organization=self.company(),
            field_key=CompanyFieldEvidence.FieldKey.RTO_POLICY,
            proposed_value="Remote",
            evidence_url="https://corrections.example.org/proof",
            idempotency_key=uuid.uuid4(),
        )
        self.act(CompanyCorrection, "reject_corrections", correction)
        self.assert_refused_for("crank.CompanyCorrection.reviewed_by")

    def test_employer_alias_reviewed_by(self):
        alias = EmployerAlias.objects.create(
            organization=self.company(),
            kind=EmployerAlias.AliasKind.NAME,
            value="acme",
        )
        self.act(EmployerAlias, "reject_aliases", alias)
        self.assert_refused_for("crank.EmployerAlias.reviewed_by")


class DeleteAccountRollbackTests(AccountDeletionTestCase):
    def test_an_error_at_the_last_step_leaves_every_row(self):
        user, _, _, _ = self.fill_reader()
        make_session(user.pk, "zzuid-111", expired=True)
        before = snapshot()
        real_delete = User.delete

        def _delete_then_fail(account):
            real_delete(account)
            raise DatabaseError("lost connection")

        with patch.object(User, "delete", _delete_then_fail):
            with self.assertRaises(DatabaseError):
                delete_account(user.pk)

        self.assertEqual(snapshot(), before)


class UserRelationInventoryTests(TestCase):
    """Fails when a relation to the user model appears that nobody classified.

    Classify a new one here and, unless a cascade already covers it, handle it
    in ``crank.services.account_deletion``.
    """

    DELETED = {
        "account.EmailAddress.user",
        "socialaccount.SocialAccount.user",
        "crank.UserPreference.user",
        "crank.UserPreferenceAudit.user",
        "crank.JobSearchConversation.owner",
        "crank.Conversation.user",
        "crank.JobMatch.user",
        "crank.MatchResultState.user",
        "crank.CompanyRequest.requester",
        "crank.CompanyCorrection.requester",
        # Accounts with entries here are refused, so none are ever cascaded.
        "admin.LogEntry.user",
        "auth.User_groups.user",
        "auth.User_user_permissions.user",
    }
    #: Staff columns: the row stays and the link is emptied.
    UNLINKED = {
        "crank.SourceCatalogAudit.user",
        "crank.CrawlRun.requested_by",
        "crank.CompanyProfileObservation.reviewed_by",
        "crank.CompanyCorrection.reviewed_by",
        "crank.EmployerAlias.reviewed_by",
        "crank.OperationalChangeAudit.actor",
    }
    #: Declared on the user model itself; their rows are the through tables.
    MANY_TO_MANY = {"groups", "user_permissions"}

    def test_every_relation_to_the_user_model_is_classified(self):
        found = {}
        many_to_many = set()
        for field in User._meta.get_fields(include_hidden=True):
            if not field.is_relation:
                continue
            if field.auto_created:
                name = f"{field.related_model._meta.label}.{field.field.name}"
                found[name] = field.on_delete
            else:
                many_to_many.add(field.name)

        self.assertEqual(set(found), self.DELETED | self.UNLINKED)
        self.assertEqual(many_to_many, self.MANY_TO_MANY)
        for name, on_delete in found.items():
            expected = CASCADE if name in self.DELETED else SET_NULL
            self.assertIs(on_delete, expected, name)
