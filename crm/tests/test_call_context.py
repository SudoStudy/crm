import random
from unittest.mock import MagicMock

import frappe

from crm.integrations.api import get_call_context
from crm.integrations.twilio import api as twilio_api
from crm.tests import CRMTestCase as FrappeTestCase


def random_uk_number():
	return "+44207" + "".join(random.choices("0123456789", k=7))


class TestCallContext(FrappeTestCase):
	def setUp(self):
		self.number = random_uk_number()
		self.owner = frappe.db.get_value("User", {"name": ["not in", ["Guest", "Administrator"]]}, "name")
		self.lead = frappe.get_doc(
			{
				"doctype": "CRM Lead",
				"first_name": "Popup",
				"last_name": "Person",
				"organization": "Popup Academy",
				"mobile_no": self.number,
				"lead_owner": self.owner,
			}
		).insert(ignore_permissions=True)

	def tearDown(self):
		calls = frappe.get_all(
			"Dynamic Link",
			filters={"parenttype": "CRM Call Log", "link_name": self.lead.name},
			pluck="parent",
		)
		notes = frappe.get_all("FCRM Note", filters={"reference_docname": self.lead.name}, pluck="name")
		notes += frappe.get_all(
			"Dynamic Link",
			filters={
				"parenttype": "CRM Call Log",
				"parent": ["in", calls or [""]],
				"link_doctype": "FCRM Note",
			},
			pluck="link_name",
		)
		for doctype, names in (("CRM Call Log", calls), ("FCRM Note", notes)):
			for name in set(names):
				frappe.delete_doc(doctype, name, force=True, ignore_permissions=True)
		frappe.delete_doc("CRM Lead", self.lead.name, force=True, ignore_permissions=True)

	def call_log(self, status, sid=None):
		sid = sid or "CA" + frappe.generate_hash(length=16)
		log = frappe.get_doc(
			{
				"doctype": "CRM Call Log",
				"id": sid,
				"name": sid,
				"type": "Outgoing",
				"status": status,
				"duration": 95,
				"from": "+16690000000",
				"to": self.number,
				"telephony_medium": "Twilio",
			}
		)
		log.link_with_reference_doc("CRM Lead", self.lead.name)
		return log.insert(ignore_permissions=True)

	def test_known_lead_shows_record_details_and_history(self):
		finished = self.call_log("Completed")
		self.call_log("Ringing")  # the call happening now is not "last call"
		frappe.get_doc(
			{
				"doctype": "FCRM Note",
				"title": "Spoke to head of science",
				"content": "<p>Wants a <b>demo</b> on Friday</p>",
				"reference_doctype": "CRM Lead",
				"reference_docname": self.lead.name,
			}
		).insert(ignore_permissions=True)
		# A note taken during a call hangs off the call log, not the lead.
		call_note = frappe.get_doc(
			{"doctype": "FCRM Note", "title": "On the call", "content": "<p>Send papers</p>"}
		).insert(ignore_permissions=True)
		finished.link_with_reference_doc("FCRM Note", call_note.name)
		finished.save(ignore_permissions=True)

		context = get_call_context(self.number)

		self.assertEqual(context["number"], self.number)
		self.assertTrue(context["display_number"].startswith("+44"))
		self.assertEqual(context["name"], "Popup Person")
		record = context["record"]
		self.assertEqual((record["doctype"], record["name"]), ("CRM Lead", self.lead.name))
		self.assertEqual(record["organization"], "Popup Academy")
		self.assertEqual(record["owner"], self.owner)
		self.assertTrue(record["owner_name"])
		self.assertEqual(context["last_call"]["status"], "Completed")
		self.assertEqual(context["last_note"]["title"], "On the call")
		self.assertEqual(context["last_note"]["text"], "Send papers")

	def test_lead_matched_on_secondary_phone_field(self):
		other = random_uk_number()
		self.lead.db_set("phone", other)
		self.assertEqual(get_call_context(other)["record"]["name"], self.lead.name)

	def test_unknown_number_has_no_record(self):
		context = get_call_context(random_uk_number())
		self.assertIsNone(context["record"])
		self.assertIsNone(context["name"])
		self.assertIsNone(get_call_context("")["record"])

	def test_other_number_dialled_from_lead_shows_that_lead(self):
		other = random_uk_number()
		context = get_call_context(other, "CRM Lead", self.lead.name)
		self.assertEqual(context["record"]["name"], self.lead.name)
		self.assertIsNone(get_call_context(other, "CRM Lead", "CRM-LEAD-missing")["record"])

	def test_requested_reference_needs_a_readable_lead_or_deal(self):
		args = frappe._dict(ReferenceDoctype="CRM Lead", ReferenceDocname=self.lead.name)
		self.assertEqual(twilio_api.requested_reference(args, "Administrator"), ("CRM Lead", self.lead.name))
		self.assertIsNone(twilio_api.requested_reference(args, "Guest"))
		self.assertIsNone(twilio_api.requested_reference(args, None))
		for bad in (
			{"ReferenceDoctype": "User", "ReferenceDocname": "Administrator"},
			{"ReferenceDoctype": "CRM Lead", "ReferenceDocname": "CRM-LEAD-missing"},
			{},
		):
			self.assertIsNone(twilio_api.requested_reference(frappe._dict(bad), "Administrator"))

	def test_call_to_other_number_is_logged_on_the_lead(self):
		sid = "CA" + frappe.generate_hash(length=16)
		details = MagicMock()
		details.to_dict.return_value = {
			"id": sid,
			"name": sid,
			"type": "Outgoing",
			"status": "Initiated",
			"from": "+16690000000",
			"to": random_uk_number(),
		}
		log = twilio_api.create_call_log(details, reference=("CRM Lead", self.lead.name))
		self.assertTrue(log.has_link("CRM Lead", self.lead.name))

	def test_guest_is_refused(self):
		with self.set_user("Guest"), self.assertRaises(frappe.PermissionError):
			get_call_context(self.number)


class TestAnsweringAgent(FrappeTestCase):
	def setUp(self):
		self.sid = "CA" + frappe.generate_hash(length=16)
		self.agent = frappe.db.get_value("User", {"name": ["not in", ["Guest", "Administrator"]]}, "name")
		frappe.get_doc(
			{
				"doctype": "CRM Call Log",
				"id": self.sid,
				"name": self.sid,
				"type": "Incoming",
				"status": "Ringing",
				"from": random_uk_number(),
				"to": "+16690000000",
				"telephony_medium": "Twilio",
			}
		).insert(ignore_permissions=True)

	def tearDown(self):
		frappe.delete_doc("CRM Call Log", self.sid, force=True, ignore_permissions=True)

	def receiver(self):
		return frappe.db.get_value("CRM Call Log", self.sid, "receiver")

	def test_receiver_is_whoever_answered(self):
		leg = "client:" + self.agent.replace("@", "(at)")
		twilio_api.record_answering_agent(self.sid, leg, "ringing")
		self.assertFalse(self.receiver())
		twilio_api.record_answering_agent(self.sid, "+447700900000", "in-progress")
		self.assertFalse(self.receiver())
		twilio_api.record_answering_agent(self.sid, leg, "in-progress")
		self.assertEqual(self.receiver(), self.agent)
