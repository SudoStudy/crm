import json

import frappe
from frappe import _
from twilio.twiml.voice_response import VoiceResponse
from werkzeug.wrappers import Response

from crm.integrations.api import get_contact_by_phone_number

from .twilio_handler import (
	IncomingCall,
	Twilio,
	TwilioCallDetails,
	caller_record_owner,
	caller_region,
	get_the_call_attenders,
	get_twilio_number_owners,
)


def validate_twilio_request(args, require_application_sid: bool = False):
	twilio = Twilio.connect()
	if not twilio:
		frappe.throw(_("Twilio configuration is missing"), frappe.PermissionError)

	account_sid = frappe.utils.cstr(args.get("AccountSid"))
	if not account_sid or account_sid != frappe.utils.cstr(twilio.account_sid):
		frappe.throw(_("Invalid Twilio account"), frappe.PermissionError)

	if require_application_sid:
		application_sid = frappe.utils.cstr(args.get("ApplicationSid"))
		if not application_sid or application_sid != frappe.utils.cstr(twilio.application_sid):
			frappe.throw(_("Invalid Twilio application"), frappe.PermissionError)

	return twilio


@frappe.whitelist()
def is_enabled():
	return frappe.db.get_single_value("CRM Twilio Settings", "enabled")


@frappe.whitelist()
def generate_access_token():
	"""Returns access token that is required to authenticate Twilio Client SDK."""
	twilio = Twilio.connect()
	if not twilio:
		return {}

	from_number = frappe.db.get_value("CRM Telephony Agent", frappe.session.user, "twilio_number")
	if not from_number:
		return {
			"ok": False,
			"error": "caller_phone_identity_missing",
			"detail": "Phone number is not mapped to the caller",
		}

	token = twilio.generate_voice_access_token(identity=frappe.session.user)
	return {"token": frappe.safe_decode(token)}


# webhook authenticity is enforced by validate_twilio_request(); guest access itself is unchanged
@frappe.whitelist(allow_guest=True)  # nosemgrep: guest-whitelisted-method
def voice(**kwargs):
	"""This is a webhook called by twilio to get instructions when the voice call request comes to twilio server."""

	def _get_caller(caller):
		identity = (caller or "").replace("client:", "").strip()
		return Twilio.emailid_from_identity(identity)

	args = frappe._dict(kwargs)
	twilio = validate_twilio_request(args, require_application_sid=True)

	# Generate TwiML instructions to make a call
	agent = _get_caller(args.Caller)
	from_number = frappe.db.get_value("CRM Telephony Agent", agent, "twilio_number")
	if not from_number:
		resp = VoiceResponse()
		resp.say(_("Your account is not configured with a phone number. Please contact your administrator."))
		return Response(resp.to_xml(), mimetype="text/xml")

	call_details = TwilioCallDetails(args, call_from=from_number)
	try:
		create_call_log(call_details, reference=requested_reference(args, agent))
	except Exception:
		frappe.db.rollback()
		frappe.log_error(title="Error while creating Twilio call log")
		frappe.db.commit()
		return Response(_call_failed_response().to_xml(), mimetype="text/xml")

	resp = twilio.generate_twilio_dial_response(from_number, args.To)
	return Response(resp.to_xml(), mimetype="text/xml")


# webhook authenticity is enforced by validate_twilio_request(); guest access itself is unchanged
@frappe.whitelist(allow_guest=True)  # nosemgrep: guest-whitelisted-method
def twilio_incoming_call_handler(**kwargs):
	args = frappe._dict(kwargs)
	validate_twilio_request(args)

	call_details = TwilioCallDetails(args)
	try:
		create_call_log(call_details)
	except Exception:
		frappe.db.rollback()
		frappe.log_error(title="Error while creating Twilio call log")
		frappe.db.commit()
		return Response(_call_failed_response().to_xml(), mimetype="text/xml")

	incoming = IncomingCall(args.From, args.To)
	resp = incoming.process()
	if incoming.goes_to_voicemail:
		record_missed_call(args.CallSid)
	return Response(resp.to_xml(), mimetype="text/xml")


# Twilio posts the <Dial> result here (guest access, checked by AccountSid like the other webhooks).
# Guest access reviewed: Twilio webhook, authenticated by validate_twilio_request().
@frappe.whitelist(allow_guest=True, methods=["POST"])  # nosemgrep
def handle_missed_call(**kwargs):
	"""After ringing the agents: hang up if someone answered, otherwise take a voicemail."""
	args = frappe._dict(kwargs)
	twilio = validate_twilio_request(args)

	resp = VoiceResponse()
	if args.DialCallStatus == "completed":
		resp.hangup()
		return Response(resp.to_xml(), mimetype="text/xml")

	# The lead owner or the caller's region rang first and nobody answered: ring every
	# agent, unless the caller has already hung up.
	if args.ring_everyone and args.CallStatus not in ENDED_PARENT_STATUSES:
		everyone = everyone_to_ring(args.To, args.From)
		if everyone:
			return Response(twilio.generate_twilio_client_response(everyone).to_xml(), mimetype="text/xml")

	record_missed_call(args.CallSid)
	return Response(twilio.generate_voicemail_response().to_xml(), mimetype="text/xml")


ENDED_PARENT_STATUSES = ("completed", "canceled", "busy", "failed", "no-answer")


def everyone_to_ring(twilio_number, caller):
	attenders = get_the_call_attenders(get_twilio_number_owners(twilio_number or ""), caller)
	return [Twilio.safe_identity(a["name"]) for a in attenders if a["call_receiving_device"] == "Computer"]


# Twilio posts the voicemail recording here once it is ready.
# Guest access reviewed: Twilio webhook, authenticated by validate_twilio_request().
@frappe.whitelist(allow_guest=True, methods=["POST"])  # nosemgrep
def update_voicemail_info(**kwargs):
	args = frappe._dict(kwargs)
	validate_twilio_request(args)

	call_sid = args.CallSid
	if not (call_sid and frappe.db.exists("CRM Call Log", call_sid)):
		frappe.throw(_("Call log not found"), frappe.DoesNotExistError)

	call_log = frappe.get_doc("CRM Call Log", call_sid, for_update=True)
	call_log.recording_url = args.RecordingUrl
	call_log.status = "No Answer"
	call_log.save(ignore_permissions=True)

	task = get_missed_call_task(call_log)
	if task:
		seconds = frappe.utils.cint(args.RecordingDuration)
		task = frappe.get_doc("CRM Task", task, for_update=True)
		task.db_set(
			{
				"title": task.title.replace("Missed call", "Voicemail", 1),
				"description": (task.description or "")
				+ _(
					"<p>They left a {0} second voicemail: play it from the call log on this record.</p>"
				).format(seconds),
			}
		)
	# Commit on purpose: Twilio webhook; the voicemail must be saved before we answer
	frappe.db.commit()  # nosemgrep


def record_missed_call(call_sid):
	"""Mark the call as missed and give someone a task to call back (once per call)."""
	if not (call_sid and frappe.db.exists("CRM Call Log", call_sid)):
		return
	try:
		call_log = frappe.get_doc("CRM Call Log", call_sid, for_update=True)
		call_log.status = "No Answer"
		if not get_missed_call_task(call_log):
			reference = get_call_reference(call_log)
			assignee = get_missed_call_assignee(call_log, reference)
			who = frappe.db.get_value(*reference, "organization") if reference else None
			caller = call_log.get("from")
			task = create_task_as_system(
				{
					"doctype": "CRM Task",
					"title": _("Missed call from {0}: call back").format(who or caller),
					"description": _("<p>{0} called {1} at {2} and nobody answered.</p>").format(
						caller, call_log.get("to"), frappe.utils.now_datetime().strftime("%Y-%m-%d %H:%M")
					),
					"assigned_to": assignee,
					"due_date": frappe.utils.now_datetime(),
					"priority": "High",
					"status": "Todo",
					"reference_doctype": reference[0] if reference else None,
					"reference_docname": reference[1] if reference else None,
				}
			)
			call_log.link_with_reference_doc("CRM Task", task.name)
		call_log.save(ignore_permissions=True)
		# Commit on purpose: missed-call task must exist before the caller is sent to voicemail
		frappe.db.commit()  # nosemgrep
	except Exception:
		frappe.db.rollback()
		frappe.log_error(title="Error while recording missed Twilio call")


def create_task_as_system(values):
	"""Create the call-back task and assign it.

	Twilio webhooks run as Guest, and CRM Task's own assignment (after_insert ->
	frappe.desk.form.assign_to.add) checks the session user's permissions. So insert the task
	unassigned and add the assignment ToDo directly; the ToDo notifies the assignee as usual.
	"""
	values = dict(values)
	assignee = values.pop("assigned_to", None)
	task = frappe.get_doc(values).insert(ignore_permissions=True)
	if assignee:
		frappe.get_doc(
			{
				"doctype": "ToDo",
				"allocated_to": assignee,
				"reference_type": task.doctype,
				"reference_name": task.name,
				"description": task.title,
				"priority": task.priority,
				"date": frappe.utils.getdate(task.due_date),
				"assigned_by": "Administrator",
			}
		).insert(ignore_permissions=True)
		task.db_set("assigned_to", assignee, update_modified=False)
	return task


def get_missed_call_task(call_log):
	for row in call_log.links or []:
		if row.link_doctype == "CRM Task":
			return row.link_name


def get_call_reference(call_log):
	"""(doctype, name) of the deal or lead the caller belongs to, if any."""
	for doctype in ("CRM Deal", "CRM Lead"):
		if call_log.get("reference_doctype") == doctype and call_log.get("reference_docname"):
			return doctype, call_log.reference_docname
		for row in call_log.links or []:
			if row.link_doctype == doctype:
				return doctype, row.link_name
	return None


def get_missed_call_assignee(call_log, reference):
	"""Record owner, else the agent covering the caller's region, else a sales manager on the
	number, else the first agent on it.

	Not `call_log.receiver`: every browser rings, so that is just whichever agent was listed first."""
	if reference:
		owner_field = "deal_owner" if reference[0] == "CRM Deal" else "lead_owner"
		owner = frappe.db.get_value(*reference, owner_field)
		if owner:
			return owner
	# The log only links primary numbers; the owner who rang first may come from a lead's
	# secondary number.
	owner = caller_record_owner(call_log.get("from"))
	if owner:
		return owner
	# An unknown caller from a covered region goes to that region's agent.
	region = caller_region(call_log.get("from"))
	regional = region and frappe.get_all(
		"CRM Telephony Agent",
		filters={"twilio_number": call_log.get("to"), "incoming_region": region},
		pluck="user",
		order_by="creation asc",
	)
	if regional:
		return regional[0]
	agents = frappe.get_all(
		"CRM Telephony Agent",
		filters={"twilio_number": call_log.get("to")},
		pluck="user",
		order_by="creation asc",
	)
	managers = set(
		frappe.get_all(
			"Has Role", filters={"role": "Sales Manager", "parent": ["in", agents or [""]]}, pluck="parent"
		)
	)
	for agent in agents:
		if agent in managers:
			return agent
	return agents[0] if agents else None


def _call_failed_response():
	resp = VoiceResponse()
	resp.say(_("We're unable to connect your call right now. Please try again later."))
	return resp


CALL_REFERENCE_DOCTYPES = ("CRM Lead", "CRM Deal")


def requested_reference(args, agent):
	"""The lead/deal the agent dialled from (sent with the call as ReferenceDoctype/Docname).

	Lets a call to a number that isn't saved on the record (e.g. a school's other line)
	still land on that record. Ignored unless the agent can read the record."""
	doctype, docname = args.get("ReferenceDoctype"), args.get("ReferenceDocname")
	if doctype not in CALL_REFERENCE_DOCTYPES or not docname or not agent:
		return None
	if not frappe.db.exists(doctype, docname):
		return None
	if not frappe.has_permission(doctype, "read", docname, user=agent):
		return None
	return doctype, docname


def create_call_log(call_details: TwilioCallDetails, reference=None):
	details = call_details.to_dict()

	call_log = frappe.get_doc({**details, "doctype": "CRM Call Log", "telephony_medium": "Twilio"})

	# link call log with lead/deal
	if reference:
		call_log.link_with_reference_doc(*reference)
	else:
		contact_number = details.get("from") if details.get("type") == "Incoming" else details.get("to")
		link(contact_number, call_log)

	call_log.save(ignore_permissions=True)
	# Commit on purpose: webhook must persist the log before Twilio's next callback arrives
	frappe.db.commit()  # nosemgrep
	return call_log


def link(contact_number, call_log):
	contact = get_contact_by_phone_number(contact_number)
	if contact.get("name"):
		doctype = "Contact"
		docname = contact.get("name")
		if contact.get("lead"):
			doctype = "CRM Lead"
			docname = contact.get("lead")
		elif contact.get("deal"):
			doctype = "CRM Deal"
			docname = contact.get("deal")
		call_log.link_with_reference_doc(doctype, docname)


def update_call_log(call_sid, status=None):
	"""Update call log status."""
	twilio = Twilio.connect()
	if not (twilio and frappe.db.exists("CRM Call Log", call_sid)):
		return

	try:
		call_details = twilio.get_call_info(call_sid)
		# Twilio sends ringing/answered callbacks within milliseconds of each other.
		# Lock the row so concurrent callbacks save one after another instead of
		# failing with TimestampMismatchError.
		call_log = frappe.get_doc("CRM Call Log", call_sid, for_update=True)
		# Decide on the locked row: a check before the lock could read a status that a
		# concurrent callback is about to replace, and then undo it.
		if status and is_stale_status(call_log.status, status):
			frappe.db.commit()  # release the row lock
			return call_log
		call_log.status = TwilioCallDetails.get_call_status(status or call_details.status)
		call_log.duration = call_details.duration
		call_log.start_time = get_datetime_from_timestamp(call_details.start_time)
		call_log.end_time = get_datetime_from_timestamp(call_details.end_time)
		call_log.save(ignore_permissions=True)
		frappe.db.commit()
		return call_log
	except Exception:
		frappe.log_error(title="Error while updating call record")
		frappe.db.commit()


# When several browsers ring, the legs nobody answered report busy/canceled/no-answer after the
# call was already answered or marked missed; they must not overwrite that status.
FINAL_CALL_STATUSES = ("In Progress", "Completed", "No Answer")
UNANSWERED_LEG_STATUSES = ("busy", "canceled", "no-answer", "failed")


# Twilio can deliver a leg's "initiated"/"ringing" callback after its final one (a failed
# dial sends both within the same second); an early status must never undo a later one.
PROGRESS_LEG_STATUSES = ("queued", "initiated", "ringing")
ENDED_CALL_STATUSES = (*FINAL_CALL_STATUSES, "Failed", "Busy", "Canceled")


def is_stale_status(current_status, leg_status):
	"""Whether a leg callback must not overwrite the call log's current status."""
	leg_status = (leg_status or "").lower()
	if leg_status in UNANSWERED_LEG_STATUSES:
		return current_status in FINAL_CALL_STATUSES
	if leg_status in PROGRESS_LEG_STATUSES:
		return current_status in ENDED_CALL_STATUSES
	return False


def get_twilio_settings():
	return frappe.get_single("CRM Twilio Settings")


# Guest access reviewed: Twilio webhook, authenticated by validate_twilio_request().
@frappe.whitelist(allow_guest=True)  # nosemgrep
def update_recording_info(**kwargs):
	args = frappe._dict(kwargs)
	validate_twilio_request(args)

	recording_url = args.RecordingUrl
	call_sid = args.CallSid
	call_log = update_call_log(call_sid)
	if not call_log:
		frappe.throw(_("Call log not found"), frappe.DoesNotExistError)

	try:
		frappe.db.set_value("CRM Call Log", call_sid, "recording_url", recording_url)
		# Commit on purpose: Twilio webhook (POST); keep the recording even if later steps fail
		frappe.db.commit()  # nosemgrep
	except Exception as exc:
		frappe.log_error(title=_("Failed to capture Twilio recording"))
		raise exc


# Guest access is required: Twilio posts status callbacks here. Reviewed 2026-12-09;
# requests are only checked by AccountSid (Twilio signature validation is a follow-up).
@frappe.whitelist(allow_guest=True)  # nosemgrep: frappe-semgrep-rules.rules.security.guest-whitelisted-method
def update_call_status_info(**kwargs):
	args = frappe._dict(kwargs)
	validate_twilio_request(args)

	parent_call_sid = args.ParentCallSid
	if not frappe.db.exists("CRM Call Log", parent_call_sid):
		frappe.throw(_("Call log not found"), frappe.DoesNotExistError)

	# Always relay the status to the browser, even if saving the call log failed:
	# the call UI only shows the in-call controls (keypad, mute, notes) after it
	# receives "in-progress".
	# update_call_log ignores statuses that would undo a later one (see is_stale_status).
	update_call_log(parent_call_sid, status=args.CallStatus)
	record_answering_agent(parent_call_sid, args.To, args.CallStatus)
	# Keep who answered even if relaying the status below fails and rolls back the request.
	frappe.db.commit()  # nosemgrep

	# The relay is for the browser that placed an outgoing call. An incoming call's parent
	# is a phone leg, which Twilio refuses messages for ("Client message not supported for
	# PSTN calls"); the answering browser already knows its own state.
	if frappe.db.get_value("CRM Call Log", parent_call_sid, "type") == "Incoming":
		return

	call_info = {
		"ParentCallSid": args.ParentCallSid,
		"CallSid": args.CallSid,
		"CallStatus": args.CallStatus,
		"CallDuration": args.CallDuration,
		"From": args.From,
		"To": args.To,
	}

	try:
		client = Twilio.get_twilio_client()
		client.calls(args.ParentCallSid).user_defined_messages.create(content=json.dumps(call_info))
	except Exception as exc:
		frappe.log_error(title=_("Failed to update Twilio call status"))
		raise exc


def record_answering_agent(call_sid, leg_to, leg_status):
	"""Set the call log's receiver to the agent whose browser leg answered an incoming call."""
	if leg_status not in ("in-progress", "completed") or not str(leg_to or "").startswith("client:"):
		return
	identity = leg_to.replace("client:", "", 1).strip()
	agent = Twilio.emailid_from_identity(identity) if identity else ""
	if not agent or not frappe.db.exists("User", agent):
		return
	if frappe.db.get_value("CRM Call Log", call_sid, "type") != "Incoming":
		return
	frappe.db.set_value("CRM Call Log", call_sid, "receiver", agent, update_modified=False)


def get_datetime_from_timestamp(timestamp):
	from datetime import datetime
	from zoneinfo import ZoneInfo

	if not timestamp:
		return None

	datetime_utc_tz_str = timestamp.strftime("%Y-%m-%d %H:%M:%S%z")
	datetime_utc_tz = datetime.strptime(datetime_utc_tz_str, "%Y-%m-%d %H:%M:%S%z")
	system_timezone = frappe.utils.get_system_timezone()
	converted_datetime = datetime_utc_tz.astimezone(ZoneInfo(system_timezone))
	return frappe.utils.format_datetime(converted_datetime, "yyyy-MM-dd HH:mm:ss")
