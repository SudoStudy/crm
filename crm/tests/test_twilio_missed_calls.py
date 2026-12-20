import random
from types import SimpleNamespace
from unittest.mock import patch

import frappe

from crm.integrations.twilio import api, twilio_handler
from crm.integrations.twilio.twilio_handler import (
	Twilio,
	caller_region,
	first_round_attenders,
	get_the_call_attenders,
)
from crm.tests import CRMTestCase as FrappeTestCase

ACCOUNT = "ACtest"
NUMBER = "+16690000000"
CALLER = "+442079460123"


def fake_twilio():
	"""A Twilio connector that builds real TwiML without talking to Twilio."""
	t = Twilio.__new__(Twilio)
	t.settings = SimpleNamespace(record_calls=0)
	t.account_sid = ACCOUNT
	return t


class TestMissedCallTwiML(FrappeTestCase):
	def test_outgoing_dial_has_no_ring_timeout_or_voicemail(self):
		xml = fake_twilio().generate_twilio_dial_response(NUMBER, CALLER).to_xml()
		self.assertNotIn("handle_missed_call", xml)
		self.assertNotIn("timeout", xml)

	def test_incoming_calls_fall_through_to_missed_call_handler(self):
		t = fake_twilio()
		for xml in (
			t.generate_twilio_dial_response(CALLER, "+447700900000", incoming=True).to_xml(),
			t.generate_twilio_client_response(["a(at)x.com", "b(at)x.com"]).to_xml(),
		):
			self.assertIn("handle_missed_call", xml)
			self.assertIn('timeout="25"', xml)

	def test_all_listed_browsers_ring(self):
		xml = fake_twilio().generate_twilio_client_response(["a(at)x.com", "b(at)x.com"]).to_xml()
		self.assertEqual(xml.count("<Client"), 2)

	def test_voicemail_records_and_reports_back(self):
		xml = fake_twilio().generate_voicemail_response().to_xml()
		self.assertIn("<Record", xml)
		self.assertIn("update_voicemail_info", xml)


OWNERS = {
	"a@x.com": {"name": "a@x.com", "call_receiving_device": "Computer", "mobile_no": None},
	"b@x.com": {"name": "b@x.com", "call_receiving_device": "Computer", "mobile_no": None},
	"c@x.com": {"name": "c@x.com", "call_receiving_device": "Computer", "mobile_no": None},
}


class TestCallAttenders(FrappeTestCase):
	owners = OWNERS

	def test_every_browser_agent_rings(self):
		self.assertEqual(
			sorted(a["name"] for a in get_the_call_attenders(self.owners, CALLER)),
			["a@x.com", "b@x.com", "c@x.com"],
		)

	def test_phone_agent_used_when_nobody_takes_calls_in_the_browser(self):
		owners = {
			"p@x.com": {"name": "p@x.com", "call_receiving_device": "Phone", "mobile_no": "+447700900000"}
		}
		self.assertEqual([a["name"] for a in get_the_call_attenders(owners, CALLER)], ["p@x.com"])

	def test_no_agents_means_voicemail(self):
		self.assertEqual(get_the_call_attenders({}, CALLER), [])


class TestMissedCallTracking(FrappeTestCase):
	# The handlers commit (Twilio webhooks), so each test uses its own call and cleans up.
	def tearDown(self):
		frappe.db.rollback()
		for task in frappe.get_all(
			"CRM Task", filters={"description": ["like", f"%{self.caller}%"]}, pluck="name"
		):
			frappe.delete_doc("CRM Task", task, force=True, ignore_permissions=True)
		if frappe.db.exists("CRM Call Log", self.sid):
			frappe.delete_doc("CRM Call Log", self.sid, force=True, ignore_permissions=True)
		if self.agent_backup == "created":
			frappe.delete_doc("CRM Telephony Agent", self.owner, force=True, ignore_permissions=True)
		elif self.agent_backup is not None:
			frappe.db.set_value("CRM Telephony Agent", self.owner, "twilio_number", self.agent_backup[0])
		if frappe.db.exists("CRM Lead", self.lead.name):
			frappe.delete_doc("CRM Lead", self.lead.name, force=True, ignore_permissions=True)
		frappe.db.commit()  # nosemgrep

	def setUp(self):
		self.sid = "CA" + frappe.generate_hash(length=16)
		self.caller = "+44207" + "".join(random.choices("0123456789", k=7))
		self.agent_backup = None
		self.owner = frappe.db.get_value("User", {"name": ["not in", ["Guest", "Administrator"]]}, "name")
		self.lead = frappe.get_doc(
			{
				"doctype": "CRM Lead",
				"first_name": "Missed call",
				"organization": "Missed Call Academy",
				"mobile_no": self.caller,
				"lead_owner": self.owner,
			}
		).insert(ignore_permissions=True)
		self.call = frappe.get_doc(
			{
				"doctype": "CRM Call Log",
				"id": self.sid,
				"name": self.sid,
				"type": "Incoming",
				"status": "Ringing",
				"from": self.caller,
				"to": NUMBER,
				"telephony_medium": "Twilio",
			}
		)
		self.call.link_with_reference_doc("CRM Lead", self.lead.name)
		self.call.insert(ignore_permissions=True)

	def tasks(self):
		return frappe.get_all(
			"CRM Task",
			filters={"reference_doctype": "CRM Lead", "reference_docname": self.lead.name},
			fields=["name", "title", "assigned_to", "priority", "status", "description"],
		)

	def missed(self, status="no-answer"):
		with patch.object(api, "validate_twilio_request", return_value=fake_twilio()):
			return api.handle_missed_call(AccountSid=ACCOUNT, CallSid=self.sid, DialCallStatus=status)

	def test_answered_call_just_hangs_up(self):
		resp = self.missed("completed")
		self.assertIn("<Hangup", resp.get_data(as_text=True))
		self.assertEqual(self.tasks(), [])

	def test_missed_call_creates_one_callback_task_for_the_lead_owner(self):
		resp = self.missed()
		self.assertIn("<Record", resp.get_data(as_text=True))
		self.missed()  # Twilio retries must not duplicate the task

		tasks = self.tasks()
		self.assertEqual(len(tasks), 1)
		self.assertEqual(tasks[0].assigned_to, self.owner)
		self.assertEqual((tasks[0].priority, tasks[0].status), ("High", "Todo"))
		self.assertIn("Missed Call Academy", tasks[0].title)
		self.assertEqual(frappe.db.get_value("CRM Call Log", self.sid, "status"), "No Answer")

	def test_missed_call_from_twilio_runs_as_guest(self):
		# Twilio webhooks have no logged-in user; assigning the task must still work.
		frappe.set_user("Guest")
		try:
			self.missed()
			with patch.object(api, "validate_twilio_request", return_value=fake_twilio()):
				api.update_voicemail_info(
					AccountSid=ACCOUNT, CallSid=self.sid, RecordingUrl="https://x/REg", RecordingDuration="5"
				)
		finally:
			frappe.set_user("Administrator")
		tasks = self.tasks()
		self.assertEqual(len(tasks), 1)
		self.assertTrue(
			frappe.db.exists(
				"ToDo",
				{"reference_type": "CRM Task", "reference_name": tasks[0].name, "allocated_to": self.owner},
			)
		)
		self.assertTrue(self.tasks()[0].title.startswith("Voicemail"))
		self.assertEqual(frappe.session.user, "Administrator")

	def test_voicemail_is_attached_to_call_log_and_task(self):
		self.missed()
		with patch.object(api, "validate_twilio_request", return_value=fake_twilio()):
			api.update_voicemail_info(
				AccountSid=ACCOUNT,
				CallSid=self.sid,
				RecordingUrl="https://api.twilio.com/rec/REtest",
				RecordingDuration="17",
			)
		self.assertEqual(
			frappe.db.get_value("CRM Call Log", self.sid, "recording_url"),
			"https://api.twilio.com/rec/REtest",
		)
		task = self.tasks()[0]
		self.assertTrue(task.title.startswith("Voicemail"))
		self.assertIn("17 second voicemail", task.description)

	def test_caller_record_owner_finds_primary_and_secondary_numbers(self):
		self.assertEqual(twilio_handler.caller_record_owner(self.caller), self.owner)
		self.lead.db_set({"mobile_no": None, "phone": self.caller})
		self.assertEqual(twilio_handler.caller_record_owner(self.caller), self.owner)
		self.lead.db_set("lead_owner", None)
		self.assertIsNone(twilio_handler.caller_record_owner(self.caller))

	def test_unknown_caller_goes_to_an_agent_on_the_number(self):
		self.lead.db_set("mobile_no", None)
		self.call.links = []
		# `receiver` is just the first browser that rang; it must not decide the assignee.
		self.call.receiver = "Administrator"
		self.call.save(ignore_permissions=True)
		if frappe.db.exists("CRM Telephony Agent", self.owner):
			self.agent_backup = (frappe.db.get_value("CRM Telephony Agent", self.owner, "twilio_number"),)
			frappe.db.set_value("CRM Telephony Agent", self.owner, "twilio_number", NUMBER)
		else:
			self.agent_backup = "created"
			frappe.get_doc(
				{
					"doctype": "CRM Telephony Agent",
					"user": self.owner,
					"twilio_number": NUMBER,
					"call_receiving_device": "Computer",
				}
			).insert(ignore_permissions=True)

		api.record_missed_call(self.sid)

		tasks = frappe.get_all(
			"CRM Task",
			filters={"description": ["like", f"%{self.caller}%"]},
			fields=["title", "assigned_to", "reference_docname"],
		)
		self.assertEqual(len(tasks), 1)
		self.assertEqual(tasks[0].title, f"Missed call from {self.caller}: call back")
		self.assertEqual(tasks[0].assigned_to, self.owner)
		self.assertFalse(tasks[0].reference_docname)


class TestStaleLegStatus(FrappeTestCase):
	def test_unanswered_sibling_leg_does_not_overwrite_answered_call(self):
		self.assertTrue(api.is_stale_status("In Progress", "canceled"))
		self.assertFalse(api.is_stale_status("In Progress", "completed"))

	def test_first_unanswered_status_still_applies(self):
		self.assertFalse(api.is_stale_status("Ringing", "no-answer"))

	def test_early_status_never_undoes_an_ended_one(self):
		for current in ("Failed", "Completed", "No Answer", "Busy", "Canceled", "In Progress"):
			for early in ("initiated", "ringing", "queued"):
				self.assertTrue(api.is_stale_status(current, early), (current, early))
		self.assertFalse(api.is_stale_status("Initiated", "ringing"))
		self.assertFalse(api.is_stale_status("Initiated", "failed"))


REGIONAL = [
	{"name": "us@x.com", "call_receiving_device": "Computer", "incoming_region": "US & Canada"},
	{"name": "eu@x.com", "call_receiving_device": "Computer", "incoming_region": "Europe"},
	{"name": "boss@x.com", "call_receiving_device": "Computer", "incoming_region": None},
	{"name": "rep@x.com", "call_receiving_device": "Computer", "incoming_region": ""},
]


class TestRegionRouting(FrappeTestCase):
	def first(self, caller, browsers=REGIONAL, owner=None):
		return sorted(a["name"] for a in first_round_attenders(browsers, caller, owner))

	def test_caller_region(self):
		self.assertEqual(caller_region("+14155550123"), "US & Canada")
		self.assertEqual(caller_region("+14165550123"), "US & Canada")  # Toronto
		self.assertEqual(caller_region("+442079460123"), "Europe")
		self.assertEqual(caller_region("+33142685300"), "Europe")
		self.assertIsNone(caller_region("+18765550123"))  # Jamaica shares +1
		self.assertIsNone(caller_region("+971501234567"))
		self.assertIsNone(caller_region("anonymous"))
		self.assertIsNone(caller_region(None))

	def test_only_the_regions_agent_rings_first(self):
		self.assertEqual(self.first("+14155550123"), ["us@x.com"])
		self.assertEqual(self.first("+442079460123"), ["eu@x.com"])

	def test_lead_owner_rings_first_whatever_the_region(self):
		for caller in ("+14155550123", "+442079460123", "+971501234567"):
			self.assertEqual(self.first(caller, owner="rep@x.com"), ["rep@x.com"])
		self.assertEqual(self.first("+14155550123", owner="eu@x.com"), ["eu@x.com"])

	def test_owner_who_takes_no_calls_here_falls_back_to_the_region(self):
		self.assertEqual(self.first("+14155550123", owner="left@x.com"), ["us@x.com"])
		self.assertEqual(len(self.first("+971501234567", owner="left@x.com")), len(REGIONAL))

	def test_failed_owner_lookup_does_not_drop_the_call(self):
		with (
			patch.object(twilio_handler, "get_record_owner", side_effect=Exception("db")),
			patch.object(twilio_handler.frappe, "log_error") as log_error,
		):
			self.assertIsNone(twilio_handler.caller_record_owner("+14155550123"))
		log_error.assert_called_once()

	def test_other_callers_ring_everyone(self):
		everyone = sorted(a["name"] for a in REGIONAL)
		for caller in ("+971501234567", "+18765550123", "anonymous", ""):
			self.assertEqual(self.first(caller), everyone)

	def test_uncovered_region_rings_everyone(self):
		no_eu = [a for a in REGIONAL if a["name"] != "eu@x.com"]
		self.assertEqual(self.first("+442079460123", no_eu), sorted(a["name"] for a in no_eu))

	def test_first_round_hands_over_to_everyone(self):
		t = fake_twilio()
		with (
			patch.object(twilio_handler.Twilio, "connect", return_value=t),
			patch.object(
				twilio_handler, "get_twilio_number_owners", return_value={a["name"]: a for a in REGIONAL}
			),
			patch.object(twilio_handler, "get_record_owner", side_effect={"+14155550199": "rep@x.com"}.get),
		):
			regional = twilio_handler.IncomingCall("+14155550123", NUMBER).process().to_xml()
			owned = twilio_handler.IncomingCall("+14155550199", NUMBER).process().to_xml()
			other = twilio_handler.IncomingCall("+971501234567", NUMBER).process().to_xml()
		for xml, agent in ((regional, "us(at)x.com"), (owned, "rep(at)x.com")):
			self.assertEqual(xml.count("<Client"), 1)
			self.assertIn(agent, xml)
			self.assertIn("ring_everyone=1", xml)
			self.assertIn('timeout="20"', xml)
		self.assertEqual(other.count("<Client"), 4)
		self.assertNotIn("ring_everyone", other)
		self.assertIn('timeout="25"', other)

	def second_round(self, call_status="in-progress", dial_status="no-answer"):
		with (
			patch.object(api, "validate_twilio_request", return_value=fake_twilio()),
			patch.object(api, "get_twilio_number_owners", return_value={a["name"]: a for a in REGIONAL}),
			patch.object(api, "record_missed_call") as record,
		):
			resp = api.handle_missed_call(
				AccountSid=ACCOUNT,
				CallSid="CAx",
				From="+14155550123",
				To=NUMBER,
				CallStatus=call_status,
				DialCallStatus=dial_status,
				ring_everyone="1",
			)
		return resp.get_data(as_text=True), record

	def test_unanswered_first_round_rings_everyone_then_voicemail(self):
		xml, record = self.second_round()
		self.assertEqual(xml.count("<Client"), 4)
		self.assertNotIn("ring_everyone", xml)  # the second round ends in voicemail
		record.assert_not_called()

	def test_caller_who_hung_up_is_not_rung_again(self):
		xml, record = self.second_round(call_status="completed")
		self.assertNotIn("<Client", xml)
		record.assert_called_once()

	def test_answered_first_round_hangs_up(self):
		xml, record = self.second_round(dial_status="completed")
		self.assertIn("<Hangup", xml)
		record.assert_not_called()

	def test_unknown_callers_missed_call_goes_to_their_regions_agent(self):
		def get_all(doctype, filters=None, **kwargs):
			if doctype == "CRM Telephony Agent":
				region = (filters or {}).get("incoming_region")
				return {"Europe": ["eu@x.com"], None: ["first@x.com", "eu@x.com"]}.get(region, [])
			return []

		with (
			patch.object(api.frappe, "get_all", side_effect=get_all),
			patch.object(api, "caller_record_owner", return_value=None),
		):
			self.assertEqual(
				api.get_missed_call_assignee({"from": "+442079460123", "to": NUMBER}, None), "eu@x.com"
			)
			self.assertEqual(
				api.get_missed_call_assignee({"from": "+14155550123", "to": NUMBER}, None), "first@x.com"
			)
			self.assertEqual(
				api.get_missed_call_assignee({"from": "+971501234567", "to": NUMBER}, None), "first@x.com"
			)
