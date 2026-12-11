"""Overview activity metrics: SQL aggregation (on SQLite), bucketing, scope and validation.

The aggregate SQL is executed against an in-memory SQLite schema that mirrors the
columns used, so attribution, linking and bucketing are exercised without a site.
MariaDB-specific behaviour is covered by crm/performance/integration tests.
"""

import importlib.util
import json
import re
import sqlite3
import sys
import types
import unittest
from datetime import date, datetime
from pathlib import Path
from unittest.mock import Mock, patch

from crm.performance.overview import (
	_day,
	activity_metrics,
	bucket_keys,
	bucket_start,
	parse_range,
)

REP, OTHER, MANAGER = "rep@example.com", "other@example.com", "manager@example.com"

SCHEMA = """
CREATE TABLE `tabCommunication` (name TEXT, communication_type TEXT, communication_medium TEXT,
	sent_or_received TEXT, communication_date TEXT, reference_doctype TEXT, reference_name TEXT,
	sender TEXT, owner TEXT, subject TEXT);
CREATE TABLE `tabCommunication Link` (parent TEXT, parenttype TEXT, link_doctype TEXT, link_name TEXT, idx INT);
CREATE TABLE `tabCRM Lead` (name TEXT, lead_owner TEXT, owner TEXT, email TEXT, creation TEXT);
CREATE TABLE `tabCRM Deal` (name TEXT, deal_owner TEXT);
CREATE TABLE `tabCRM Call Log` (name TEXT, type TEXT, status TEXT, duration REAL, start_time TEXT,
	creation TEXT, caller TEXT, owner TEXT);
CREATE TABLE `tabVersion` (name TEXT, ref_doctype TEXT, docname TEXT, owner TEXT, creation TEXT, data TEXT);
CREATE TABLE `tabCRM Status Change Log` (parenttype TEXT, `from` TEXT, `to` TEXT, to_date TEXT, log_owner TEXT);
CREATE TABLE `tabCRM Lead Status` (name TEXT, type TEXT);
CREATE TABLE `tabCRM Deal Status` (name TEXT, type TEXT);
"""


def version(change):
	return json.dumps({"changed": [change]}, indent=1)


def make_db():
	db = sqlite3.connect(":memory:")
	db.row_factory = sqlite3.Row
	db.executescript(SCHEMA)
	rows = {
		"tabCRM Lead": [
			("L1", REP, MANAGER, "a@school.org", "2026-10-05 09:00:00"),  # created with email
			("L2", OTHER, OTHER, "", "2026-10-06 09:00:00"),  # no email
			("L3", REP, REP, "c@school.org", "2026-09-01 09:00:00"),  # email added later (Version)
			("L4", None, OTHER, "d@school.org", "2026-10-07 23:59:59"),  # no owner -> creator
			("L5", REP, REP, "e@school.org", "2026-11-01 00:00:00"),  # outside range
		],
		"tabCRM Deal": [("D1", OTHER)],
		"tabCommunication": [
			# sender maps to rep
			(
				"C1",
				"Communication",
				"Email",
				"Sent",
				"2026-10-05 10:00:00",
				"CRM Lead",
				"L1",
				"Rep <rep@example.com>",
				"Administrator",
			),
			# shared mailbox sender, credited to the CRM user who sent it
			(
				"C2",
				"Communication",
				"Email",
				"Sent",
				"2026-10-06 10:00:00",
				"CRM Deal",
				"D1",
				"sales@example.com",
				OTHER,
			),
			# linked by timeline only
			(
				"C3",
				"Communication",
				"Email",
				"Sent",
				"2026-10-12 10:00:00",
				None,
				None,
				"rep@example.com",
				REP,
			),
			# replies go to the record owner
			(
				"C4",
				"Communication",
				"Email",
				"Received",
				"2026-10-06 11:00:00",
				"CRM Lead",
				"L1",
				"a@school.org",
				"Administrator",
			),
			(
				"C5",
				"Communication",
				"Email",
				"Received",
				"2026-10-13 11:00:00",
				None,
				None,
				"x@school.org",
				"Administrator",
			),
			# not counted as replies: our own mail, bounces, out-of-office auto-replies
			*(
				(
					name,
					"Communication",
					"Email",
					"Received",
					"2026-10-07 11:00:00",
					"CRM Lead",
					"L1",
					sender,
					"Administrator",
					subject,
				)
				for name, sender, subject in (
					("R1", "Boss <manager@example.com>", "Re: intro"),
					("R2", "colleague@example.com", "Re: intro"),
					("R3", "mailer-daemon@googlemail.com", "Delivery Status Notification (Failure)"),
					("R4", "Postmaster <postmaster@school.org>", "Re: intro"),
					("R5", "a@school.org", "Automatic reply: Chemistry marking"),
					("R6", "a@school.org", "Out of Office: back Monday"),
					("R7", "a@school.org", "Undeliverable: intro"),
				)
			),
			# not counted: unlinked, comment, other medium, outside range
			(
				"C6",
				"Communication",
				"Email",
				"Sent",
				"2026-10-06 10:00:00",
				None,
				None,
				"rep@example.com",
				REP,
			),
			(
				"C7",
				"Comment",
				"Email",
				"Sent",
				"2026-10-06 10:00:00",
				"CRM Lead",
				"L1",
				"rep@example.com",
				REP,
			),
			(
				"C8",
				"Communication",
				"Phone",
				"Sent",
				"2026-10-06 10:00:00",
				"CRM Lead",
				"L1",
				"rep@example.com",
				REP,
			),
			(
				"C9",
				"Communication",
				"Email",
				"Sent",
				"2026-11-01 00:00:00",
				"CRM Lead",
				"L1",
				"rep@example.com",
				REP,
			),
		],
		"tabCommunication Link": [
			("C3", "Communication", "CRM Lead", "L1", 1),
			("C5", "Communication", "Contact", "someone", 1),
			("C5", "Communication", "CRM Deal", "D1", 2),
		],
		"tabCRM Call Log": [
			("K1", "Outgoing", "Completed", 120, "2026-10-05 10:00:00", "2026-10-05 10:00:00", REP, REP),
			("K2", "Outgoing", "No Answer", 0, "2026-10-05 11:00:00", "2026-10-05 11:00:00", REP, REP),
			("K3", "Outgoing", "Busy", 30, None, "2026-10-14 09:00:00", None, OTHER),
			("K4", "Incoming", "Completed", 300, "2026-10-05 12:00:00", "2026-10-05 12:00:00", None, REP),
			("K5", "Outgoing", "Completed", 60, "2026-09-30 23:59:59", "2026-09-30 23:59:59", REP, REP),
		],
		"tabVersion": [
			("V1", "CRM Lead", "L3", REP, "2026-10-08 09:00:00", version(["email", None, "c@school.org"])),
			("V2", "CRM Lead", "L3", REP, "2026-10-09 09:00:00", version(["email", "", "c2@school.org"])),
			(
				"V3",
				"CRM Lead",
				"L2",
				OTHER,
				"2026-10-08 09:00:00",
				version(["email", "old@x.org", "new@x.org"]),
			),
			("V4", "CRM Lead", "L1", REP, "2026-10-08 09:00:00", version(["email", "", "a@school.org"])),
			("V5", "CRM Lead", "L2", OTHER, "2026-10-08 09:00:00", version(["email_id", "", "x@x.org"])),
		],
		"tabCRM Status Change Log": [
			("CRM Lead", "New", "Contacted", "2026-10-05 10:00:00", REP),
			("CRM Lead", "Contacted", "Lost", "2026-10-06 10:00:00", REP),
			("CRM Deal", "Qualification", "Demo", "2026-10-13 10:00:00", OTHER),
			("CRM Lead", "New", "", None, REP),
			("CRM Lead", "New", "Contacted", "2026-11-02 10:00:00", REP),
		],
		"tabCRM Lead Status": [("New", "Open"), ("Contacted", "Ongoing"), ("Lost", "Lost")],
		"tabCRM Deal Status": [("Demo", "Ongoing"), ("Qualification", "Open")],
	}
	rows["tabCommunication"] = [row + (None,) * (10 - len(row)) for row in rows["tabCommunication"]]
	for table, values in rows.items():
		for value in values:
			db.execute(f"INSERT INTO `{table}` VALUES ({', '.join('?' * len(value))})", value)
	return db


def sqlite_runner(db, queries=None):
	def run(query, params):
		if queries is not None:
			queries.append(query)
		converted = re.sub(r"%\((\w+)\)s", r":\1", query)
		return [dict(row) for row in db.execute(converted, params)]

	return run


START, END = date(2026, 10, 1), date(2026, 10, 31)


class MetricTests(unittest.TestCase):
	def setUp(self):
		self.db = make_db()
		self.queries = []

	def metrics(self, users=(REP, OTHER), granularity="week", **kwargs):
		return activity_metrics(
			sqlite_runner(self.db, self.queries), list(users), START, END, granularity, **kwargs
		)

	def test_totals_follow_metric_definitions(self):
		result = self.metrics(include_reps=True)
		self.assertEqual(
			result["totals"],
			{
				"emails_sent": 3,  # C1 rep, C2 other, C3 rep (timeline link)
				"replies_received": 2,  # C4 -> L1 owner rep, C5 -> D1 owner other
				"lead_emails_added": 3,  # L1 + L4 at creation, L3 by Version (once)
				"calls_made": 3,
				"calls_connected": 2,  # K1 completed, K3 has duration
				"talk_time": 150,
				"leads_moved_forward": 2,  # Lost excluded
			},
		)
		reps = {row["user"]: row for row in result["by_rep"]}
		self.assertEqual(reps[REP]["emails_sent"], 2)
		self.assertEqual(reps[OTHER]["emails_sent"], 1)
		self.assertEqual(reps[OTHER]["lead_emails_added"], 1)
		self.assertEqual(reps[REP]["talk_time"], 120)
		self.assertEqual(reps[OTHER]["leads_moved_forward"], 1)

	def test_rolling_window_starts_at_since(self):
		since = datetime(2026, 10, 6, 10, 30)
		result = self.metrics(since=since, include_reps=True)
		self.assertEqual(result["since"], "2026-10-06 10:30:00")
		# C1 (Oct 5) and C2 (Oct 6 10:00) fall before the window; C3 is inside.
		self.assertEqual(result["totals"]["emails_sent"], 1)
		self.assertEqual(result["totals"]["replies_received"], 2)  # C4 11:00, C5
		self.assertEqual(result["totals"]["calls_made"], 1)  # K3 only

	def test_reply_filter(self):
		from crm.performance.overview import is_lead_reply

		internal = {"example.com"}
		self.assertTrue(is_lead_reply("Mr Head <head@school.org>", "RE: Economics marking", internal))
		self.assertTrue(is_lead_reply("head@school.org", None, internal))
		for sender, subject in (
			("rep@example.com", "Re: x"),
			("MAILER-DAEMON@googlemail.com", "x"),
			("head@school.org", "Automatic reply: x"),
			("head@school.org", "  out of office"),
			("", "Re: x"),
			(None, None),
		):
			self.assertFalse(is_lead_reply(sender, subject, internal), (sender, subject))

	def test_webmail_user_does_not_hide_webmail_customers(self):
		from crm.performance.overview import internal_domains_for, is_lead_reply

		users = {"rep@example.com": REP, "contractor@gmail.com": "contractor"}
		internal = internal_domains_for(users)
		self.assertEqual(internal, {"example.com"})
		self.assertTrue(is_lead_reply("teacher@gmail.com", "Re: marking", internal, users))
		self.assertFalse(is_lead_reply("Contractor@Gmail.com", "Re: marking", internal, users))

	def test_scope_limits_counts_to_selected_users(self):
		result = self.metrics(users=(REP,))
		self.assertNotIn("by_rep", result)
		self.assertEqual(result["totals"]["emails_sent"], 2)
		self.assertEqual(result["totals"]["replies_received"], 1)
		self.assertEqual(result["totals"]["calls_made"], 2)
		self.assertEqual(result["totals"]["leads_moved_forward"], 1)

	def test_out_of_scope_sender_is_not_credited_to_owner(self):
		self.db.execute(
			"INSERT INTO `tabCommunication` VALUES ('C10', 'Communication', 'Email', 'Sent', "
			"'2026-10-05 10:00:00', 'CRM Lead', 'L1', 'manager@example.com', ?, NULL)",
			(REP,),
		)
		result = self.metrics(users=(REP,), user_emails={"manager@example.com": MANAGER})
		self.assertEqual(result["totals"]["emails_sent"], 2)

	def test_weekly_buckets_are_monday_start_and_include_empty_weeks(self):
		result = self.metrics()
		self.assertEqual(
			[row["bucket"] for row in result["buckets"]],
			["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26"],
		)
		by_bucket = {row["bucket"]: row for row in result["buckets"]}
		self.assertEqual(by_bucket["2026-10-05"]["emails_sent"], 2)
		self.assertEqual(by_bucket["2026-10-12"]["emails_sent"], 1)
		# K5 on Sep 30 is before the range even though its week overlaps it.
		self.assertEqual(by_bucket["2026-09-28"]["calls_made"], 0)
		self.assertEqual(
			by_bucket["2026-10-19"], {"bucket": "2026-10-19", **dict.fromkeys(result["metrics"], 0)}
		)

	def test_daily_and_monthly_buckets(self):
		daily = self.metrics(granularity="day")
		self.assertEqual(len(daily["buckets"]), 31)
		day = {row["bucket"]: row for row in daily["buckets"]}
		self.assertEqual(day["2026-10-05"]["calls_made"], 2)
		self.assertEqual(day["2026-10-07"]["lead_emails_added"], 1)  # 23:59:59 stays on its site day
		monthly = self.metrics(granularity="month")
		self.assertEqual([row["bucket"] for row in monthly["buckets"]], ["2026-10-01"])
		self.assertEqual(monthly["buckets"][0]["calls_made"], 3)

	def test_queries_are_parameterized_aggregates(self):
		self.metrics()
		for query in self.queries:
			self.assertNotIn(REP, query)
			self.assertNotIn("2026-10", query)
		self.assertTrue(all("GROUP BY" in q or "tabVersion" in q or "name IN" in q for q in self.queries))

	def test_no_users_means_no_queries(self):
		result = self.metrics(users=())
		self.assertEqual(self.queries, [])
		self.assertEqual(result["totals"]["emails_sent"], 0)


class RangeTests(unittest.TestCase):
	def test_validation(self):
		self.assertEqual(parse_range("2026-10-01", "2026-10-31", "week")[2], "week")
		for args in (
			("2026-10-01", "2026-10-31", "year"),
			("2026-10-31", "2026-10-01", "day"),
			("2026/10/01", "2026-10-31", "day"),
			(None, "2026-10-31", "day"),
			("2024-01-01", "2026-01-02", "month"),
		):
			with self.assertRaises(ValueError, msg=args):
				parse_range(*args)
		self.assertEqual(parse_range("2024-01-01", "2025-12-31", "month")[0], date(2024, 1, 1))

	def test_bucket_helpers(self):
		self.assertEqual(bucket_start("2026-10-11", "week"), date(2026, 10, 5))
		self.assertEqual(bucket_start(date(2026, 12, 31), "month"), date(2026, 12, 1))
		self.assertEqual(
			bucket_keys(date(2026, 11, 15), date(2027, 2, 1), "month"),
			[date(2026, 11, 1), date(2026, 12, 1), date(2027, 1, 1), date(2027, 2, 1)],
		)


# --- Endpoint scope (fake frappe, as in test_api.py) ---
fake = types.ModuleType("frappe")
fake.whitelist = lambda **kwargs: lambda function: function
fake.PermissionError = PermissionError
fake.ValidationError = ValueError
fake.AuthenticationError = PermissionError
fake._ = lambda value: value
fake.session = types.SimpleNamespace(user=REP)
fake.get_roles = Mock()
fake.get_all = Mock()
fake.db = Mock()
fake.throw = lambda message, error=ValueError: (_ for _ in ()).throw(error(message))
fake.utils = types.SimpleNamespace(
	nowdate=lambda: "2026-10-07",
	get_system_timezone=lambda: "Asia/Karachi",
	now_datetime=Mock(return_value=datetime(2026, 10, 7, 9, 0)),
)
with patch.dict(sys.modules, {"frappe": fake}):
	spec = importlib.util.spec_from_file_location(
		"performance_api_overview", Path(__file__).parents[2] / "api/performance.py"
	)
	api = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(api)


class DayTests(unittest.TestCase):
	def test_datetime_rows_become_plain_dates(self):
		day = _day(datetime(2026, 12, 9, 14, 30))
		self.assertIs(type(day), date)
		self.assertEqual(day, date(2026, 12, 9))
		self.assertTrue(date(2026, 12, 1) <= day <= date(2026, 12, 10))

	def test_dates_and_strings(self):
		self.assertEqual(_day(date(2026, 12, 9)), date(2026, 12, 9))
		self.assertEqual(_day("2026-12-09 08:00:00"), date(2026, 12, 9))
		self.assertIsNone(_day(None))


class EndpointScopeTests(unittest.TestCase):
	def setUp(self):
		self.db = make_db()
		roles = {REP: ["Sales User"], OTHER: ["Sales User"], MANAGER: ["Sales Manager"]}
		fake.get_roles.side_effect = lambda user=None: roles.get(user or fake.session.user, [])
		fake.db.get_value.return_value = 1
		fake.db.sql = lambda query, params, as_dict=True: sqlite_runner(self.db)(query, params)

		def get_all(doctype, filters=None, fields=None, **kwargs):
			if doctype == "Has Role":
				return [{"parent": user} for user in roles] if not kwargs.get("start") else []
			if doctype == "User" and fields == ["name", "email"]:
				return [{"name": user, "email": user} for user in roles]
			names = sorted(roles)
			if isinstance(filters, dict) and "name" in filters:
				names = [name for name in names if name in filters["name"][1]]
			return (
				[]
				if kwargs.get("start")
				else [{"name": name, "full_name": name.split("@")[0]} for name in names]
			)

		fake.get_all.side_effect = get_all

	def call(self, user, **kwargs):
		fake.session.user = user
		with patch.object(api, "frappe", fake):
			return api.get_activity_metrics(
				kwargs.pop("from_date", "2026-10-01"), kwargs.pop("to_date", "2026-10-31"), **kwargs
			)

	def test_rep_sees_only_self_and_no_rep_table(self):
		result = self.call(REP)
		self.assertEqual(result["salesperson"], REP)
		self.assertNotIn("by_rep", result)
		self.assertEqual(result["totals"]["calls_made"], 2)
		for other in (OTHER, "all", MANAGER):
			with self.assertRaises(PermissionError, msg=other):
				self.call(REP, salesperson=other)
		self.assertEqual(self.call(REP, salesperson=REP)["totals"]["calls_made"], 2)

	def test_manager_sees_everyone_and_per_rep_rows(self):
		result = self.call(MANAGER)
		self.assertEqual(result["salesperson"], "all")
		self.assertEqual({row["user"] for row in result["by_rep"]}, {REP, OTHER, MANAGER})
		self.assertEqual(result["totals"]["calls_made"], 3)
		self.assertEqual(next(r for r in result["by_rep"] if r["user"] == REP)["full_name"], "rep")
		single = self.call(MANAGER, salesperson=OTHER)
		self.assertEqual(single["salesperson"], OTHER)
		self.assertEqual(single["totals"]["calls_made"], 1)
		self.assertEqual([row["user"] for row in single["by_rep"]], [OTHER])

	def test_invalid_input_is_rejected(self):
		for kwargs in (
			{"granularity": "hour"},
			{"from_date": "2026-11-01"},
			{"from_date": "2020-01-01"},
			{"from_date": "not-a-date"},
		):
			with self.assertRaises(ValueError, msg=kwargs):
				self.call(MANAGER, **kwargs)
		with self.assertRaises(ValueError):
			self.call(MANAGER, salesperson="team")

	def test_rolling_hours(self):
		fake.utils.now_datetime.return_value = datetime(2026, 10, 7, 9, 15, 30, 123)
		result = self.call(MANAGER, hours=24, from_date=None, to_date=None)
		self.assertEqual((result["from_date"], result["to_date"]), ("2026-10-06", "2026-10-07"))
		self.assertEqual(result["since"], "2026-10-06 09:15:30")
		self.assertEqual(result["totals"]["emails_sent"], 1)  # C2 at 10:00 on Oct 6
		self.assertEqual(
			self.call(MANAGER, hours="72", from_date=None, to_date=None)["from_date"], "2026-10-04"
		)
		for hours in (1, 48, "x"):
			with self.assertRaises(ValueError, msg=hours):
				self.call(MANAGER, hours=hours)

	def test_guest_and_non_crm_users_are_refused(self):
		with self.assertRaises(PermissionError):
			self.call("Guest")
		with self.assertRaises(PermissionError):
			self.call("stranger@example.com")


if __name__ == "__main__":
	unittest.main()
