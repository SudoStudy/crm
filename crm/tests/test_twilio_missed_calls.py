import random
from types import SimpleNamespace
from unittest.mock import patch

import frappe

from crm.integrations.twilio import api, twilio_handler
from crm.integrations.twilio.twilio_handler import Twilio, get_the_call_attenders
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

	@patch.object(twilio_handler, "get_record_owner_for_number", return_value="b@x.com")
	@patch.object(twilio_handler, "get_active_loggedin_users", return_value=["a@x.com", "b@x.com"])
	def test_logged_in_record_owner_rings_alone(self, *_):
		self.assertEqual([a["name"] for a in get_the_call_attenders(self.owners, CALLER)], ["b@x.com"])

	@patch.object(twilio_handler, "get_record_owner_for_number", return_value="c@x.com")
	@patch.object(twilio_handler, "get_active_loggedin_users", return_value=["a@x.com", "b@x.com"])
	def test_otherwise_every_logged_in_agent_rings(self, *_):
		self.assertEqual(
			sorted(a["name"] for a in get_the_call_attenders(self.owners, CALLER)), ["a@x.com", "b@x.com"]
		)

	@patch.object(twilio_handler, "get_record_owner_for_number", return_value=None)
	@patch.object(twilio_handler, "get_active_loggedin_users", return_value=[])
	def test_nobody_logged_in_means_voicemail(self, *_):
		self.assertEqual(get_the_call_attenders(self.owners, CALLER), [])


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

	def test_unknown_caller_goes_to_an_agent_on_the_number(self):
		self.call.links = []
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
	@patch.object(api.frappe.db, "get_value", return_value="In Progress")
	def test_unanswered_sibling_leg_does_not_overwrite_answered_call(self, _):
		self.assertTrue(api.is_stale_leg_status("CA1", "canceled"))
		self.assertFalse(api.is_stale_leg_status("CA1", "completed"))

	@patch.object(api.frappe.db, "get_value", return_value="Ringing")
	def test_first_unanswered_status_still_applies(self, _):
		self.assertFalse(api.is_stale_leg_status("CA1", "no-answer"))
