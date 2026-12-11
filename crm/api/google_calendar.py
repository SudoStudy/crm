"""Lead and deal follow-ups in the owner's Google Calendar.

A follow-up is ``next_action_date`` plus, when ``next_step`` names one, a calling
window in Pakistan time (e.g. "Call Mr Smith 9am-5pm UK (2-10 PM PKT)"). Each open
record with a follow-up gets one private Frappe Event for its owner, and Frappe's
Google Calendar integration pushes that Event to the owner's primary Google
Calendar. Syncing runs in background jobs so a Google error never blocks a save.
"""

import re
from datetime import date, datetime, time, timedelta
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

import frappe
import requests
from frappe import _
from frappe.utils import escape_html, get_system_timezone, get_url, getdate

PKT = ZoneInfo("Asia/Karachi")
SCOPES = "https://www.googleapis.com/auth/calendar"
AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
CALLBACK_METHOD = "crm.api.google_calendar.callback"
STATE_PREFIX = "crm_google_calendar_state:"
CLOSED_STATUS_TYPES = ("Won", "Lost")

RECORDS = {
	"CRM Lead": {"owner": "lead_owner", "status_doctype": "CRM Lead Status", "route": "leads"},
	"CRM Deal": {"owner": "deal_owner", "status_doctype": "CRM Deal Status", "route": "deals"},
}
WATCHED_FIELDS = ("next_action_date", "next_step", "status", "organization", "lead_name")

# "2-5 PM PKT", "8:30-9:30 PM PKT", "11 PM-12 AM PKT", "17:00-18:30 PKT", "2pm to 5pm PKT"
WINDOW_RE = re.compile(
	r"(?P<start>\d{1,2}(?::\d{2})?)\s*(?P<start_meridiem>[ap]\.?\s?m\.?)?"
	r"\s*(?:-|–|—|to)\s*"
	r"(?P<end>\d{1,2}(?::\d{2})?)\s*(?P<end_meridiem>[ap]\.?\s?m\.?)?"
	r"\s*\(?\s*PKT\b",
	re.IGNORECASE,
)
# A single suggested time: "~12:37 AM PKT", "(20:00 PKT)". Bare "at 15:47 PKT" is not
# used: call-log notes record when the last call happened, not when to call next.
SINGLE_TIME_RE = re.compile(
	r"(?:~|\()\s*(?P<at>\d{1,2}(?::\d{2})?)\s*(?P<meridiem>[ap]\.?\s?m\.?)?\s*PKT\b",
	re.IGNORECASE,
)
SINGLE_TIME_MINUTES = 30


# --- Calling window -------------------------------------------------------------


def _clock(value: str) -> tuple[int, int]:
	hour, _sep, minute = value.partition(":")
	return int(hour), int(minute or 0)


def _to_24h(hour: int, meridiem: str | None) -> int:
	if not meridiem:
		return hour
	pm = meridiem.lower().startswith("p")
	return (hour % 12) + (12 if pm else 0)


def parse_pkt_window(text: str | None) -> tuple[time, time, bool] | None:
	"""Return (start, end, ends_next_day) for the first "<from>-<to> PKT" range in ``text``,
	or a short slot at a single "~<time> PKT" / "(<time> PKT)"."""
	match = WINDOW_RE.search(text or "")
	if not match:
		return _parse_single_time(text)
	(start_hour, start_minute), (end_hour, end_minute) = _clock(match["start"]), _clock(match["end"])
	end_meridiem, start_meridiem = match["end_meridiem"], match["start_meridiem"]
	if max(start_hour, end_hour) > 24 or max(start_minute, end_minute) > 59:
		return None
	if (start_meridiem or end_meridiem) and max(start_hour, end_hour) > 12:
		return None

	end = _to_24h(end_hour, end_meridiem)
	start = _to_24h(start_hour, start_meridiem or end_meridiem)
	# "11-1 PM" means 11 AM to 1 PM: a shared meridiem can't make the start later than the end.
	if not start_meridiem and end_meridiem and (start, start_minute) > (end, end_minute):
		start -= 12
	start, end = start % 24, end % 24
	ends_next_day = (end, end_minute) <= (start, start_minute)
	return time(start, start_minute), time(end, end_minute), ends_next_day


def _parse_single_time(text: str | None) -> tuple[time, time, bool] | None:
	match = SINGLE_TIME_RE.search(text or "")
	if not match:
		return None
	hour, minute = _clock(match["at"])
	if minute > 59 or hour > (12 if match["meridiem"] else 23):
		return None
	start = datetime.combine(date.min, time(_to_24h(hour, match["meridiem"]) % 24, minute))
	end = start + timedelta(minutes=SINGLE_TIME_MINUTES)
	return start.time(), end.time(), end.date() > start.date()


def event_times(follow_up: date, next_step: str | None) -> dict:
	"""Event start/end in the site's timezone (naive, as Frappe stores them)."""
	window = parse_pkt_window(next_step)
	if not window:
		start = datetime.combine(follow_up, time())
		return {"all_day": 1, "starts_on": start, "ends_on": start + timedelta(days=1)}

	start_time, end_time, ends_next_day = window
	site = ZoneInfo(get_system_timezone())
	start = datetime.combine(follow_up, start_time, PKT)
	end = datetime.combine(follow_up + timedelta(days=ends_next_day), end_time, PKT)
	return {
		"all_day": 0,
		"starts_on": start.astimezone(site).replace(tzinfo=None),
		"ends_on": end.astimezone(site).replace(tzinfo=None),
	}


def today_in_pakistan() -> date:
	return datetime.now(PKT).date()


# --- Sync -----------------------------------------------------------------------


def connected_calendar(user: str | None) -> str | None:
	"""The user's enabled, authorised Google Calendar (name), if any."""
	if not user:
		return None
	return frappe.db.get_value(
		"Google Calendar",
		{"user": user, "enable": 1, "push_to_google_calendar": 1, "refresh_token": ("is", "set")},
		"name",
	)


def _is_closed(doctype: str, status: str | None) -> bool:
	if not status:
		return False
	status_type = frappe.db.get_value(RECORDS[doctype]["status_doctype"], status, "type")
	return status_type in CLOSED_STATUS_TYPES


def site_url() -> str:
	"""The address people use for the CRM (sales.sudostudy.com), not the site's Frappe Cloud
	host_name that get_url() returns. Taken from the current request when there is one."""
	request = getattr(frappe.local, "request", None)
	host = request.host if request else None
	if not host:
		return get_url()
	proto = request.headers.get("X-Forwarded-Proto") or request.scheme
	return f"{proto.split(',')[0].strip()}://{host.split(',')[0].strip()}"


def _description(doctype: str, record, base_url: str | None = None) -> str:
	link = f"{base_url or get_url()}/crm/{RECORDS[doctype]['route']}/{record.name}"
	step = escape_html(record.get("next_step") or "")
	return (
		f"<p>{step}</p><p><a href='{link}'>{link}</a></p>" if step else f"<p><a href='{link}'>{link}</a></p>"
	)


def _remove_events(events: list[str]):
	for event in events:
		frappe.delete_doc("Event", event, ignore_permissions=True, force=True)


def sync_record(doctype: str, name: str, base_url: str | None = None):
	"""Create, move or remove the follow-up Event of one lead or deal."""
	config = RECORDS[doctype]
	events = frappe.get_all(
		"Event", filters={"reference_doctype": doctype, "reference_docname": name}, pluck="name"
	)
	# next_action_date / next_step are site custom fields on some doctypes.
	meta = frappe.get_meta(doctype)
	fields = ["name", config["owner"], "status", "next_action_date", "next_step", "organization", "lead_name"]
	record = frappe.db.get_value(
		doctype, name, [f for f in fields if f == "name" or meta.has_field(f)], as_dict=True
	)
	owner = record.get(config["owner"]) if record else None
	calendar = connected_calendar(owner)

	if not record or not record.get("next_action_date") or not calendar or _is_closed(doctype, record.status):
		_remove_events(events)
		return

	# One event per record; if the owner changed, recreate it in the new owner's calendar.
	event = None
	for existing in events:
		if event is None and frappe.db.get_value("Event", existing, "google_calendar") == calendar:
			event = frappe.get_doc("Event", existing)
		else:
			_remove_events([existing])

	values = {
		"subject": _("Call {0}").format(record.get("organization") or record.get("lead_name") or name),
		"description": _description(doctype, record, base_url),
		"event_category": "Call",
		"event_type": "Private",
		"status": "Open",
		"send_reminder": 0,
		"sync_with_google_calendar": 1,
		"google_calendar": calendar,
		"reference_doctype": doctype,
		"reference_docname": name,
		**event_times(getdate(record.next_action_date), record.get("next_step")),
	}

	if event:
		changed = any(event.get(field) != value for field, value in values.items())
		if changed:
			event.update(values)
			event.save(ignore_permissions=True)
		return

	event = frappe.get_doc({"doctype": "Event", **values})
	event.owner = owner
	event.insert(ignore_permissions=True)


def sync_record_job(doctype: str, name: str, base_url: str | None = None):
	try:
		sync_record(doctype, name, base_url)
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	except Exception:
		frappe.db.rollback()
		frappe.log_error(title=f"Google Calendar follow-up sync failed for {doctype} {name}")


def _enqueue(doctype: str, name: str):
	frappe.enqueue(
		sync_record_job,
		queue="short",
		doctype=doctype,
		name=name,
		base_url=site_url(),
		job_id=f"crm-google-calendar::{doctype}::{name}",
		deduplicate=True,
		enqueue_after_commit=True,
	)


def on_record_update(doc, method=None):
	"""doc_events hook for CRM Lead / CRM Deal."""
	owner_field = RECORDS[doc.doctype]["owner"]
	before = doc.get_doc_before_save()
	owners = {doc.get(owner_field), before.get(owner_field) if before else None}
	if not any(connected_calendar(owner) for owner in owners):
		return
	if before and not any(doc.get(f) != before.get(f) for f in (*WATCHED_FIELDS, owner_field)):
		return
	_enqueue(doc.doctype, doc.name)


def on_record_trash(doc, method=None):
	events = frappe.get_all(
		"Event", filters={"reference_doctype": doc.doctype, "reference_docname": doc.name}, pluck="name"
	)
	_remove_events(events)


def backfill_user(user: str, base_url: str | None = None):
	"""Push every open follow-up from today onwards owned by ``user``."""
	for doctype, config in RECORDS.items():
		if not frappe.get_meta(doctype).has_field("next_action_date"):
			continue
		names = frappe.get_all(
			doctype,
			filters={config["owner"]: user, "next_action_date": (">=", today_in_pakistan())},
			pluck="name",
		)
		for name in names:
			sync_record_job(doctype, name, base_url)


# --- Connecting a calendar ------------------------------------------------------


def _google_settings():
	settings = frappe.get_cached_doc("Google Settings")
	if not settings.enable or not settings.client_id:
		frappe.throw(_("Google Calendar is not set up for this CRM yet."))
	return settings


def _redirect_uri() -> str:
	return f"{site_url()}/api/method/{CALLBACK_METHOD}"


def _ensure_calendar(user: str) -> str:
	name = frappe.db.get_value("Google Calendar", {"user": user}, "name")
	if name:
		return name
	calendar = frappe.get_doc(
		{
			"doctype": "Google Calendar",
			"enable": 1,
			"user": user,
			"calendar_name": f"SudoStudy CRM ({user})",
			# Events go to the user's main calendar so their usual reminders apply.
			"google_calendar_id": "primary",
			"pull_from_google_calendar": 0,
			"push_to_google_calendar": 1,
		}
	)
	calendar.owner = user
	calendar.insert(ignore_permissions=True)
	return calendar.name


@frappe.whitelist()
def get_status() -> dict:
	settings = frappe.get_cached_doc("Google Settings")
	return {
		"available": bool(settings.enable and settings.client_id),
		"connected": bool(connected_calendar(frappe.session.user)),
	}


@frappe.whitelist()
def get_authorization_url() -> str:
	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Log in to connect Google Calendar."), frappe.PermissionError)
	settings = _google_settings()
	calendar = _ensure_calendar(user)
	state = frappe.generate_hash(length=32)
	frappe.cache.set_value(STATE_PREFIX + state, {"user": user, "calendar": calendar}, expires_in_sec=900)
	params = {
		"client_id": settings.client_id,
		"redirect_uri": _redirect_uri(),
		"response_type": "code",
		"access_type": "offline",
		"prompt": "consent",
		"include_granted_scopes": "true",
		"scope": SCOPES,
		"state": state,
		"login_hint": user,
	}
	return f"{AUTHORIZE_URL}?{urlencode(params)}"


def _redirect(result: str):
	frappe.local.response["type"] = "redirect"
	frappe.local.response["location"] = f"/crm?google_calendar={result}"


@frappe.whitelist(methods=["GET"])
def callback(code: str | None = None, state: str | None = None, error: str | None = None):
	"""Google redirects here after the user allows access."""
	pending = frappe.cache.get_value(STATE_PREFIX + state) if state else None
	if state:
		frappe.cache.delete_value(STATE_PREFIX + state)
	if error or not code or not pending or pending["user"] != frappe.session.user:
		return _redirect("failed")

	settings = _google_settings()
	try:
		response = requests.post(
			TOKEN_URL,
			data={
				"code": code,
				"client_id": settings.client_id,
				"client_secret": settings.get_password(fieldname="client_secret", raise_exception=False),
				"redirect_uri": _redirect_uri(),
				"grant_type": "authorization_code",
			},
			timeout=30,
		).json()
	except (requests.RequestException, ValueError):
		frappe.log_error(title="Google Calendar connect failed")
		return _redirect("failed")

	refresh_token = response.get("refresh_token")
	if not refresh_token:
		frappe.log_error(title="Google Calendar connect failed", message=str(response.get("error")))
		return _redirect("failed")

	calendar = frappe.get_doc("Google Calendar", pending["calendar"])
	calendar.update({"enable": 1, "push_to_google_calendar": 1, "pull_from_google_calendar": 0})
	calendar.refresh_token = refresh_token
	calendar.save(ignore_permissions=True)
	# GET requests are rolled back unless asked to commit.
	frappe.local.flags.commit = True
	frappe.enqueue(
		backfill_user,
		queue="long",
		user=pending["user"],
		base_url=site_url(),
		job_id=f"crm-google-calendar-backfill::{pending['user']}",
		deduplicate=True,
		enqueue_after_commit=True,
	)
	return _redirect("connected")
