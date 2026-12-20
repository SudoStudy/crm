"""Amy, the AI caller: a rep (or an API client) asks for a call from a lead or deal, the
voice-agent service places it and reports back here while it runs.

Start a call from a script:
	POST /api/method/crm.integrations.ai_calling.api.start_call
	{"doctype": "CRM Lead", "docname": "CRM-LEAD-2026-00001"}
"""

from datetime import datetime
from zoneinfo import ZoneInfo

import frappe
import phonenumbers
import requests
from frappe import _
from frappe.utils import add_to_date, cint, cstr, now_datetime, nowdate
from phonenumbers import timezone as phone_timezone
from urllib3.exceptions import NewConnectionError

from crm.integrations.twilio.twilio_handler import Twilio

SETTINGS = "CRM AI Calling Settings"
RECORD_TYPES = ("CRM Lead", "CRM Deal")
LIVE_STATUSES = ("Queued", "Ringing", "In Progress", "Wrapping Up")
FINAL_STATUSES = ("Completed", "No Answer", "Busy", "Failed", "Canceled")
# The service reports every change of a live call and caps calls at six minutes, so this much
# silence means it died or restarted.
LOST_AFTER_MINUTES = 20
REPORTED_FIELDS = ("status", "call_sid", "duration", "transcript", "summary", "call_log", "error")


@frappe.whitelist()
def is_enabled():
	return bool(cint(frappe.db.get_single_value(SETTINGS, "enabled")))


@frappe.whitelist()
def get_call_options(doctype: str, docname: str):
	"""What the "AI call" dialog needs: numbers Amy can dial, who to ask for, a running call."""
	doc = _get_record(doctype, docname)
	running = _live_call(doctype, docname)
	return {
		"school": _school(doc),
		"contact": _contact(doc),
		"numbers": _numbers(doc),
		"running": _public(running) if running else None,
	}


@frappe.whitelist(methods=["POST"])
def start_call(
	doctype: str,
	docname: str,
	number: str | None = None,
	contact: str | None = None,
	instructions: str | None = None,
):
	"""Have Amy call this lead or deal now. Returns the CRM AI Call to follow."""
	settings = frappe.get_cached_doc(SETTINGS)
	if not settings.enabled:
		frappe.throw(_("AI calling is turned off. Turn it on in Settings > Telephony."))
	doc = _get_record(doctype, docname)
	to = _choose_number(doc, number)

	# Hold the record so two clicks (or two reps) can't start two calls to the same school.
	try:
		frappe.db.get_value(doctype, docname, "name", for_update=True)
		running = _live_call_name(doctype, docname, for_update=True)
	except (frappe.QueryDeadlockError, frappe.QueryTimeoutError):
		frappe.throw(_("Another AI call is starting right now. Please try again."))
	if running:
		frappe.throw(_("Amy is already on a call with this school."))
	limit = cint(settings.daily_limit)
	if limit and frappe.db.count("CRM AI Call", {"creation": [">=", nowdate()]}) >= limit:
		frappe.throw(_("The team has used all {0} AI calls for today.").format(limit))

	call = frappe.get_doc(
		{
			"doctype": "CRM AI Call",
			"reference_doctype": doctype,
			"reference_docname": docname,
			"status": "Queued",
			"to": to,
			"contact": cstr(contact).strip()[:140],
			"instructions": cstr(instructions).strip()[:1000],
		}
	).insert(ignore_permissions=True)
	# The service can report back before this request ends, so the call must already be saved.
	frappe.db.commit()  # nosemgrep

	error = _request_call(settings, call, doc)
	if error:
		# The service may have dialled and then restarted: its updates would have left a call id.
		call = frappe.get_doc("CRM AI Call", call.name, for_update=True)
		_hang_up(call.call_sid)
		if call.status in LIVE_STATUSES:
			call.db_set({"status": "Failed", "error": error})
		frappe.db.commit()  # nosemgrep
		frappe.throw(error, title=_("Amy could not call"))
	return _public(call)


@frappe.whitelist(methods=["POST"])
def end_call(name: str):
	call = _get_call(name, "write")
	if call.status not in LIVE_STATUSES:
		return _public(call)
	response = _try_service("POST", f"/calls/{call.name}/end")
	if response is not None and response.status_code == 404:
		_finish_lost_call(call.name)
		call.reload()
	elif response is None or not response.ok:
		frappe.throw(_("Could not reach the calling service. The call may still be running."))
	return _public(call)


@frappe.whitelist()
def get_call(name: str):
	return _public(_get_call(name, "read"))


@frappe.whitelist()
def get_my_live_call():
	"""The user's running call, so the live panel survives a page reload."""
	name = frappe.db.get_value("CRM AI Call", _live_filters(owner=frappe.session.user), "name")
	return _public(frappe.get_doc("CRM AI Call", name)) if name else None


@frappe.whitelist(methods=["POST"])
def test_connection():
	frappe.only_for(["System Manager", "Sales Manager"])
	response = _try_service("GET", "/health")
	if response is None or not response.ok:
		frappe.throw(_("Could not reach the calling service at this address."))
	if "active" not in response.json():
		frappe.throw(_("The service is running, but the secret doesn't match."))
	return True


@frappe.whitelist(methods=["POST"])
def update_call(name: str, **kwargs):
	"""Progress and results from the voice-agent service, which signs in with an API key."""
	# Not frappe.only_for: Frappe 15 skips that check during tests.
	if "System Manager" not in frappe.get_roles():
		raise frappe.PermissionError(_("Only the calling service can update AI calls"))
	call = frappe.get_doc("CRM AI Call", name, for_update=True)
	values = {key: kwargs[key] for key in REPORTED_FIELDS if kwargs.get(key) is not None}
	status = values.get("status")
	if status and status not in LIVE_STATUSES + FINAL_STATUSES:
		frappe.throw(_("Unknown call status"))
	# A late progress report must not reopen a finished call.
	if call.status in FINAL_STATUSES and status not in FINAL_STATUSES:
		return
	if values.get("call_log") and not frappe.db.exists("CRM Call Log", values["call_log"]):
		values.pop("call_log")
	if status == "In Progress" and not call.answered_at:
		values["answered_at"] = now_datetime()
	if values:
		call.db_set(values)
	_publish(call)


def expire_lost_calls():
	"""Hourly: close calls the service stopped reporting on, so the record can be called again."""
	lost = frappe.get_all(
		"CRM AI Call",
		filters={
			"status": ["in", LIVE_STATUSES],
			"modified": ["<", add_to_date(None, minutes=-LOST_AFTER_MINUTES)],
		},
		pluck="name",
	)
	for name in lost:
		_finish_lost_call(name)


def _finish_lost_call(name):
	call = frappe.get_doc("CRM AI Call", name, for_update=True)
	if call.status in FINAL_STATUSES:
		return
	_hang_up(call.call_sid)
	call.db_set(
		{
			"status": "Failed",
			"error": _("Lost contact with the calling service. Check Twilio before calling again."),
		}
	)
	_publish(call)


def _hang_up(call_sid):
	"""The service is gone, but Twilio may still be holding the school's line open."""
	if not call_sid:
		return
	try:
		twilio = Twilio.connect()
		if twilio:
			twilio.twilio_client.calls(call_sid).update(status="completed")
	except Exception:
		# Twilio refuses this for a call that has already ended, which is the usual case.
		frappe.logger().info(f"AI call {call_sid} was not ended in Twilio", exc_info=True)


def _get_record(doctype, docname):
	if doctype not in RECORD_TYPES:
		frappe.throw(_("AI calls can only be made from a lead or a deal."))
	doc = frappe.get_doc(doctype, docname)
	doc.check_permission("write")
	return doc


def _get_call(name, ptype):
	call = frappe.get_doc("CRM AI Call", name)
	frappe.has_permission(call.reference_doctype, ptype, doc=call.reference_docname, throw=True)
	return call


def _live_filters(**filters):
	return {
		"status": ["in", LIVE_STATUSES],
		"modified": [">=", add_to_date(None, minutes=-LOST_AFTER_MINUTES)],
		**filters,
	}


def _live_call(doctype, docname):
	name = _live_call_name(doctype, docname)
	return frappe.get_doc("CRM AI Call", name) if name else None


def _live_call_name(doctype, docname, for_update=False):
	# A plain read would miss a call another request committed while we waited for the lock.
	return frappe.db.get_value(
		"CRM AI Call",
		_live_filters(reference_doctype=doctype, reference_docname=docname),
		"name",
		for_update=for_update,
	)


def _school(doc):
	return doc.get("organization") or doc.get("lead_name") or doc.name


def _contact(doc):
	names = [doc.get("first_name"), doc.get("last_name")]
	person = " ".join(name.strip() for name in names if name).strip()
	# Leads imported without a person carry the school's name in the name fields.
	return "" if person.lower() == cstr(doc.get("organization")).strip().lower() else person


def _numbers(doc):
	numbers, seen = [], set()
	for fieldname, label in (("mobile_no", _("Mobile")), ("phone", _("Phone"))):
		raw = cstr(doc.get(fieldname)).strip()
		if not raw:
			continue
		try:
			# No default country: guessing one would dial a stranger.
			parsed = phonenumbers.parse(raw, None)
			valid = phonenumbers.is_valid_number(parsed)
		except phonenumbers.NumberParseException:
			parsed, valid = None, False
		number = phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.E164) if valid else raw
		if number in seen:
			continue
		seen.add(number)
		numbers.append(
			{
				"label": label,
				"number": number,
				"valid": valid,
				"display": phonenumbers.format_number(parsed, phonenumbers.PhoneNumberFormat.INTERNATIONAL)
				if valid
				else raw,
				"local_time": _local_time(parsed) if valid else None,
			}
		)
	return numbers


def _local_time(parsed):
	"""The time where the number is; None when its zones disagree (e.g. some mobiles)."""
	times = set()
	for zone in phone_timezone.time_zones_for_number(parsed):
		try:
			times.add(datetime.now(ZoneInfo(zone)).strftime("%a %H:%M"))
		except Exception:
			return None
	return times.pop() if len(times) == 1 else None


def _choose_number(doc, number):
	numbers = _numbers(doc)
	if not numbers:
		frappe.throw(_("Add a phone number to this record first."))
	if number:
		digits = "".join(ch for ch in number if ch.isdigit())
		numbers = [n for n in numbers if "".join(ch for ch in n["number"] if ch.isdigit()) == digits]
		if not numbers:
			frappe.throw(_("Amy can only call a number saved on this record."))
	valid = next((n for n in numbers if n["valid"]), None)
	if not valid:
		frappe.throw(_("{0} needs its country code, for example +44.").format(numbers[0]["number"]))
	return valid["number"]


def _service(method, path, payload=None):
	settings = frappe.get_cached_doc(SETTINGS)
	secret = settings.get_password("service_secret", raise_exception=False)
	if not settings.service_url or not secret:
		frappe.throw(_("Add the calling service address and secret in Settings > Telephony."))
	return requests.request(
		method,
		settings.service_url + path,
		json=payload,
		headers={"Authorization": f"Bearer {secret}"},
		timeout=15,
		allow_redirects=False,
	)


def _try_service(method, path):
	try:
		return _service(method, path)
	except requests.RequestException:
		frappe.log_error(title="AI calling service request failed")
		return None


def _never_sent(error):
	"""Whether the request failed before it reached the service."""
	reason = getattr(error.args[0], "reason", None) if error.args else None
	return isinstance(error, requests.ConnectTimeout) or isinstance(reason, NewConnectionError)


def _request_call(settings, call, doc):
	"""Hand the call to the service. Returns an error message if the call was not placed.

	When the answer is lost, the school may already be ringing. The call then stays live, so
	nobody dials a second time; the service's updates (or expiry) settle it.
	"""
	payload = {
		"name": call.name,
		"to": call.to,
		"doctype": call.reference_doctype,
		"docname": call.reference_docname,
		"school": _school(doc),
		"contact": call.contact,
		"instructions": call.instructions,
		"owner": frappe.session.user,
		"timezone": frappe.utils.get_system_timezone(),
	}
	try:
		response = _service("POST", "/calls", payload)
	except requests.RequestException as error:
		frappe.log_error(title="AI calling service request failed")
		if _never_sent(error):
			return _("Could not reach the calling service, so no call was made.")
		response = None
	if response is not None and response.ok:
		return None
	refusal = _refusal(response)
	if refusal:
		return refusal
	known = _try_service("GET", f"/calls/{call.name}")
	if known is not None and known.status_code == 404:
		return _("The calling service lost this call. Check Twilio before trying again.")
	return None


def _refusal(response):
	"""The service's own reason for saying no; a proxy's error page is not one."""
	if response is None:
		return None
	try:
		reason = response.json().get("error")
	except (ValueError, AttributeError):
		reason = None
	if reason:
		return cstr(reason)
	return _("The calling service refused the call.") if 400 <= response.status_code < 500 else None


def _public(call):
	return {
		"name": call.name,
		"doctype": call.reference_doctype,
		"docname": call.reference_docname,
		"school": frappe.db.get_value(call.reference_doctype, call.reference_docname, "organization")
		or call.reference_docname,
		"status": call.status,
		"live": call.status in LIVE_STATUSES,
		"to": call.to,
		"contact": call.contact,
		"answered_at": call.answered_at,
		# Elapsed on the server: browsers are in other time zones.
		"elapsed": (now_datetime() - frappe.utils.get_datetime(call.answered_at)).total_seconds()
		if call.answered_at
		else 0,
		"duration": call.duration,
		"transcript": call.transcript or "",
		"summary": call.summary,
		"call_log": call.call_log,
		"error": call.error,
	}


def _publish(call):
	frappe.publish_realtime("crm_ai_call", _public(call), user=call.owner, after_commit=True)
