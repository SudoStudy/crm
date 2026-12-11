from datetime import date, datetime, time
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import MagicMock, patch

import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields
from frappe.integrations.doctype.google_calendar import google_calendar as frappe_google_calendar

from crm.api import google_calendar
from crm.tests import CRMTestCase as FrappeTestCase


class TestCallingWindow(TestCase):
	def assertWindow(self, text, start, end, next_day=False):
		self.assertEqual(google_calendar.parse_pkt_window(text), (start, end, next_day), text)

	def test_formats_used_in_next_step(self):
		self.assertWindow("Call Mr Jeff Smith 9am-5pm UK (2-10 PM PKT); email sent", time(14), time(22))
		self.assertWindow("2-5 PM PKT (10 AM-1 PM Albania) | First call", time(14), time(17))
		self.assertWindow("Call again: 8:30-9:30 PM PKT / 3:30-4:30 PM UK", time(20, 30), time(21, 30))
		self.assertWindow("17:00-18:30 PKT | New | First call", time(17), time(18, 30))
		self.assertWindow("1-2 PM ET (11 PM-12 AM PKT); email sent", time(23), time(0), next_day=True)
		self.assertWindow("between 11-1 PM PKT", time(11), time(13))
		self.assertWindow("2pm – 5pm PKT", time(14), time(17))

	def test_single_suggested_time(self):
		self.assertWindow("Call again 11 Dec (~12:37 AM PKT / 2:37 PM ET)", time(0, 37), time(1, 7))
		self.assertWindow("Call at 4 pm Cracow time (20:00 PKT), ask for Mr Zack", time(20), time(20, 30))
		self.assertWindow("call ~11:45 PM PKT", time(23, 45), time(0, 15), next_day=True)

	def test_no_pkt_window(self):
		for text in (
			None,
			"",
			"Call Caroline (voicemail + email sent 10 Dec)",
			"9am-5pm UK",
			"13-15 PM PKT",
			"Auto from call log: spoke 1.3 min at 15:47 PKT, no note",
			"Next: T1 sends Mon 2027-08-23 07:15 PKT (19:15 PDT)",
		):
			self.assertIsNone(google_calendar.parse_pkt_window(text), text)


class TestEventTimes(TestCase):
	@patch.object(google_calendar, "get_system_timezone", return_value="America/Los_Angeles")
	def test_window_is_converted_to_site_time(self, _tz):
		times = google_calendar.event_times(date(2026, 12, 11), "Call 2-5 PM PKT")
		self.assertEqual(times["all_day"], 0)
		self.assertEqual(times["starts_on"], datetime(2026, 12, 11, 1, 0))
		self.assertEqual(times["ends_on"], datetime(2026, 12, 11, 4, 0))

	@patch.object(google_calendar, "get_system_timezone", return_value="America/Los_Angeles")
	def test_window_past_midnight(self, _tz):
		times = google_calendar.event_times(date(2026, 12, 11), "11 PM-12 AM PKT")
		self.assertEqual(times["starts_on"], datetime(2026, 12, 11, 10, 0))
		self.assertEqual(times["ends_on"], datetime(2026, 12, 11, 11, 0))

	def test_no_window_is_all_day(self):
		times = google_calendar.event_times(date(2026, 12, 11), "Follow-up call")
		self.assertEqual(times["all_day"], 1)
		self.assertEqual(times["starts_on"], datetime(2026, 12, 11))
		self.assertEqual(times["ends_on"], datetime(2026, 12, 12))


class TestSiteUrl(TestCase):
	def test_uses_the_address_the_user_is_on(self):
		request = SimpleNamespace(
			host="sales.sudostudy.com", scheme="http", headers={"X-Forwarded-Proto": "https"}
		)
		with patch.object(frappe.local, "request", request, create=True):
			self.assertEqual(google_calendar.site_url(), "https://sales.sudostudy.com")
			self.assertEqual(
				google_calendar._redirect_uri(),
				"https://sales.sudostudy.com/api/method/crm.api.google_calendar.callback",
			)


class TestFollowUpSync(FrappeTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		# Production has these as site custom fields; mirror them on the test site.
		create_custom_fields(
			{
				"CRM Lead": [
					{
						"fieldname": "next_step",
						"label": "Next Step",
						"fieldtype": "Data",
						"insert_after": "status",
					},
					{
						"fieldname": "next_action_date",
						"label": "Next Action Date",
						"fieldtype": "Date",
						"insert_after": "next_step",
					},
				]
			},
			ignore_validate=True,
		)

	def setUp(self):
		settings = frappe.get_single("Google Settings")
		settings.update({"enable": 1, "client_id": "test-client", "client_secret": "test-secret"})
		settings.save(ignore_permissions=True)
		frappe.clear_document_cache("Google Settings", "Google Settings")
		self.user = "Administrator"
		self.calendar = google_calendar._ensure_calendar(self.user)
		calendar = frappe.get_doc("Google Calendar", self.calendar)
		calendar.refresh_token = "test-refresh-token"
		calendar.save(ignore_permissions=True)

		self.service = MagicMock()
		for call in ("insert", "update", "patch"):
			getattr(self.service.events.return_value, call).return_value.execute.return_value = {
				"id": "google-event"
			}
		account = MagicMock(push_to_google_calendar=1)
		patcher = patch.object(
			frappe_google_calendar, "get_google_calendar_object", return_value=(self.service, account)
		)
		patcher.start()
		self.addCleanup(patcher.stop)

	def tearDown(self):
		frappe.db.rollback()

	def make_lead(self, **values):
		return frappe.get_doc(
			{
				"doctype": "CRM Lead",
				"first_name": "Calendar",
				"organization": "Calendar Test School",
				"lead_owner": self.user,
				**values,
			}
		).insert(ignore_permissions=True)

	def events(self, lead):
		return frappe.get_all(
			"Event",
			filters={"reference_doctype": "CRM Lead", "reference_docname": lead.name},
			fields=["name", "subject", "all_day", "google_calendar", "owner", "event_type"],
		)

	def test_follow_up_becomes_private_event_without_attendees(self):
		lead = self.make_lead(next_action_date="2026-12-20", next_step="Call 2-5 PM PKT")
		google_calendar.sync_record("CRM Lead", lead.name)

		events = self.events(lead)
		self.assertEqual(len(events), 1)
		self.assertEqual(events[0].subject, "Call Calendar Test School")
		self.assertEqual(events[0].google_calendar, self.calendar)
		self.assertEqual(events[0].owner, self.user)
		self.assertEqual(events[0].event_type, "Private")
		self.assertEqual(events[0].all_day, 0)

		body = self.service.events.return_value.insert.call_args.kwargs["body"]
		self.assertEqual(body["attendees"], [])

		# Re-syncing an unchanged follow-up keeps the same single event.
		google_calendar.sync_record("CRM Lead", lead.name)
		self.assertEqual([e.name for e in self.events(lead)], [events[0].name])

	def test_event_removed_when_follow_up_cleared_or_lead_closed(self):
		lead = self.make_lead(next_action_date="2026-12-20", next_step="Follow-up call")
		google_calendar.sync_record("CRM Lead", lead.name)
		self.assertEqual(len(self.events(lead)), 1)

		frappe.db.set_value("CRM Lead", lead.name, "next_action_date", None)
		google_calendar.sync_record("CRM Lead", lead.name)
		self.assertEqual(self.events(lead), [])

		lost = frappe.db.get_value("CRM Lead Status", {"type": "Lost"}, "name")
		if lost:
			frappe.db.set_value("CRM Lead", lead.name, {"next_action_date": "2026-12-20", "status": lost})
			google_calendar.sync_record("CRM Lead", lead.name)
			self.assertEqual(self.events(lead), [])

	def test_no_event_without_connected_calendar(self):
		frappe.db.set_value("Google Calendar", self.calendar, "enable", 0)
		lead = self.make_lead(next_action_date="2026-12-20", next_step="Follow-up call")
		google_calendar.sync_record("CRM Lead", lead.name)
		self.assertEqual(self.events(lead), [])
		self.service.events.return_value.insert.assert_not_called()

	def test_failed_sync_is_logged_not_raised(self):
		lead = self.make_lead(next_action_date="2026-12-20", next_step="Follow-up call")
		with (
			patch.object(google_calendar, "sync_record", side_effect=RuntimeError("google down")),
			patch.object(google_calendar.frappe, "log_error") as log_error,
			patch.object(google_calendar.frappe.db, "rollback"),
		):
			google_calendar.sync_record_job("CRM Lead", lead.name)
		log_error.assert_called_once()
