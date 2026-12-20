import frappe
import phonenumbers
from frappe import _
from frappe.utils.password import get_decrypted_password
from twilio.jwt.access_token import AccessToken
from twilio.jwt.access_token.grants import VoiceGrant
from twilio.rest import Client as TwilioClient
from twilio.twiml.voice_response import Dial, VoiceResponse

from crm.integrations.api import get_record_owner

from .utils import get_public_url, merge_dicts

RING_TIMEOUT_SECONDS = 25
# When the lead owner's or region's round is followed by a ring-everyone round, keep the
# caller's total wait before voicemail reasonable.
FIRST_ROUND_TIMEOUT_SECONDS = 20

# CRM Telephony Agent.incoming_region -> ISO country codes of callers it covers.
CALLER_REGIONS = {
	"US & Canada": {"US", "CA"},
	"Europe": {
		"AD",
		"AL",
		"AT",
		"AX",
		"BA",
		"BE",
		"BG",
		"BY",
		"CH",
		"CY",
		"CZ",
		"DE",
		"DK",
		"EE",
		"ES",
		"FI",
		"FO",
		"FR",
		"GB",
		"GG",
		"GI",
		"GR",
		"HR",
		"HU",
		"IE",
		"IM",
		"IS",
		"IT",
		"JE",
		"LI",
		"LT",
		"LU",
		"LV",
		"MC",
		"MD",
		"ME",
		"MK",
		"MT",
		"NL",
		"NO",
		"PL",
		"PT",
		"RO",
		"RS",
		"SE",
		"SI",
		"SJ",
		"SK",
		"SM",
		"UA",
		"VA",
		"XK",
	},
}
VOICEMAIL_MAX_SECONDS = 120
VOICEMAIL_GREETING = (
	"Thank you for calling SudoStudy. We can't take your call right now. "
	"Please leave your name, your school and the best number to reach you after the tone, "
	"and we'll call you back."
)
VOICEMAIL_THANKS = "Thank you. Goodbye."


class Twilio:
	"""Twilio connector over TwilioClient."""

	def __init__(self, settings):
		"""
		:param settings: `CRM Twilio Settings` doctype
		"""
		self.settings = settings
		self.account_sid = settings.account_sid
		self.application_sid = settings.twiml_sid
		self.api_key = settings.api_key
		self.api_secret = settings.get_password("api_secret")
		self.twilio_client = self.get_twilio_client()

	@classmethod
	def connect(cls):
		"""Read CRM Twilio Settings and return a configured Twilio instance, or None if not enabled."""
		settings = frappe.get_doc("CRM Twilio Settings")
		if not (settings and settings.enabled):
			return
		return Twilio(settings=settings)

	def get_phone_numbers(self):
		"""Get account's twilio phone numbers."""
		numbers = self.twilio_client.incoming_phone_numbers.list()
		return [n.phone_number for n in numbers]

	def generate_voice_access_token(self, identity: str, ttl=60 * 60):
		"""Generates a token required to make voice calls from the browser."""
		# identity is used by twilio to identify the user uniqueness at browser(or any endpoints).
		identity = self.safe_identity(identity)

		# Create access token with credentials
		token = AccessToken(self.account_sid, self.api_key, self.api_secret, identity=identity, ttl=ttl)

		# Create a Voice grant and add to token
		voice_grant = VoiceGrant(
			outgoing_application_sid=self.application_sid,
			incoming_allow=True,  # Allow incoming calls
		)
		token.add_grant(voice_grant)
		return token.to_jwt()

	@classmethod
	def safe_identity(cls, identity: str):
		"""Create a safe identity by replacing unsupported special characters `@` with (at)).
		Twilio Client JS fails to make a call connection if identity has special characters like @, [, / etc)
		https://www.twilio.com/docs/voice/client/errors (#31105)
		"""
		return identity.replace("@", "(at)")

	@classmethod
	def emailid_from_identity(cls, identity: str):
		"""Convert safe identity string into emailID."""
		return identity.replace("(at)", "@")

	def get_recording_status_callback_url(self):
		url_path = "/api/method/crm.integrations.twilio.api.update_recording_info"
		return get_public_url(url_path)

	def get_update_call_status_callback_url(self):
		url_path = "/api/method/crm.integrations.twilio.api.update_call_status_info"
		return get_public_url(url_path)

	def generate_twilio_dial_response(self, from_number: str, to_number: str, incoming: bool = False):
		"""Generates voice call instructions to dial a phone number.

		Used for outgoing calls and for forwarding incoming calls to an agent's phone. Only
		incoming calls get a ring timeout and fall through to voicemail when unanswered.
		"""
		resp = VoiceResponse()
		missed_call = (
			{"timeout": RING_TIMEOUT_SECONDS, "action": self.get_missed_call_url(), "method": "POST"}
			if incoming
			else {}
		)
		dial = Dial(
			caller_id=from_number,
			**missed_call,
			record=self.settings.record_calls,
			recording_status_callback=self.get_recording_status_callback_url(),
			recording_status_callback_event="completed",
		)
		dial.number(
			to_number,
			status_callback_event="initiated ringing answered completed",
			status_callback=self.get_update_call_status_callback_url(),
			status_callback_method="POST",
		)
		resp.append(dial)
		return resp

	def get_call_info(self, call_sid):
		return self.twilio_client.calls(call_sid).fetch()

	def generate_twilio_client_response(self, client, ring_tone="at", then_ring_everyone=False):
		"""Generates voice call instructions to forward the call to agents computer.

		`client` may be one identity or a list: every listed browser rings and the first to
		answer takes the call. Unanswered calls fall through to the missed-call handler, which
		rings every agent once more first when `then_ring_everyone` is set.
		"""
		clients = client if isinstance(client, list | tuple) else [client]
		resp = VoiceResponse()
		action = self.get_missed_call_url()
		if then_ring_everyone:
			action += "?ring_everyone=1"
		dial = Dial(
			ring_tone=ring_tone,
			timeout=FIRST_ROUND_TIMEOUT_SECONDS if then_ring_everyone else RING_TIMEOUT_SECONDS,
			action=action,
			method="POST",
			record=self.settings.record_calls,
			recording_status_callback=self.get_recording_status_callback_url(),
			recording_status_callback_event="completed",
		)
		for identity in clients:
			dial.client(
				identity,
				status_callback_event="initiated ringing answered completed",
				status_callback=self.get_update_call_status_callback_url(),
				status_callback_method="POST",
			)
		resp.append(dial)
		return resp

	def get_missed_call_url(self):
		return get_public_url("/api/method/crm.integrations.twilio.api.handle_missed_call")

	def get_voicemail_url(self):
		return get_public_url("/api/method/crm.integrations.twilio.api.update_voicemail_info")

	def generate_voicemail_response(self):
		"""Ask the caller to leave a message and record it."""
		resp = VoiceResponse()
		resp.say(VOICEMAIL_GREETING)
		resp.record(
			max_length=VOICEMAIL_MAX_SECONDS,
			timeout=5,
			play_beep=True,
			trim="trim-silence",
			recording_status_callback=self.get_voicemail_url(),
			recording_status_callback_event="completed",
			recording_status_callback_method="POST",
		)
		resp.say(VOICEMAIL_THANKS)
		resp.hangup()
		return resp

	@classmethod
	def get_twilio_client(self):
		twilio_settings = frappe.get_doc("CRM Twilio Settings")
		if not twilio_settings.enabled:
			frappe.throw(_("Please enable twilio settings before making a call."))

		auth_token = get_decrypted_password("CRM Twilio Settings", "CRM Twilio Settings", "auth_token")
		client = TwilioClient(twilio_settings.account_sid, auth_token)

		return client


class IncomingCall:
	def __init__(self, from_number, to_number, meta=None):
		self.from_number = from_number
		self.to_number = to_number
		self.meta = meta
		self.goes_to_voicemail = False

	def process(self):
		"""Process the incoming call
		* Figure out who is going to pick the call (call attenders)
		* Forward the call to their phone or ring their browsers
		* Nobody available: take a voicemail
		"""
		twilio = Twilio.connect()
		owners = get_twilio_number_owners(self.to_number)
		attenders = get_the_call_attenders(owners, self.from_number)

		if not attenders:
			self.goes_to_voicemail = True
			return twilio.generate_voicemail_response()

		first = attenders[0]
		if first["call_receiving_device"] == "Phone":
			return twilio.generate_twilio_dial_response(self.from_number, first["mobile_no"], incoming=True)

		browsers = [a for a in attenders if a["call_receiving_device"] == "Computer"]
		first_round = first_round_attenders(browsers, self.from_number, caller_record_owner(self.from_number))
		return twilio.generate_twilio_client_response(
			[twilio.safe_identity(a["name"]) for a in first_round],
			then_ring_everyone=len(first_round) < len(browsers),
		)


def get_twilio_number_owners(phone_number):
	"""Get list of users who is using the phone_number.
	>>> get_twilio_number_owners("+11234567890")
	{
		'owner1': {'name': '..', 'mobile_no': '..', 'call_receiving_device': '...'},
		'owner2': {....}
	}
	"""
	# remove special characters from phone number and get only digits also remove white spaces
	# keep + sign in the number at start of the number
	phone_number = "".join([c for c in phone_number if c.isdigit() or c == "+"])
	user_voice_settings = frappe.get_all(
		"CRM Telephony Agent",
		filters={"twilio_number": phone_number},
		fields=["name", "call_receiving_device", "incoming_region"],
	)
	user_wise_voice_settings = {user["name"]: user for user in user_voice_settings}

	user_general_settings = frappe.get_all(
		"User", filters=[["name", "IN", user_wise_voice_settings.keys()]], fields=["name", "mobile_no"]
	)
	user_wise_general_settings = {user["name"]: user for user in user_general_settings}

	return merge_dicts(user_wise_general_settings, user_wise_voice_settings)


def get_active_loggedin_users(users):
	"""Filter the current loggedin users from the given users list"""
	rows = frappe.db.sql(
		"""
		SELECT `user`
		FROM `tabSessions`
		WHERE `user` IN %(users)s
		""",
		{"users": users},
	)
	return [row[0] for row in set(rows)]


def get_the_call_attenders(owners, caller=None):
	"""Everyone who should ring for an incoming call.

	Every agent on the number who takes calls in the browser rings at once; whoever has the
	CRM open gets the popup and the first to answer takes the call. Browsers that aren't open
	simply don't ring, so we don't guess who is online. If nobody takes calls in the browser,
	an agent who takes them on their phone is used instead.
	"""
	if not owners:
		return []
	browsers = [d for d in owners.values() if d.get("call_receiving_device") == "Computer"]
	if browsers:
		return browsers
	phones = [d for d in owners.values() if d.get("call_receiving_device") == "Phone" and d.get("mobile_no")]
	return phones[:1]


def caller_region(number):
	"""The CALLER_REGIONS name covering this phone number's country, if any."""
	try:
		country = phonenumbers.region_code_for_number(phonenumbers.parse(number or "", None))
	except phonenumbers.NumberParseException:
		return None
	return next((name for name, countries in CALLER_REGIONS.items() if country in countries), None)


def caller_record_owner(number):
	"""Owner of the caller's lead or deal. A failed lookup must not drop the call."""
	try:
		return get_record_owner(number) if number else None
	except Exception:
		frappe.log_error(title="Failed to find the caller's lead owner")
		return None


def first_round_attenders(browsers, caller, record_owner=None):
	"""Who rings first for an incoming call.

	1. The owner of the caller's lead or deal, if they take calls on this number.
	2. Otherwise the agents covering the caller's region.
	3. Otherwise (no such agent, or a hidden number) everyone at once.
	"""
	owner = [a for a in browsers if record_owner and a["name"] == record_owner]
	if owner:
		return owner
	region = caller_region(caller)
	regional = [a for a in browsers if region and a.get("incoming_region") == region]
	return regional or browsers


def get_the_call_attender(owners, caller=None):
	"""Get attender details from list of owners"""
	attenders = get_the_call_attenders(owners, caller)
	return attenders[0] if attenders else None


class TwilioCallDetails:
	def __init__(self, call_info, call_from=None, call_to=None):
		self.call_info = call_info
		self.account_sid = call_info.get("AccountSid")
		self.application_sid = call_info.get("ApplicationSid")
		self.call_sid = call_info.get("CallSid")
		self.call_status = self.get_call_status(call_info.get("CallStatus"))
		self._call_from = call_from or call_info.get("From")
		self._call_to = call_to or call_info.get("To")

	def get_direction(self):
		if self.call_info.get("Caller").lower().startswith("client"):
			return "Outgoing"
		return "Incoming"

	def get_from_number(self):
		return self._call_from or self.call_info.get("From")

	def get_to_number(self):
		return self._call_to or self.call_info.get("To")

	@classmethod
	def get_call_status(cls, twilio_status):
		"""Convert Twilio given status into system status."""
		twilio_status = twilio_status or ""
		return " ".join(twilio_status.split("-")).title()

	def to_dict(self):
		"""Convert call details into dict."""
		direction = self.get_direction()
		from_number = self.get_from_number()
		to_number = self.get_to_number()
		caller = ""
		receiver = ""

		if direction == "Outgoing":
			caller = self.call_info.get("Caller")
			identity = caller.replace("client:", "").strip()
			caller = Twilio.emailid_from_identity(identity) if identity else ""
		else:
			owners = get_twilio_number_owners(to_number)
			attenders = get_the_call_attenders(owners, from_number)
			# Several browsers ring at once; whoever answers is recorded when their leg connects.
			receiver = attenders[0]["name"] if len(attenders) == 1 else ""

		return {
			"type": direction,
			"status": self.call_status,
			"id": self.call_sid,
			"from": from_number,
			"to": to_number,
			"receiver": receiver,
			"caller": caller,
		}
