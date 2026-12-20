from types import SimpleNamespace
from unittest.mock import patch

import frappe
import requests
from frappe.utils import add_to_date, now_datetime

from crm.integrations.ai_calling import api
from crm.tests import CRMTestCase as FrappeTestCase

UK = "+442079460123"


def reply(ok=True, status=202, body=None):
	return SimpleNamespace(ok=ok, status_code=status, json=lambda: body or {})


class TestAICalling(FrappeTestCase):
	def setUp(self):
		# start_call commits so the service can report back, so clean up by hand.
		self.settings = frappe.get_single(api.SETTINGS)
		self.settings.update(
			{
				"enabled": 1,
				"service_url": "https://voice.example.com/",
				"service_secret": "s" * 40,
				"daily_limit": 0,
			}
		)
		self.settings.save()
		self.lead = frappe.get_doc(
			{
				"doctype": "CRM Lead",
				"first_name": "Jo",
				"last_name": "Head",
				"organization": "Alpha School",
				"mobile_no": UK,
				"phone": "020 7946 0999",
			}
		).insert()

	def tearDown(self):
		frappe.set_user("Administrator")
		frappe.db.delete("CRM AI Call", {"reference_docname": self.lead.name})
		frappe.delete_doc("CRM Lead", self.lead.name, force=True)
		self.settings.reload()
		self.settings.enabled = 0
		self.settings.save()
		frappe.db.commit()  # nosemgrep

	def start(self, *responses, **kwargs):
		with patch.object(api.requests, "request", side_effect=responses or [reply()]) as request:
			return api.start_call("CRM Lead", self.lead.name, **kwargs), request

	def test_start_hands_the_call_to_the_service(self):
		call, request = self.start(contact="Ms Head", instructions="Agree a demo day")
		self.assertEqual((call["status"], call["live"], call["school"]), ("Queued", True, "Alpha School"))
		method, url = request.call_args.args
		self.assertEqual((method, url), ("POST", "https://voice.example.com/calls"))
		self.assertEqual(request.call_args.kwargs["headers"]["Authorization"], "Bearer " + "s" * 40)
		payload = request.call_args.kwargs["json"]
		self.assertEqual(payload["to"], UK)
		self.assertEqual(payload["docname"], self.lead.name)
		self.assertEqual(payload["instructions"], "Agree a demo day")

	def test_only_one_live_call_per_record(self):
		self.start()
		with self.assertRaisesRegex(frappe.ValidationError, "already on a call"):
			self.start()

	def test_only_saved_numbers_with_a_country_code(self):
		with self.assertRaisesRegex(frappe.ValidationError, "saved on this record"):
			self.start(number="+442079460777")
		with self.assertRaisesRegex(frappe.ValidationError, "country code"):
			self.start(number="020 7946 0999")

	def test_daily_limit_and_off_switch(self):
		self.start()
		frappe.db.set_value("CRM AI Call", {"reference_docname": self.lead.name}, "status", "Completed")
		self.settings.reload()
		self.settings.daily_limit = 1
		self.settings.save()
		with self.assertRaisesRegex(frappe.ValidationError, "for today"):
			self.start()
		self.settings.enabled = 0
		self.settings.save()
		with self.assertRaisesRegex(frappe.ValidationError, "turned off"):
			self.start()

	def test_refused_call_is_marked_failed(self):
		with self.assertRaisesRegex(frappe.ValidationError, "already on 3 calls"):
			self.start(reply(False, 429, {"error": "Amy is already on 3 calls."}))
		status = frappe.db.get_value("CRM AI Call", {"reference_docname": self.lead.name}, "status")
		self.assertEqual(status, "Failed")

	def test_lost_answer_keeps_the_call_live(self):
		# The school may already be ringing, so nobody may dial again.
		call, _request = self.start(requests.ReadTimeout(), requests.ReadTimeout())
		self.assertTrue(call["live"])
		with self.assertRaisesRegex(frappe.ValidationError, "already on a call"):
			self.start()
		api.update_call(call["name"], status="In Progress")
		self.assertEqual(api.get_call(call["name"])["status"], "In Progress")

	def test_gateway_error_asks_the_service_before_failing(self):
		call, _request = self.start(reply(False, 502), reply(True, 200))
		self.assertTrue(call["live"])
		api.update_call(call["name"], status="Completed")
		with self.assertRaisesRegex(frappe.ValidationError, "lost this call"):
			self.start(reply(False, 502), reply(False, 404))

	def test_unreachable_service_fails_at_once(self):
		with self.assertRaisesRegex(frappe.ValidationError, "no call was made"):
			self.start(requests.ConnectTimeout())

	def test_reps_cannot_read_calls_around_the_lead_permissions(self):
		for role in ("Sales User", "Sales Manager"):
			self.assertFalse(
				frappe.get_all("DocPerm", filters={"parent": "CRM AI Call", "role": role, "read": 1})
			)

	def test_updates_fill_the_call_and_never_reopen_it(self):
		name = self.start()[0]["name"]
		api.update_call(name, status="In Progress", transcript="assistant: Hi")
		call = api.get_call(name)
		self.assertTrue(call["answered_at"])
		self.assertEqual(call["transcript"], "assistant: Hi")
		api.update_call(name, status="Completed", duration=42, summary="Email taken", call_log="missing")
		api.update_call(name, status="In Progress")
		call = api.get_call(name)
		self.assertEqual((call["status"], call["duration"], call["live"]), ("Completed", 42, False))
		self.assertEqual(call["summary"], "Email taken")
		self.assertFalse(call["call_log"])
		with self.assertRaises(frappe.ValidationError):
			api.update_call(name, status="Nonsense")

	def test_only_the_service_user_can_update(self):
		name = self.start()[0]["name"]
		frappe.set_user("Guest")
		with self.assertRaises(frappe.PermissionError):
			api.update_call(name, status="Completed")
		with self.assertRaises(frappe.PermissionError):
			api.start_call("CRM Lead", self.lead.name)

	def test_end_call_closes_a_call_the_service_lost(self):
		name = self.start()[0]["name"]
		api.update_call(name, status="Ringing", call_sid="CA1")
		with (
			patch.object(api.requests, "request", return_value=reply(False, 404)),
			patch.object(api.Twilio, "connect") as connect,
		):
			self.assertEqual(api.end_call(name)["status"], "Failed")
		# The school's line must not stay open after the service has gone.
		connect.return_value.twilio_client.calls.assert_called_once_with("CA1")

	def test_silent_calls_expire(self):
		name = self.start()[0]["name"]
		api.expire_lost_calls()
		self.assertEqual(api.get_call(name)["status"], "Queued")
		old = add_to_date(now_datetime(), minutes=-api.LOST_AFTER_MINUTES - 1)
		frappe.db.set_value("CRM AI Call", name, "modified", old, update_modified=False)
		api.expire_lost_calls()
		self.assertEqual(api.get_call(name)["status"], "Failed")

	def test_dialog_options(self):
		options = api.get_call_options("CRM Lead", self.lead.name)
		self.assertEqual((options["school"], options["contact"]), ("Alpha School", "Jo Head"))
		self.assertEqual([n["valid"] for n in options["numbers"]], [True, False])
		self.assertTrue(options["numbers"][0]["local_time"])

	def test_service_url_must_be_https(self):
		self.settings.reload()
		self.settings.service_url = "http://voice.example.com"
		with self.assertRaisesRegex(frappe.ValidationError, "HTTPS"):
			self.settings.save()
