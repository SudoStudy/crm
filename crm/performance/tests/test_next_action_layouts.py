"""Additive, idempotent next_step / next_action_date layout patch (no site needed)."""

import json
import sys
import types
import unittest
from unittest.mock import patch

with patch.dict(sys.modules, {"frappe": types.ModuleType("frappe")}):
	from crm.patches.v1_0 import add_next_action_fields_to_layouts as migration

LEAD_SIDE = [
	{
		"name": "tab_x",
		"sections": [
			{
				"label": "Details",
				"name": "details_section",
				"opened": True,
				"columns": [
					{
						"name": "column_kl92",
						"fields": ["organization", "website", "territory", "source", "lead_owner"],
					}
				],
			},
			{
				"label": "Person",
				"name": "person_section",
				"opened": True,
				"columns": [{"name": "column_XmW2", "fields": ["first_name", "email"]}],
			},
		],
	}
]
LEAD_DATA = [
	{
		"name": "tab_y",
		"sections": [
			{"name": "hidden_section", "hidden": 1, "columns": [{"name": "h", "fields": ["salutation"]}]},
			{
				"label": "Details",
				"name": "details_section",
				"columns": [
					{"name": "column_ZgLG", "fields": ["organization", "industry", "lead_owner"]},
					{"name": "column_TbYq", "fields": ["website", "job_title"]},
				],
			},
		],
	}
]
DEAL_SIDE = [
	{
		"name": "tab_z",
		"sections": [
			{"label": "Contacts", "name": "contacts_section", "editable": False, "contacts": []},
			{
				"label": "Organization Details",
				"name": "organization_section",
				"columns": [
					{
						"name": "column_na2Q",
						"fields": ["organization", "probability", "next_step", "deal_owner"],
					}
				],
			},
		],
	}
]


class FakeDB:
	def __init__(self, layouts):
		self.layouts = {name: json.dumps(layout) for name, layout in layouts.items()}
		self.writes = []

	def exists(self, doctype, name):
		return name in self.layouts

	def get_value(self, doctype, name, field):
		return self.layouts[name]

	def set_value(self, doctype, name, field, value):
		self.writes.append(name)
		self.layouts[name] = value


def fake_frappe(db, fields=("next_step", "next_action_date")):
	meta = types.SimpleNamespace(has_field=lambda field: field in fields)
	return types.SimpleNamespace(db=db, get_meta=lambda doctype: meta)


def fieldnames(layout_json):
	return [
		[field for column in section.get("columns") or [] for field in column.get("fields") or []]
		for tab in json.loads(layout_json)
		for section in tab["sections"]
	]


class NextActionLayoutTests(unittest.TestCase):
	def run_patch(self, db, **kwargs):
		with patch.object(migration, "frappe", fake_frappe(db, **kwargs)):
			migration.execute()

	def test_inserts_fields_near_owner_and_after_next_step_then_is_idempotent(self):
		db = FakeDB(
			{
				"CRM Lead-Side Panel": LEAD_SIDE,
				"CRM Lead-Data Fields": LEAD_DATA,
				"CRM Deal-Side Panel": DEAL_SIDE,
			}
		)
		self.run_patch(db)
		self.assertEqual(
			fieldnames(db.layouts["CRM Lead-Side Panel"])[0],
			["organization", "website", "territory", "source", "lead_owner", "next_step", "next_action_date"],
		)
		self.assertEqual(fieldnames(db.layouts["CRM Lead-Side Panel"])[1], ["first_name", "email"])
		self.assertEqual(
			fieldnames(db.layouts["CRM Lead-Data Fields"])[1],
			[
				"organization",
				"industry",
				"lead_owner",
				"next_step",
				"next_action_date",
				"website",
				"job_title",
			],
		)
		self.assertEqual(fieldnames(db.layouts["CRM Lead-Data Fields"])[0], ["salutation"])
		self.assertEqual(
			fieldnames(db.layouts["CRM Deal-Side Panel"])[1],
			["organization", "probability", "next_step", "next_action_date", "deal_owner"],
		)
		# Non-field section properties survive untouched.
		deal = json.loads(db.layouts["CRM Deal-Side Panel"])[0]["sections"][0]
		self.assertEqual(deal, DEAL_SIDE[0]["sections"][0])
		snapshot, writes = dict(db.layouts), len(db.writes)
		self.run_patch(db)
		self.assertEqual(db.layouts, snapshot)
		self.assertEqual(len(db.writes), writes)

	def test_skips_missing_fields_layouts_and_existing_placements(self):
		existing = json.loads(json.dumps(LEAD_SIDE))
		existing[0]["sections"][1]["columns"][0]["fields"].append({"fieldname": "next_step"})
		db = FakeDB({"CRM Lead-Side Panel": existing})
		self.run_patch(db, fields=("next_action_date",))
		lead = fieldnames(db.layouts["CRM Lead-Side Panel"])
		self.assertEqual(lead[0][-1], "lead_owner")
		self.assertEqual(lead[1][-1], "next_action_date")  # after the existing next_step
		db = FakeDB({"CRM Lead-Side Panel": LEAD_SIDE})
		self.run_patch(db, fields=())
		self.assertEqual(db.writes, [])

	def test_handles_legacy_section_lists_without_anchor(self):
		layout = [{"name": "s", "columns": [{"name": "c", "fields": ["organization"]}]}]
		result, added = migration.add_fields(layout, ("next_step", "next_action_date"))
		self.assertEqual(added, ["next_step", "next_action_date"])
		self.assertEqual(result[0]["columns"][0]["fields"], ["organization", "next_step", "next_action_date"])
		self.assertEqual(migration.add_fields([], ("next_step",)), ([], []))


if __name__ == "__main__":
	unittest.main()
