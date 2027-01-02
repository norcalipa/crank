# Copyright (c) 2024 Isaac Adams
# Licensed under the MIT License. See LICENSE file in the project root for full license information.
"""Delete a reader's account and the data tied to it (issue #654).

``user.delete()`` alone cascades every row that points at the account, but
leaves the reader's name or address in the Django admin log, their account id
and Google id in session rows, and staff notes about their submissions in the
operational change audit. :func:`delete_account` removes those too, in the
same transaction.
"""
from django.contrib.admin.models import LogEntry
from django.contrib.auth import SESSION_KEY, get_user_model
from django.contrib.contenttypes.models import ContentType
from django.contrib.sessions.backends.db import SessionStore
from django.contrib.sessions.models import Session
from django.db import transaction
from django.db.models import SET_NULL, Q
from django.utils import timezone

from allauth.account.models import EmailAddress
from allauth.socialaccount.models import SocialAccount

from crank.models.company_correction import CompanyCorrection
from crank.models.company_request import CompanyRequest
from crank.models.conversation import Conversation
from crank.models.job_match import JobMatch, MatchResultState
from crank.models.job_search import JobSearchConversation
from crank.models.monitoring import OperationalChangeAudit
from crank.models.preference import UserPreference

#: What an admin-log entry about one of the reader's rows reads afterwards.
DELETED_ACCOUNT_LABEL = "Deleted account"


class AccountDeletionRefused(Exception):
    """The account may not be deleted here; nothing was changed.

    ``reason`` is :attr:`STAFF` or :attr:`ADMIN_HISTORY`.
    """

    STAFF = "staff"
    ADMIN_HISTORY = "admin_history"

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def delete_account(user_id):
    """Delete the account ``user_id`` and everything tied to it.

    Returns quietly when the account is already gone. Raises
    :class:`AccountDeletionRefused` for staff and superusers, and with
    ``ADMIN_HISTORY`` for an account that has entries of its own in the admin
    log or is named by any link that deleting it would empty, such as the
    reviewer of a correction. Admin actions write no admin-log entry, so those
    links can be the only record of what a former staff member did. Staff can
    also pick any account by hand as ``EmployerAlias.reviewed_by``; a reader
    picked there is refused too.

    Any database error, a lock conflict included, rolls the whole deletion
    back and propagates, so the call can be repeated.
    """
    with transaction.atomic():
        user = _lock_account(user_id)
        if user is None:
            return
        if user.is_staff or user.is_superuser:
            raise AccountDeletionRefused(AccountDeletionRefused.STAFF)
        # Deleting a former staff member would erase the record of what they
        # changed: the admin log cascades with its author, and the other
        # links to them are set to NULL.
        if LogEntry.objects.filter(user_id=user.pk).exists() or _has_staff_links(user):
            raise AccountDeletionRefused(AccountDeletionRefused.ADMIN_HISTORY)
        # The longest step, so it runs first: notes and admin-log entries
        # written while it runs are still seen by the steps after it.
        _delete_sessions(user)
        _anonymise_admin_log(user)
        user.delete()
        # After the cascade, which waits for anyone still saving a submission,
        # so that their note is committed and seen here.
        _blank_orphaned_staff_notes()


def _lock_account(user_id):
    """Lock the rows other writers hold, then the account; return it or ``None``.

    Those writers hold one of these rows and then add a row that points at the
    account, which on MySQL needs a shared lock on the account row. So the
    account row comes last. No writer holds two of the other three rows at
    once, so the order among those does not matter today.
    """
    list(MatchResultState.objects.select_for_update().filter(user_id=user_id))
    list(JobSearchConversation.objects.select_for_update().filter(owner_id=user_id))
    list(UserPreference.objects.select_for_update().filter(user_id=user_id))
    return get_user_model().objects.select_for_update().filter(pk=user_id).first()


def _has_staff_links(user):
    """Whether any link that deleting ``user`` would set to NULL points at it.

    The links are read from the model, so a new one is covered.
    """
    return any(
        relation.related_model._base_manager.filter(
            **{relation.field.name: user.pk}
        ).exists()
        for relation in user._meta.get_fields(include_hidden=True)
        if relation.auto_created and getattr(relation, "on_delete", None) is SET_NULL
    )


def _anonymise_admin_log(user):
    """Replace the reader's name in admin-log entries about their rows.

    Only the six models whose ``str()`` prints a username or address are
    touched. Entries are found by row id, and by text for rows that staff
    deleted earlier. A row that still exists and is not the reader's keeps
    its entries, whatever their text says.
    """
    user_model = get_user_model()
    owned = {
        user_model: user_model.objects.filter(pk=user.pk),
        EmailAddress: EmailAddress.objects.filter(user_id=user.pk),
        SocialAccount: SocialAccount.objects.filter(user_id=user.pk),
        UserPreference: UserPreference.objects.filter(user_id=user.pk),
        Conversation: Conversation.objects.filter(user_id=user.pk),
        JobMatch: JobMatch.objects.filter(user_id=user.pk),
    }
    addresses = {user.email}
    addresses.update(owned[EmailAddress].values_list("email", flat=True))
    addresses.update(
        data.get("email")
        for data in owned[SocialAccount].values_list("extra_data", flat=True)
    )
    by_text = Q(object_repr=user.username) | Q(
        object_repr__endswith=f" for {user.username}"
    )
    for address in filter(None, addresses):
        by_text |= Q(object_repr__iexact=address)

    for model, rows in owned.items():
        entries = LogEntry.objects.filter(
            content_type=ContentType.objects.get_for_model(model)
        )
        entries.filter(
            object_id__in=[str(pk) for pk in rows.values_list("pk", flat=True)]
        ).update(object_repr=DELETED_ACCOUNT_LABEL)

        named = entries.filter(by_text)
        named_ids = named.values_list("object_id", flat=True)
        still_there = model._default_manager.filter(
            pk__in=[int(value) for value in named_ids if value and value.isdigit()]
        ).values_list("pk", flat=True)
        named.exclude(object_id__in=[str(pk) for pk in still_there]).update(
            object_repr=DELETED_ACCOUNT_LABEL
        )


def _blank_orphaned_staff_notes():
    """Blank staff note text about submissions that no longer exist.

    That covers the reader's, just deleted, and those that went earlier with
    their company. Nothing records whose a vanished submission was, so notes
    about other people's vanished submissions are blanked too.
    """
    for target_type, model in (
        ("company_request", CompanyRequest),
        ("company_correction", CompanyCorrection),
    ):
        notes = OperationalChangeAudit.objects.filter(
            target_type=target_type, action="note"
        )
        targets = set(notes.values_list("target_id", flat=True))
        still_there = {
            str(pk)
            for pk in model._base_manager.filter(
                pk__in=[int(value) for value in targets if value.isdigit()]
            ).values_list("pk", flat=True)
        }
        notes.filter(target_id__in=targets - still_there).update(
            old_value={"admin_note": ""}, new_value={"admin_note": ""}
        )


def _delete_sessions(user):
    """Delete the reader's sessions, after clearing every expired one.

    Session data is only signed, so an expired row still shows whose it was.
    """
    Session.objects.filter(expire_date__lt=timezone.now()).delete()
    # One decoder and plain tuples: this reads every live session on the site.
    decode = SessionStore().decode
    keys = [
        key
        for key, data in Session.objects.values_list(
            "session_key", "session_data"
        ).iterator()
        if decode(data).get(SESSION_KEY) == str(user.pk)
    ]
    Session.objects.filter(session_key__in=keys).delete()


__all__ = ["AccountDeletionRefused", "DELETED_ACCOUNT_LABEL", "delete_account"]
