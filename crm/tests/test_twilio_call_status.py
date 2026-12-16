import json
from unittest.mock import MagicMock, patch

import frappe

from crm.integrations.twilio import api
from crm.tests import CRMTestCase as FrappeTestCase


class TestTwilioCallStatus(FrappeTestCase):
	def tearDown(self):
		frappe.db.rollback()

	@patch.object(api, "validate_twilio_request")
	@patch.object(api, "update_call_log", return_value=None)
	@patch.object(api.Twilio, "get_twilio_client")
	@patch.object(api.frappe.db, "exists", return_value=True)
	@patch.object(api.frappe.db, "commit")
	@patch.object(api.frappe.db, "get_value", return_value="Outgoing")
	def test_status_reaches_browser_when_call_log_save_fails(
		self, _get_value, _commit, _exists, get_client, _update_call_log, _validate
	):
		client = MagicMock()
		get_client.return_value = client

		api.update_call_status_info(
			ParentCallSid="CAparent",
			CallSid="CAchild",
			CallStatus="in-progress",
			CallDuration="0",
			From="+10000000000",
			To="+440000000000",
		)

		client.calls.assert_called_once_with("CAparent")
		content = client.calls.return_value.user_defined_messages.create.call_args.kwargs["content"]
		self.assertEqual(json.loads(content)["CallStatus"], "in-progress")

	@patch.object(api, "validate_twilio_request")
	@patch.object(api.frappe.db, "exists", return_value=False)
	def test_unknown_call_log_is_rejected(self, _exists, _validate):
		with self.assertRaises(frappe.DoesNotExistError):
			api.update_call_status_info(ParentCallSid="CAmissing", CallStatus="ringing")


class TestCallLogStatusUpdates(FrappeTestCase):
	"""Real call logs: what update_call_status_info leaves in the database."""

	def setUp(self):
		self.sid = "CA" + frappe.generate_hash(length=16)
		self.agent = frappe.db.get_value("User", {"name": ["not in", ["Guest", "Administrator"]]}, "name")

	def tearDown(self):
		frappe.delete_doc("CRM Call Log", self.sid, force=True, ignore_permissions=True)
		frappe.db.commit()

	def make_log(self, call_type, status):
		frappe.get_doc(
			{
				"doctype": "CRM Call Log",
				"id": self.sid,
				"name": self.sid,
				"type": call_type,
				"status": status,
				"from": "+447700900001",
				"to": "+16690000000",
				"telephony_medium": "Twilio",
			}
		).insert(ignore_permissions=True)
		frappe.db.commit()

	def connect(self):
		details = MagicMock(status="completed", duration=0, start_time=None, end_time=None)
		twilio = MagicMock()
		twilio.get_call_info.return_value = details
		return patch.object(api.Twilio, "connect", return_value=twilio)

	def status(self):
		return frappe.db.get_value("CRM Call Log", self.sid, "status")

	def test_late_progress_callback_does_not_undo_a_failed_dial(self):
		self.make_log("Outgoing", "Initiated")
		with self.connect():
			api.update_call_log(self.sid, status="failed")
			self.assertEqual(self.status(), "Failed")
			for early in ("initiated", "ringing", "queued"):
				api.update_call_log(self.sid, status=early)
				self.assertEqual(self.status(), "Failed")

	def test_progress_still_applies_before_the_call_ends(self):
		self.make_log("Outgoing", "Initiated")
		with self.connect():
			api.update_call_log(self.sid, status="ringing")
			self.assertEqual(self.status(), "Ringing")
			api.update_call_log(self.sid, status="in-progress")
			self.assertEqual(self.status(), "In Progress")

	@patch.object(api, "validate_twilio_request")
	@patch.object(api.Twilio, "get_twilio_client")
	def test_answered_incoming_call_saves_agent_without_relaying(self, get_client, _validate):
		self.make_log("Incoming", "Ringing")
		client = MagicMock()
		client.calls.return_value.user_defined_messages.create.side_effect = Exception(
			"Client message not supported for PSTN calls"
		)
		get_client.return_value = client
		with self.connect():
			api.update_call_status_info(
				ParentCallSid=self.sid,
				CallSid="CAchild",
				CallStatus="in-progress",
				To="client:" + self.agent.replace("@", "(at)"),
			)
		frappe.db.rollback()  # what a failed request would do; the agent must survive it
		self.assertEqual(frappe.db.get_value("CRM Call Log", self.sid, "receiver"), self.agent)
		self.assertEqual(self.status(), "In Progress")
		client.calls.return_value.user_defined_messages.create.assert_not_called()
