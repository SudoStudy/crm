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
