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
	def test_status_reaches_browser_when_call_log_save_fails(
		self, _exists, get_client, _update_call_log, _validate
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

	@patch.object(api, "validate_twilio_request")
	@patch.object(api, "update_call_log", return_value=None)
	@patch.object(api.Twilio, "get_twilio_client")
	@patch.object(api.frappe.db, "exists", return_value=True)
	@patch.object(api.frappe.db, "commit")
	@patch.object(api.frappe.db, "get_value")
	def test_incoming_call_keeps_answering_agent_and_skips_relay(
		self, get_value, commit, _exists, get_client, _update_call_log, _validate
	):
		get_value.side_effect = lambda doctype, name, field, *a, **k: "Incoming" if field == "type" else None
		with patch.object(api, "record_answering_agent") as record:
			api.update_call_status_info(
				ParentCallSid="CAparent",
				CallSid="CAchild",
				CallStatus="in-progress",
				To="client:agent(at)example.com",
			)
		record.assert_called_once_with("CAparent", "client:agent(at)example.com", "in-progress")
		commit.assert_called()
		get_client.return_value.calls.assert_not_called()

	@patch.object(api.frappe.db, "get_value")
	def test_early_leg_status_never_undoes_a_final_one(self, get_value):
		for current in ("Failed", "Completed", "No Answer", "Busy", "Canceled", "In Progress"):
			get_value.return_value = current
			for early in ("initiated", "ringing", "queued"):
				self.assertTrue(api.is_stale_leg_status("CA1", early), (current, early))
		get_value.return_value = "Initiated"
		self.assertFalse(api.is_stale_leg_status("CA1", "ringing"))
		self.assertFalse(api.is_stale_leg_status("CA1", "failed"))
		get_value.return_value = "Ringing"
		self.assertFalse(api.is_stale_leg_status("CA1", "in-progress"))
