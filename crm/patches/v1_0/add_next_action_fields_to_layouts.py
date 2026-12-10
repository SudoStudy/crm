"""Show the next_step / next_action_date custom fields in lead and deal layouts.

Idempotent and additive: a field is inserted only if the doctype has it and the
layout does not already contain it anywhere; nothing else in the layout changes.
Layouts may be a list of tabs ({"sections": [...]}) or, in older sites, a plain
list of sections; columns hold fields as fieldname strings (or dicts).
"""

import json

import frappe

# layout name -> fields to ensure, in order
TARGETS = {
	"CRM Lead-Side Panel": ("next_step", "next_action_date"),
	"CRM Lead-Data Fields": ("next_step", "next_action_date"),
	"CRM Deal-Side Panel": ("next_action_date",),
}
# Preferred neighbour to insert after (first one present wins).
ANCHORS = {
	"next_step": ("status", "lead_owner", "deal_owner"),
	"next_action_date": ("next_step", "status", "lead_owner", "deal_owner"),
}


def _fieldname(field):
	return (field.get("fieldname") or field.get("name")) if isinstance(field, dict) else field


def _sections(layout):
	if any(isinstance(item, dict) and "sections" in item for item in layout):
		return [section for tab in layout for section in tab.get("sections") or []]
	return layout


def _columns(layout, visible_only=False):
	return [
		column
		for section in _sections(layout)
		if isinstance(section, dict) and not (visible_only and section.get("hidden"))
		for column in section.get("columns") or []
		if isinstance(column, dict)
	]


def add_fields(layout, fields):
	"""Pure: returns (layout, added fieldnames). ``layout`` is mutated in place."""
	existing = {_fieldname(field) for column in _columns(layout) for field in column.get("fields") or []}
	columns = _columns(layout, visible_only=True)
	if not columns:
		return layout, []
	added = []
	for fieldname in fields:
		if fieldname in existing:
			continue
		target, position = None, None
		for anchor in ANCHORS.get(fieldname, ()):
			for column in columns:
				names = [_fieldname(field) for field in column.get("fields") or []]
				if anchor in names:
					target, position = column, names.index(anchor) + 1
					break
			if target is not None:
				break
		if target is None:
			# No anchor: end of the first visible column.
			target = columns[0]
			position = len(target.get("fields") or [])
		target.setdefault("fields", []).insert(position, fieldname)
		existing.add(fieldname)
		added.append(fieldname)
	return layout, added


def execute():
	for name, fields in TARGETS.items():
		if not frappe.db.exists("CRM Fields Layout", name):
			continue
		doctype = name.split("-", 1)[0]
		meta = frappe.get_meta(doctype)
		available = tuple(field for field in fields if meta.has_field(field))
		if not available:
			continue
		raw = frappe.db.get_value("CRM Fields Layout", name, "layout")
		try:
			layout = json.loads(raw) if raw else []
		except (TypeError, ValueError):
			continue
		if not isinstance(layout, list):
			continue
		layout, added = add_fields(layout, available)
		if added:
			frappe.db.set_value("CRM Fields Layout", name, "layout", json.dumps(layout))
