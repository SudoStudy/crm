import { encodeMulaw } from "./audio-codec.mjs";

// Phone menus (most US schools): pick the option most likely to reach a person who
// can route us to academic staff, from the recipient's transcript.
const TARGETS = [
  [/\benglish\b/i, 9],
  // The program Amy asks for: some US menus list it ("for Cambridge, IB or Val-Tech, press 7").
  [/\b(?:cambridge|aice|international baccalaureate|IB)\b/i, 8],
  [/curricul|academic|instruction/i, 6],
  [/principal/i, 6],
  [/upper school|senior school|secondary|high school/i, 5],
  [/administrat|admin\b/i, 4],
  [/main office|front office|front desk|reception|operator|general (?:enquir|inquir)/i, 3],
  [/all other|any other|other (?:enquir|inquir|department)|additional assistance|general/i, 2],
  [/international (?:stream|section)|english (?:stream|section)/i, 2],
  [/student affairs|student services|guidance|counsel/i, 1.5],
  [/admission/i, 1],
  // "This call may be recorded, press 1 to accept": only taken when nothing better is offered.
  [/\b(?:accept|agree|consent)\b/i, 0.5],
];
const DIGIT = /(\d|star|pound|hash|zero|one|two|three|four|five|six|seven|eight|nine)/;
const WORDS = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", star: "*", pound: "#", hash: "#" };
const key = (raw) => WORDS[String(raw).toLowerCase()] ?? String(raw);

export function looksLikeMenu(text) {
  return /[請请]按\s*[0-9一二三四五六七八九零]/.test(text) || /\bpress\s+(?:\d|zero|one|two|three|four|five|six|seven|eight|nine|star|pound)\b/i.test(text) || /\bplease (?:listen|select) (?:to )?the following\b/i.test(text);
}

const CHINESE_DIGITS = { 零: "0", 一: "1", 二: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };
export function chooseMenuKey(text, { cantonese = false, us = false } = {}) {
  const t = String(text).replace(/\s+/g, " ");
  // Hong Kong calls are in Cantonese: take the Cantonese line of a language menu.
  if (cantonese) {
    const zh = t.match(/(?:廣東話|广东话|粵語|粤语)[^。.,，;；]{0,8}?按\s*([0-9一二三四五六七八九零])/);
    if (zh) return { label: "Cantonese", digit: CHINESE_DIGITS[zh[1]] ?? zh[1], score: 10 };
    const en = t.match(new RegExp(`(?:for|in) Cantonese,? (?:please )?press\s+${DIGIT.source}`, "i"));
    if (en) return { label: "Cantonese", digit: key(en[1]), score: 10 };
  }
  // Split on every "press N". Menus are either "for X, press N" (label before) or
  // "press N for X" (label after); captions often drop the full stops between options,
  // so a label never runs past the neighbouring "press".
  const hits = [...t.matchAll(new RegExp(`\\bpress\\s+${DIGIT.source}\\b`, "gi"))];
  const after = (i) => t.slice(hits[i].index + hits[i][0].length, hits[i + 1]?.index ?? t.length);
  const labelAfter = hits.filter((_, i) => /^\s*(?:at any time\s+)?(?:for|to)\b/i.test(after(i))).length * 2 > hits.length;
  let best = null;
  hits.forEach((hit, i) => {
    const label = labelAfter
      ? after(i).split(/[.!?]/)[0]
      : t.slice(i ? hits[i - 1].index + hits[i - 1][0].length : 0, hit.index).split(/[.!?]/).pop();
    let score = TARGETS.find(([re]) => re.test(label))?.[1] ?? 0;
    // In US schools the front office answers; "administration" usually ends in a secretary's voicemail.
    if (us && /main office|front office|front desk|reception|operator/i.test(label)) score = Math.max(score, 5.5);
    if (score && (!best || score > best.score)) best = { label: label.trim().slice(0, 60), digit: key(hit[1]), score };
  });
  // Bilingual Hong Kong menus: when the caption lost the word "English", the option read
  // out in English (rather than in Cantonese or Mandarin) is the English line.
  if (!best && hits.length && /[\u4e00-\u9fff]/.test(t)) best = { label: "English (bilingual menu)", digit: key(hits[0][1]), score: 1 };
  return best;
}

const TONES = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477], 7: [852, 1209], 8: [852, 1336], 9: [852, 1477], "*": [941, 1209], 0: [941, 1336], "#": [941, 1477] };

// In-band DTMF as 8 kHz mu-law: 180 ms tone + 120 ms gap per digit.
export function dtmfMulaw(digits, rate = 8000) {
  const samples = [];
  for (const digit of String(digits)) {
    const pair = TONES[digit];
    if (!pair) continue;
    for (let i = 0; i < rate * 0.18; i++)
      samples.push(Math.round(8000 * (Math.sin(2 * Math.PI * pair[0] * i / rate) + Math.sin(2 * Math.PI * pair[1] * i / rate))));
    for (let i = 0; i < rate * 0.12; i++) samples.push(0);
  }
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(v, i * 2));
  return encodeMulaw(pcm);
}

// A receptionist offering to take a message is a person, not a voicemail greeting.
const LIVE_MESSAGE = /\b(?:can|could|shall|may) i take a message\b|\bleave a message with me\b|\b(?:can|could|shall) i (?:ask|get) (?:him|her|them) to call\b|\bwould you like (?:his|her|their) (?:voicemail|email)\b/i;
export function looksLikeVoicemail(text) {
  if (LIVE_MESSAGE.test(text)) return false;
  return /\b(?:leave (?:me )?(?:a|your) (?:message|name)|after the (?:tone|beep)|record your message|voice ?mail|mailbox|not available|unavailable (?:at|right) (?:this|the moment)|away from my desk)\b/i.test(text);
}

// Same tones as a 16-bit PCM WAV (with a short lead-in), for Twilio conference
// announcements, which play audio files but ignore <Play digits>.
export function dtmfWav(digits, rate = 8000) {
  const samples = new Array(Math.round(rate * 0.2)).fill(0);
  for (const digit of String(digits)) {
    const pair = TONES[digit];
    if (!pair) continue;
    for (let i = 0; i < rate * 0.2; i++)
      samples.push(Math.round(9000 * (Math.sin(2 * Math.PI * pair[0] * i / rate) + Math.sin(2 * Math.PI * pair[1] * i / rate))));
    for (let i = 0; i < rate * 0.15; i++) samples.push(0);
  }
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// A live person, not the next menu prompt: needs a greeting or a "how can I help".
export function looksLikeHuman(text) {
  const t = String(text);
  // Department words alone ("for our admissions office...") are the next prompt, not a person.
  if (looksLikeMenu(t) || t.length >= 160) return false;
  return /\b(?:hello|hi|good (?:morning|afternoon|evening)|speaking|how (?:can|may) i help|can i help)\b/i.test(t) || /喂|你好|早晨|午安|請問/.test(t)
    || (t.trim().length < 40 && !/\bfor\b|\bpress\b/i.test(t) && /\b(?:upper school|lower school|senior school|office|reception)\b/i.test(t));
}

// A menu that is clearly a business, not a school: the CRM number is wrong.
export function looksLikeNotASchool(text) {
  const t = String(text);
  return t.length > 80 && !/school|academy|college|district|campus|student|teacher|principal|學校|書院|中學|小學/i.test(t)
    && /\b(?:domain names?|dot com|customer|account number|credit card|insurance|bank|llc|inc\.?|order|shipping)\b/i.test(t);
}

// "Say 'front office' or press 3": menus that take a spoken answer. Returns the phrase to say.
export function chooseSpokenOption(text) {
  const t = String(text).replace(/\s+/g, " ");
  // Needs a recording's phrasing ("please say", "you can say", or several options), not a
  // person's "I'd say the principal's office is…".
  const options = [...t.matchAll(/\bsay\s+["'“‘]?[a-z]/gi)].length;
  if (options < 2 && !/\b(?:please|you can|simply|just) say\b/i.test(t)) return null;
  let best = null;
  // Each "say …" runs to the end of its sentence (or the next "say"/"press"); a shared
  // instruction lists alternatives: "say 'attendance', 'front office', or 'principal'".
  for (const match of t.matchAll(/\bsay\s+(.+?)(?=[.;!?]|\bsay\b|\bpress\b|$)/gi))
    for (const raw of match[1].split(/,|\bor\b/i)) {
      const phrase = raw.replace(/^\s*(?:and\s+)?["'“‘]?|["'”’]?\s*$/g, "").replace(/\s+(?:for|to)\b.*$/i, "").trim();
      if (!/^[a-z][a-z' ]{1,30}$/i.test(phrase)) continue;
      const score = TARGETS.find(([re]) => re.test(phrase))?.[1] ?? 0;
      if (score && (!best || score > best.score)) best = { phrase, score };
    }
  return best;
}

// Carrier intercepts: the number itself is dead, so it must be fixed, not redialled.
export function looksLikeNotInService(text) {
  if (looksLikeVoicemail(text)) return false;
  return /\b(?:not in service|no longer in service|been disconnected|cannot be completed as dialed|is not a working number|(?:has|have) not been (?:connected|assigned)|check the number and (?:dial|try) again)\b/i.test(text)
    || /(?:未有登記|並未登記|號碼錯誤)/.test(text);
}

// Temporary carrier failures ("not reachable, please try again later"): retry, never suppress.
// A voicemail greeting ("I'm currently unavailable, leave a message") is never one.
export function looksLikeUnreachable(text) {
  if (looksLikeVoicemail(text)) return false;
  return /\b(?:(?:number|subscriber|mobile|phone)[^.]{0,40}\bnot (?:currently )?reachable|(?:all )?(?:circuits|lines) are busy|(?:please )?try (?:your call )?again later)\b/i.test(text)
    || /(?:不能接通|暫停服務|未能接通|稍後再撥)/.test(text);
}

// An after-hours or closure recording: call again in office hours rather than leave a voicemail.
export function looksLikeClosed(text) {
  return /\b(?:office is (?:now |currently )?closed|(?:school|office|campus) (?:is|are) (?:now |currently )?closed(?! (?:on|next|from|this coming|tomorrow|for (?:staff|teacher)))|outside (?:of )?(?:our |normal |regular )?(?:office|business|school) hours|we are (?:now |currently )?closed|closed for the (?:holiday|day|summer|break))\b/i.test(text)
    || /(?:非辦公時間|已經下班|學校假期|暫停辦公)/.test(text);
}
