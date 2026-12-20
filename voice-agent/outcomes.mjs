const TYPES = new Set([
  "callback",
  "email",
  "demo",
  "human_review",
  "do_not_contact",
  "wrong_number",
]);
const DNC =
  /\b(?:do not|don't|dont|stop|never)\s+(?:call(?:ing)?|contact(?:ing)?|email(?:ing)?|reach(?:ing)?\s+out)|\b(?:remove|take)\s+(?:me|us|our number)\s+(?:off|from)\s+(?:your|the)\s+(?:list|database)|\bunsubscribe\b/i;
const ONES = ["zero","one","two","three","four","five","six","seven","eight","nine","ten","eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen"];
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
// Phone callers spell emails out ("jane dot smith thirty one at gmail dot com"); compare compacted forms.
export function spokenEmailMatches(text, email) {
  // "A as in apple, M as in Mary" spells letters; keep the letter, drop the example word.
  const words = String(text).toLowerCase().replace(/\b([a-z])\s+as\s+in\s+[a-z]+/g, "$1").replace(/[^a-z0-9@._-]+/g, " ").trim().split(/\s+/);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === words[i - 1] && ["at", "dot"].includes(word)) continue; // "at, at" repeats
    if (word in TENS) {
      const next = ONES.indexOf(words[i + 1]);
      if (next > 0 && next < 10) { out.push(String(TENS[word] + next)); i++; } else out.push(String(TENS[word]));
    } else if (ONES.includes(word)) out.push(String(ONES.indexOf(word)));
    else out.push({ at: "@", dot: ".", period: ".", underscore: "_", dash: "-", hyphen: "-" }[word] ?? word);
  }
  return out.join("").includes(String(email).toLowerCase());
}

export function recipientText(transcript) {
  if (Array.isArray(transcript?.rows)) {
    const groups = [];
    for (const row of transcript.rows) {
      if (row.speaker !== "recipient") {
        groups.push("");
        continue;
      }
      if (!groups.length) groups.push("");
      groups[groups.length - 1] += String(row.text || "");
    }
    return groups.filter(Boolean).join("\n");
  }
  const text =
    typeof transcript === "string" ? transcript : transcript?.render?.() || "";
  return text
    .split("\n")
    .filter((line) => /^recipient:/i.test(line))
    .map((line) => line.replace(/^recipient:\s*/i, ""))
    .join("\n");
}
function isOptOut(text) {
  // A scheduling qualifier only applies when it directly qualifies the opt-out
  // phrase. An unrelated "today" elsewhere must never remove a permanent DNC.
  return String(text)
    .split(/[.!?;\n]/)
    .some((clause) => {
      const matches = [...clause.matchAll(new RegExp(DNC.source, "gi"))];
      return matches.some((match) => {
        // "We don't call the teachers" states a school policy about third parties,
        // not a request to stop contacting the school.
        if (/^\s+(?:the\s+|our\s+|any\s+)?(?:teachers?|staff|colleagues?|parents?|students?|departments?|them|people)\b/i.test(clause.slice(match.index + match[0].length)))
          return false;
        // "Don't call the main line, call 555…" redirects the call; it isn't an opt-out.
        // Needs an affirmative pointer to somewhere else, not any later "use" ("we don't use your service").
        if (/^\s+(?:the\s+|this\s+|that\s+|our\s+)?(?:main\s+)?(?:line|number|office|reception|front desk|switchboard)\b[^,;]*[,;]?\s*(?:but\s+|instead\s+|please\s+|just\s+)*(?:call|ring|try|dial|use)\s+(?:the\s+|our\s+|my\s+|his\s+|her\s+|their\s+|this\s+other\s+)?(?:\+?\d|extension|ext\b|direct|mobile|cell|other|office|number|line)/i.test(clause.slice(match.index + match[0].length)))
          return false;
        if (
          /\b(?:ever|anymore|remove|unsubscribe|list|stop contacting)\b/i.test(
            clause,
          )
        )
          return true;
        const suffix = clause.slice(match.index + match[0].length);
        return !/^\s+(?:(?:me|us|our school|this number)\s+)?(?:again\s+)?(?:today|tonight|right now|this week|until\b|before\b)/i.test(
          suffix,
        );
      });
    });
}
const normalize = (value) =>
  String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
// Phone transcripts interleave speakers mid-sentence, so a model quote can stitch
// recipient fragments together. Accept an exact match, or one where nearly all quote
// words appear in order in the recipient's own speech.
const words = (value) => String(value).toLowerCase().match(/[a-z0-9@.'-]+/g)?.map(w => w.replace(/^[.'-]+|[.'-]+$/g, "")).filter(Boolean) || [];
function orderedCoverage(quote, text) {
  const q = words(quote), t = words(text);
  if (!q.length) return 0;
  let prev = new Array(t.length + 1).fill(0);
  for (const word of q) {
    const next = new Array(t.length + 1).fill(0);
    for (let j = 1; j <= t.length; j++)
      next[j] = word === t[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], next[j - 1]);
    prev = next;
  }
  return prev[t.length] / q.length;
}
const quotePresent = (quote, text) =>
  typeof quote === "string" &&
  quote.trim().length >= 3 &&
  (normalize(text).includes(normalize(quote)) ||
    (words(quote).length >= 4 && orderedCoverage(quote, text) >= 0.85));

// An exact timestamp is only scheduled when the recipient explicitly supplied and
// confirmed the date and timezone. Relative dates and ambiguous DST times need review.
export function verifiedDueDate(action, text) {
  if (
    !action.dueAt ||
    !/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      action.dueAt,
    )
  )
    return null;
  if (
    ![
      action.dateEvidence,
      action.timezoneEvidence,
      action.confirmationEvidence,
    ].every((q) => quotePresent(q, text))
  )
    return null;
  const instant = new Date(action.dueAt);
  if (!Number.isFinite(instant.getTime())) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: action.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = Object.fromEntries(
      formatter.formatToParts(instant).map((p) => [p.type, p.value]),
    );
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    // A deliberately strict scheduling boundary: natural-language or relative
    // dates are retained in a review task, rather than silently interpreted.
    if (
      !String(action.dateEvidence).includes(date) ||
      !String(action.dateEvidence).includes(`${parts.hour}:${parts.minute}`)
    )
      return null;
    const zones = {
      "America/New_York": /\b(?:america\/new_york|eastern|ET|EST|EDT)\b/i,
      "America/Chicago": /\b(?:america\/chicago|central|CT|CST|CDT)\b/i,
      "America/Denver": /\b(?:america\/denver|mountain|MT|MST|MDT)\b/i,
      "America/Los_Angeles": /\b(?:america\/los_angeles|pacific|PT|PST|PDT)\b/i,
      UTC: /\b(?:UTC|GMT)\b/i,
    };
    if (
      !(
        zones[action.timezone]?.test(action.timezoneEvidence) ||
        normalize(action.timezoneEvidence).includes(normalize(action.timezone))
      )
    )
      return null;
    const wall = `${date}T${parts.hour}:${parts.minute}`;
    const candidates = [];
    const center = Date.parse(`${wall}:00Z`);
    for (let offset = -14 * 60; offset <= 14 * 60; offset += 15) {
      const candidate = new Date(center + offset * 60000);
      const p = Object.fromEntries(
        formatter.formatToParts(candidate).map((p) => [p.type, p.value]),
      );
      if (`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` === wall)
        candidates.push(candidate);
    }
    if (candidates.length !== 1) return null;
    if (
      candidates[0].getTime() !==
      Math.floor(instant.getTime() / 60000) * 60000
    )
      return null;
    return instant.toISOString();
  } catch {
    return null;
  }
}

export function mapCallOutcome(
  analysis = {},
  { transcript, receipt = {} } = {},
) {
  const text = recipientText(transcript);
  const rawActions = Array.isArray(analysis?.actions) ? analysis.actions : [];
  const valid = rawActions.filter(
    (a) => a && TYPES.has(a.type) && quotePresent(a.evidence, text),
  );
  const dncQuote = text.split("\n").find((line) => isOptOut(line));
  const dnc = valid.find(
    (a) => a.type === "do_not_contact" && isOptOut(a.evidence),
  );
  const summary =
    typeof analysis?.summary === "string"
      ? analysis.summary.slice(0, 2000)
      : "Call completed; outcome requires human review.";
  if (dncQuote || dnc)
    return {
      summary,
      suppression: "do_not_contact",
      evidence: dncQuote || dnc.evidence,
      actions: [],
    };
  // The call itself proved the number is dead or belongs to someone else.
  const system = receipt.systemOutcome;
  if (["not_in_service", "wrong_number"].includes(system?.type))
    return {
      summary,
      suppression: "wrong_number",
      evidence: system.evidence || system.type,
      actions: [
        {
          type: "human_review",
          evidence: "",
          details: system.type === "not_in_service"
            ? "The carrier says this number is not in service. Find the school's current number before any further outreach."
            : "This number reached a business, not a school. Find the school's correct number before any further outreach.",
        },
      ],
    };
  const wrongQuote = text
    .split("\n")
    .find((line) =>
      /\b(?:you(?:'ve| have| got) (?:the )?|this is (?:the )?)wrong number\b/i.test(
        line,
      ),
    );
  const wrong = wrongQuote
    ? { evidence: wrongQuote }
    : valid.find((a) => a.type === "wrong_number");
  if (wrong)
    return {
      summary,
      suppression: "wrong_number",
      evidence: wrong.evidence,
      actions: [
        {
          type: "human_review",
          evidence: wrong.evidence,
          details:
            "Verify and correct this phone number before any further outreach.",
        },
      ],
    };
  const actions = valid
    .filter((a) => a.type !== "do_not_contact")
    .slice(0, 8)
    .map((a) => {
      const item = {
        type: a.type,
        evidence: a.evidence.slice(0, 2000),
        details: String(a.details || "").slice(0, 2000),
      };
      if (a.type === "email") {
        item.details = `Draft an email for human review; do not send automatically. ${item.details}`;
        if (
          a.email &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email) &&
          (text.toLowerCase().includes(a.email.toLowerCase()) || spokenEmailMatches(text, a.email))
        )
          item.email = a.email;
        return item;
      }
      if (a.type === "callback" || a.type === "demo") {
        const dueAt = verifiedDueDate(a, text);
        if (
          dueAt &&
          (!receipt.startedAt || new Date(dueAt) > new Date(receipt.startedAt))
        )
          return { ...item, dueAt, timezone: a.timezone };
        return {
          ...item,
          type: "human_review",
          requestedType: a.type,
          details: `Confirm date, time and timezone before scheduling ${a.type}. ${item.details}`,
        };
      }
      return item;
    });
  // Recordings that ended the call: say what happened so the retry is the right one.
  const retry = {
    closed: "An office-closed recording answered. Call again during school hours.",
    unreachable: "The carrier said the number was temporarily unreachable. Try again later.",
    menu_gave_up: "The phone menu had no route to staff and kept looping. Try again, or look up a direct number for the main office.",
    dead_air: "Nobody spoke for a minute (a ringing extension or a silent line). Try again another time.",
  }[system?.type];
  if (!actions.length && retry) actions.push({ type: "callback", evidence: "", details: retry });
  // The voicemail promised an email: make sure someone sends it.
  if (system?.type === "voicemail" && !actions.some((a) => a.type === "email"))
    actions.push({
      type: "email",
      evidence: "",
      details: "Draft an email for human review; do not send automatically. Amy left a voicemail saying she'd send a quick email: send it to the school's address on record, then try calling again in a few days.",
    });
  // Nobody picked up: the next step is simply another attempt, not a review.
  if (!actions.length && !text.trim() && ["no-answer", "busy"].includes(receipt.status))
    actions.push({
      type: "callback",
      evidence: "",
      details: receipt.status === "busy" ? "Line was busy. Try calling again." : "No one answered. Try calling again at another time.",
    });
  // A real conversation that ended without any agreed next step still needs another try.
  if (!actions.length && receipt.status === "completed" && Number.isFinite(receipt.duration) && receipt.duration >= 20 && text.trim())
    actions.push({ type: "callback", evidence: "", details: "No next step was agreed on the call. Try again another time and ask for a teacher by name." });
  // They hung up within seconds: nothing was decided, so try again another day.
  if (!actions.length && receipt.status === "completed" && Number.isFinite(receipt.duration) && receipt.duration < 20)
    actions.push({ type: "callback", evidence: "", details: "The call ended within seconds, before any conversation. Try again another day." });
  if (
    !actions.length &&
    (!text.trim() || rawActions.length || !analysis?.summary)
  )
    actions.push({
      type: "human_review",
      evidence: "",
      details:
        "Review the recording and transcript; no actionable recipient instruction was verified.",
    });
  return { summary, suppression: null, actions };
}
