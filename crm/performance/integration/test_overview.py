"""Run: bench --site test_site run-tests --module crm.performance.integration.test_overview

Exercises the Overview aggregate SQL on the real database engine (MariaDB in
production) and the next-action layout patch against real layouts. Fixtures are
created inside the test transaction and rolled back.
"""

import json
from uuid import uuid4

import frappe

try:
	from frappe.tests import IntegrationTestCase
except ImportError:
	from frappe.tests.utils import FrappeTestCase as IntegrationTestCase

from crm.api.performance import get_activity_metrics
from crm.patches.v1_0.add_next_action_fields_to_layouts import execute as add_next_action_fields


class TestOverviewMetrics(IntegrationTestCase):
	def setUp(self):
		super().setUp()
		if frappe.local.site != "test_site":
			raise RuntimeError("Overview integration tests require disposable test_site")
		frappe.set_user("Administrator")
		prefix = "overview-test-" + uuid4().hex[:10]
		self.rep, self.other, self.manager = (
			f"{prefix}-{role}@example.com" for role in ("rep", "other", "mgr")
		)
		for user in (self.rep, self.other, self.manager):
			frappe.get_doc(
				{
					"doctype": "User",
					"email": user,
					"first_name": "Overview",
					"enabled": 1,
					"user_type": "System User",
					"send_welcome_email": 0,
					"roles": [{"role": "Sales Manager" if user == self.manager else "Sales User"}],
				}
			).insert(ignore_permissions=True)
		self.today = frappe.utils.nowdate()
		lead = frappe.get_doc(
			{
				"doctype": "CRM Lead",
				"first_name": "Overview",
				"email": f"{prefix}@school.org",
				"lead_owner": self.rep,
			}
		).insert(ignore_permissions=True)
		self.lead = lead.name
		frappe.get_doc(
			{
				"doctype": "CRM Call Log",
				"id": prefix,
				"type": "Outgoing",
				"status": "Completed",
				"duration": 90,
				"caller": self.rep,
				"start_time": frappe.utils.now_datetime(),
				"reference_doctype": "CRM Lead",
				"reference_docname": lead.name,
			}
		).insert(ignore_permissions=True)
		frappe.get_doc(
			{
				"doctype": "Communication",
				"communication_type": "Communication",
				"communication_medium": "Email",
				"sent_or_received": "Sent",
				"subject": "Overview fixture",
				"sender": self.rep,
				"reference_doctype": "CRM Lead",
				"reference_name": lead.name,
				"communication_date": frappe.utils.now_datetime(),
			}
		).insert(ignore_permissions=True)

	def tearDown(self):
		frappe.set_user("Administrator")
		frappe.db.rollback()
		super().tearDown()

	def metrics(self, user, **kwargs):
		frappe.set_user(user)
		kwargs.setdefault("granularity", "day")
		return get_activity_metrics(self.today, self.today, **kwargs)

	def test_rep_counts_only_self(self):
		result = self.metrics(self.rep)
		self.assertNotIn("by_rep", result)
		self.assertEqual(result["totals"]["calls_made"], 1)
		self.assertEqual(result["totals"]["talk_time"], 90)
		self.assertEqual(result["totals"]["emails_sent"], 1)
		self.assertGreaterEqual(result["totals"]["lead_emails_added"], 1)
		with self.assertRaises(frappe.PermissionError):
			self.metrics(self.rep, salesperson=self.other)
		with self.assertRaises(frappe.PermissionError):
			self.metrics(self.rep, salesperson="all")

	def test_manager_sees_per_rep_rows(self):
		result = self.metrics(self.manager)
		reps = {row["user"]: row for row in result["by_rep"]}
		self.assertEqual(reps[self.rep]["calls_made"], 1)
		self.assertEqual(reps[self.other]["calls_made"], 0)
		one = self.metrics(self.manager, salesperson=self.other)
		self.assertEqual(one["totals"]["calls_made"], 0)

	def test_validation(self):
		with self.assertRaises(frappe.ValidationError):
			self.metrics(self.manager, granularity="hour")

	def test_layout_patch_is_idempotent(self):
		add_next_action_fields()
		first = {
			name: frappe.db.get_value("CRM Fields Layout", name, "layout")
			for name in ("CRM Lead-Side Panel", "CRM Lead-Data Fields", "CRM Deal-Side Panel")
			if frappe.db.exists("CRM Fields Layout", name)
		}
		add_next_action_fields()
		for name, layout in first.items():
			self.assertEqual(frappe.db.get_value("CRM Fields Layout", name, "layout"), layout)
			fields = json.dumps(json.loads(layout))
			for field in ("next_step", "next_action_date"):
				if frappe.get_meta(name.split("-")[0]).has_field(field) and not (
					name == "CRM Deal-Side Panel" and field == "next_step"
				):
					self.assertIn(f'"{field}"', fields)
