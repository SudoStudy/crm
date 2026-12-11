"""Aggregate sales-activity counts for the Overview page.

``activity_metrics(sql, users, start, end, granularity)`` returns per-bucket,
per-user counts for an explicit, already-authorized list of User names. Callers
(``crm.api.performance.get_activity_metrics``) own identity and scope checks.

All counts come from GROUP BY queries over day + actor; only the cheap Version
"email added" check reads row data, and it is pre-filtered in SQL. Frappe stores
naive timestamps in the site (system) timezone, so ``DATE(column)`` is already the
site-calendar day and buckets need no conversion.

Metric definitions (also shown as tooltips in the UI):

- emails_sent: Communication, medium Email, Sent, linked to a CRM Lead/Deal by
  reference or timeline link; attributed to the User whose email is the sender,
  falling back to the record owner (the user who sent it from the CRM).
- replies_received: the same, but Received and from the outside world: not from a
  CRM user or their email domain, not a bounce, not an out-of-office auto-reply.
  Attributed to the owner of the linked lead/deal (lead_owner / deal_owner).
- lead_emails_added: CRM Leads created in the period with an email (credited to
  lead_owner, else creator) plus leads whose email went from empty to set in the
  period per Version history (credited to whoever made the change). Each lead
  counts at most once per range.
- calls_made / calls_connected / talk_time: Outgoing CRM Call Logs by caller
  (else creator); connected = status Completed or duration > 0; talk time = sum
  of duration in seconds. Dated by start_time, else creation.
- leads_moved_forward: CRM Status Change Log transitions on CRM Lead/Deal dated
  by when the new status was entered, credited to who changed it, excluding moves
  into a Lost-type status.
"""

import json
from datetime import date, datetime, timedelta
from email.utils import parseaddr

GRANULARITIES = ("day", "week", "month")
MAX_RANGE_DAYS = 731
ROLLING_HOURS = (24, 72)
METRICS = (
	"emails_sent",
	"replies_received",
	"lead_emails_added",
	"calls_made",
	"calls_connected",
	"talk_time",
	"leads_moved_forward",
)
CRM_PARENTS = ("CRM Lead", "CRM Deal")


def parse_range(from_date, to_date, granularity):
	"""Validate user input; returns (start date, end date inclusive, granularity)."""
	if granularity not in GRANULARITIES:
		raise ValueError("Granularity must be day, week or month")
	try:
		start = date.fromisoformat(str(from_date)[:10])
		end = date.fromisoformat(str(to_date)[:10])
	except (TypeError, ValueError):
		raise ValueError("Dates must be YYYY-MM-DD") from None
	if start > end:
		raise ValueError("From date must be on or before to date")
	if (end - start).days + 1 > MAX_RANGE_DAYS:
		raise ValueError("Choose a range of two years or less")
	return start, end, granularity


def bucket_start(day, granularity):
	"""Monday-start ISO weeks; calendar months; days as-is."""
	if isinstance(day, str):
		day = date.fromisoformat(day[:10])
	if granularity == "week":
		return day - timedelta(days=day.weekday())
	if granularity == "month":
		return day.replace(day=1)
	return day


def bucket_keys(start, end, granularity):
	"""Every bucket that overlaps [start, end], oldest first, so charts show zeros."""
	keys, cursor = [], bucket_start(start, granularity)
	while cursor <= end:
		keys.append(cursor)
		if granularity == "day":
			cursor += timedelta(days=1)
		elif granularity == "week":
			cursor += timedelta(days=7)
		else:
			cursor = (cursor.replace(day=28) + timedelta(days=4)).replace(day=1)
	return keys


def _empty():
	return dict.fromkeys(METRICS, 0)


def _day(value):
	if value is None:
		return None
	# MariaDB returns datetime for some columns; datetime is a date subclass but can't be compared to one.
	if isinstance(value, datetime):
		return value.date()
	if isinstance(value, date):
		return value
	return date.fromisoformat(str(value)[:10])


def _bounds(start, end, since=None):
	# Naive site-local wall time, matching how Frappe stores datetimes. ``since`` (a
	# naive site-local datetime) narrows the start for rolling "last N hours" ranges.
	return {
		"start": since.isoformat(sep=" ", timespec="seconds") if since else f"{start.isoformat()} 00:00:00",
		"end": f"{(end + timedelta(days=1)).isoformat()} 00:00:00",
	}


BOUNCE_SENDERS = ("mailer-daemon", "postmaster")
BOUNCE_SUBJECTS = (
	"delivery status notification",
	"undeliverable",
	"undelivered mail",
	"mail delivery failed",
	"returned mail",
	"delivery failure",
)
AUTO_REPLY_SUBJECTS = (
	"automatic reply",
	"auto-reply",
	"autoreply",
	"auto:",
	"out of office",
	"out of the office",
)


# A CRM user on one of these must not make every customer using it look internal.
WEBMAIL_DOMAINS = frozenset(
	(
		"gmail.com",
		"googlemail.com",
		"outlook.com",
		"hotmail.com",
		"live.com",
		"msn.com",
		"yahoo.com",
		"icloud.com",
		"me.com",
		"aol.com",
		"proton.me",
		"protonmail.com",
	)
)


def internal_domains_for(addresses):
	return {
		address.partition("@")[2]
		for address in addresses
		if "@" in address and address.partition("@")[2] not in WEBMAIL_DOMAINS
	}


def is_lead_reply(sender, subject, internal_domains, internal_addresses=()):
	"""A received email that a person outside the company actually wrote."""
	address = parseaddr(str(sender or ""))[1].lower()
	local, _, domain = address.partition("@")
	if not domain or domain in internal_domains or address in internal_addresses or local in BOUNCE_SENDERS:
		return False
	subject = str(subject or "").strip().lower()
	return not subject.startswith(BOUNCE_SUBJECTS + AUTO_REPLY_SUBJECTS)


def _in(prefix, values):
	"""Named placeholders for an IN list; returns (sql fragment, params)."""
	params = {f"{prefix}{index}": value for index, value in enumerate(values)}
	return ", ".join(f"%({key})s" for key in params), params


EMAIL_SQL = """
SELECT DATE(c.communication_date) AS day, c.sent_or_received AS direction,
	c.sender AS sender, c.owner AS owner, c.subject AS subject,
	COALESCE(l.lead_owner, d.deal_owner, (
		SELECT COALESCE(l2.lead_owner, d2.deal_owner)
		FROM `tabCommunication Link` cl
		LEFT JOIN `tabCRM Lead` l2 ON cl.link_doctype = 'CRM Lead' AND l2.name = cl.link_name
		LEFT JOIN `tabCRM Deal` d2 ON cl.link_doctype = 'CRM Deal' AND d2.name = cl.link_name
		WHERE cl.parent = c.name AND cl.parenttype = 'Communication'
			AND cl.link_doctype IN ('CRM Lead', 'CRM Deal')
			AND COALESCE(l2.lead_owner, d2.deal_owner) IS NOT NULL
		ORDER BY cl.idx LIMIT 1
	)) AS record_owner,
	COUNT(*) AS total
FROM `tabCommunication` c
LEFT JOIN `tabCRM Lead` l ON c.reference_doctype = 'CRM Lead' AND l.name = c.reference_name
LEFT JOIN `tabCRM Deal` d ON c.reference_doctype = 'CRM Deal' AND d.name = c.reference_name
WHERE c.communication_type = 'Communication'
	AND c.communication_medium = 'Email'
	AND c.sent_or_received IN ('Sent', 'Received')
	AND c.communication_date >= %(start)s AND c.communication_date < %(end)s
	AND (
		c.reference_doctype IN ('CRM Lead', 'CRM Deal')
		OR EXISTS (
			SELECT 1 FROM `tabCommunication Link` cx
			WHERE cx.parent = c.name AND cx.parenttype = 'Communication'
				AND cx.link_doctype IN ('CRM Lead', 'CRM Deal')
		)
	)
GROUP BY DATE(c.communication_date), c.sent_or_received, c.sender, c.owner, c.subject, record_owner
"""

CALL_SQL = """
SELECT DATE(COALESCE(start_time, creation)) AS day, COALESCE(caller, owner) AS actor,
	COUNT(*) AS calls_made,
	SUM(CASE WHEN status = 'Completed' OR COALESCE(duration, 0) > 0 THEN 1 ELSE 0 END) AS calls_connected,
	SUM(COALESCE(duration, 0)) AS talk_time
FROM `tabCRM Call Log`
WHERE type = 'Outgoing'
	AND (
		(start_time >= %(start)s AND start_time < %(end)s)
		OR (start_time IS NULL AND creation >= %(start)s AND creation < %(end)s)
	)
	AND COALESCE(caller, owner) IN ({users})
GROUP BY DATE(COALESCE(start_time, creation)), COALESCE(caller, owner)
"""

LEAD_EMAIL_SQL = """
SELECT DATE(creation) AS day, COALESCE(NULLIF(lead_owner, ''), owner) AS actor, COUNT(*) AS total
FROM `tabCRM Lead`
WHERE creation >= %(start)s AND creation < %(end)s
	AND COALESCE(email, '') != ''
	AND COALESCE(NULLIF(lead_owner, ''), owner) IN ({users})
GROUP BY DATE(creation), COALESCE(NULLIF(lead_owner, ''), owner)
"""

# LIKE is a cheap pre-filter; the JSON is parsed below for an empty→set change.
EMAIL_VERSION_SQL = """
SELECT v.docname AS lead, v.owner AS actor, v.creation AS created, v.data AS data
FROM `tabVersion` v
WHERE v.ref_doctype = 'CRM Lead'
	AND v.creation >= %(start)s AND v.creation < %(end)s
	AND v.owner IN ({users})
	AND v.data LIKE %(email_pattern)s
ORDER BY v.creation, v.name
"""

CREATED_WITH_EMAIL_SQL = """
SELECT name FROM `tabCRM Lead`
WHERE name IN ({leads}) AND creation >= %(start)s AND creation < %(end)s AND COALESCE(email, '') != ''
"""

STATUS_SQL = """
SELECT DATE(s.to_date) AS day, s.log_owner AS actor, COUNT(*) AS total
FROM `tabCRM Status Change Log` s
LEFT JOIN `tabCRM Lead Status` ls ON s.parenttype = 'CRM Lead' AND ls.name = s.`to`
LEFT JOIN `tabCRM Deal Status` ds ON s.parenttype = 'CRM Deal' AND ds.name = s.`to`
WHERE s.parenttype IN ('CRM Lead', 'CRM Deal')
	AND COALESCE(s.`to`, '') != ''
	AND COALESCE(s.`from`, '') != s.`to`
	AND s.to_date >= %(start)s AND s.to_date < %(end)s
	AND s.log_owner IN ({users})
	AND COALESCE(ls.type, ds.type, '') != 'Lost'
GROUP BY DATE(s.to_date), s.log_owner
"""


def _email_added(data):
	try:
		changed = json.loads(data or "{}").get("changed")
	except (TypeError, ValueError, AttributeError):
		return False
	if not isinstance(changed, list):
		return False
	return any(
		isinstance(change, list | tuple)
		and len(change) == 3
		and change[0] == "email"
		and not (change[1] or "").strip()
		and str(change[2] or "").strip()
		for change in changed
	)


def collect(sql, users, start, end, user_emails=None, since=None):
	"""Yield (day, user, metric, amount) for scoped users; ``sql(query, params)`` -> dict rows."""
	users = sorted(set(users))
	if not users:
		return
	scoped = set(users)
	params = _bounds(start, end, since)
	user_sql, user_params = _in("user", users)
	params_users = {**params, **user_params}
	emails = {email.strip().lower(): user for email, user in (user_emails or {}).items() if email}
	emails.update({user.lower(): user for user in users if "@" in user})
	internal_domains = internal_domains_for(emails)

	for row in sql(EMAIL_SQL, params):
		if row.get("direction") == "Sent":
			address = parseaddr(str(row.get("sender") or ""))[1].lower()
			actor = emails.get(address) or row.get("owner")
			metric = "emails_sent"
		elif is_lead_reply(row.get("sender"), row.get("subject"), internal_domains, emails):
			actor, metric = row.get("record_owner"), "replies_received"
		else:
			continue
		if actor in scoped:
			yield _day(row["day"]), actor, metric, int(row.get("total") or 0)

	for row in sql(CALL_SQL.format(users=user_sql), params_users):
		for metric in ("calls_made", "calls_connected", "talk_time"):
			yield _day(row["day"]), row["actor"], metric, int(float(row.get(metric) or 0))

	for row in sql(LEAD_EMAIL_SQL.format(users=user_sql), params_users):
		yield _day(row["day"]), row["actor"], "lead_emails_added", int(row.get("total") or 0)

	added = {}
	for row in sql(EMAIL_VERSION_SQL.format(users=user_sql), {**params_users, "email_pattern": '%"email"%'}):
		if row.get("lead") not in added and _email_added(row.get("data")):
			added[row["lead"]] = (_day(row["created"]), row["actor"])
	if added:
		lead_sql, lead_params = _in("lead", sorted(added))
		for row in sql(CREATED_WITH_EMAIL_SQL.format(leads=lead_sql), {**params, **lead_params}):
			# Already counted at creation in this range.
			added.pop(row["name"], None)
		for day, actor in added.values():
			yield day, actor, "lead_emails_added", 1

	for row in sql(STATUS_SQL.format(users=user_sql), params_users):
		yield _day(row["day"]), row["actor"], "leads_moved_forward", int(row.get("total") or 0)


def activity_metrics(sql, users, start, end, granularity, user_emails=None, include_reps=False, since=None):
	keys = bucket_keys(start, end, granularity)
	buckets = {key: _empty() for key in keys}
	reps = {user: _empty() for user in users}
	totals = _empty()
	for day, user, metric, amount in collect(sql, users, start, end, user_emails, since):
		if day is None or not start <= day <= end or user not in reps:
			continue
		buckets[bucket_start(day, granularity)][metric] += amount
		reps[user][metric] += amount
		totals[metric] += amount
	result = {
		"from_date": start.isoformat(),
		"to_date": end.isoformat(),
		"granularity": granularity,
		"since": since.isoformat(sep=" ", timespec="seconds") if since else None,
		"metrics": list(METRICS),
		"buckets": [{"bucket": key.isoformat(), **buckets[key]} for key in keys],
		"totals": totals,
	}
	if include_reps:
		result["by_rep"] = [{"user": user, **values} for user, values in reps.items()]
	return result
