# Copyright (c) 2026, SudoStudy and contributors
# For license information, please see license.txt

from urllib.parse import urlparse

import frappe
from frappe import _
from frappe.model.document import Document


class CRMAICallingSettings(Document):
	def validate(self):
		self.service_url = (self.service_url or "").strip().rstrip("/")
		if not self.service_url:
			return
		url = urlparse(self.service_url)
		# The service secret travels with every request, so plain HTTP is never acceptable.
		if url.scheme != "https" or not url.hostname or url.path or url.query or url.username:
			frappe.throw(_("Calling Service URL must be an HTTPS address without a path."))
