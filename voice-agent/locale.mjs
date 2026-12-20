// Which country and local time the school is in, from its number. The brief has
// country-specific rules (US roles, curricula), so the agent must be told the country.
const COUNTRIES = [
  ["+852", "Hong Kong", "Asia/Hong_Kong"], ["+44", "the United Kingdom", "Europe/London"], ["+92", "Pakistan", "Asia/Karachi"],
  ["+971", "the UAE", "Asia/Dubai"], ["+966", "Saudi Arabia", "Asia/Riyadh"], ["+65", "Singapore", "Asia/Singapore"],
  ["+353", "Ireland", "Europe/Dublin"], ["+351", "Portugal", "Europe/Lisbon"], ["+34", "Spain", "Europe/Madrid"], ["+33", "France", "Europe/Paris"],
  ["+32", "Belgium", "Europe/Brussels"], ["+31", "the Netherlands", "Europe/Amsterdam"], ["+352", "Luxembourg", "Europe/Luxembourg"], ["+49", "Germany", "Europe/Berlin"],
  ["+41", "Switzerland", "Europe/Zurich"], ["+43", "Austria", "Europe/Vienna"], ["+39", "Italy", "Europe/Rome"], ["+356", "Malta", "Europe/Malta"],
  ["+45", "Denmark", "Europe/Copenhagen"], ["+46", "Sweden", "Europe/Stockholm"], ["+47", "Norway", "Europe/Oslo"], ["+358", "Finland", "Europe/Helsinki"], ["+354", "Iceland", "Atlantic/Reykjavik"],
  ["+48", "Poland", "Europe/Warsaw"], ["+420", "Czechia", "Europe/Prague"], ["+421", "Slovakia", "Europe/Bratislava"], ["+36", "Hungary", "Europe/Budapest"], ["+40", "Romania", "Europe/Bucharest"],
  ["+359", "Bulgaria", "Europe/Sofia"], ["+30", "Greece", "Europe/Athens"], ["+357", "Cyprus", "Asia/Nicosia"], ["+385", "Croatia", "Europe/Zagreb"], ["+386", "Slovenia", "Europe/Ljubljana"],
  ["+381", "Serbia", "Europe/Belgrade"], ["+382", "Montenegro", "Europe/Podgorica"], ["+383", "Kosovo", "Europe/Belgrade"], ["+387", "Bosnia and Herzegovina", "Europe/Sarajevo"], ["+389", "North Macedonia", "Europe/Skopje"],
  ["+355", "Albania", "Europe/Tirane"], ["+370", "Lithuania", "Europe/Vilnius"], ["+371", "Latvia", "Europe/Riga"], ["+372", "Estonia", "Europe/Tallinn"], ["+373", "Moldova", "Europe/Chisinau"], ["+380", "Ukraine", "Europe/Kyiv"],
  ["+60", "Malaysia", "Asia/Kuala_Lumpur"], ["+91", "India", "Asia/Kolkata"], ["+20", "Egypt", "Africa/Cairo"],
];
// +1 numbers outside the US and Canada: the Caribbean and US Pacific territories.
const OTHER_PLUS_ONE = "242 246 264 268 284 340 345 441 473 649 658 664 670 671 684 721 758 767 784 787 809 829 849 868 869 876 939".split(" ");
const CANADA = {
  "America/Vancouver": "236 250 257 604 672 778",
  "America/Edmonton": "368 403 587 780 825",
  "America/Regina": "306 474 639",
  "America/Winnipeg": "204 431 584",
  "America/Halifax": "428 506 782 902",
  "America/St_Johns": "709 879",
  "America/Toronto": "226 249 263 289 343 354 365 367 382 416 418 437 438 450 468 514 519 548 579 581 613 647 683 705 742 753 807 819 873 905 942",
};
// US area codes outside Eastern time (Eastern is the default for +1).
const US_ZONES = {
  "America/Anchorage": "907",
  "Pacific/Honolulu": "808",
  "America/Los_Angeles": "206 209 213 253 279 310 323 341 360 408 415 424 425 442 509 510 530 559 562 619 626 628 650 657 661 669 707 714 747 760 805 818 820 831 840 858 909 916 925 949 951 971 503 541 458 702 725 775",
  "America/Denver": "303 307 385 406 435 505 575 719 720 801 970 208 986",
  "America/Phoenix": "480 520 602 623 928",
  "America/Chicago": "629 726 205 210 214 217 218 219 224 225 228 254 256 262 281 309 312 314 316 318 320 325 330 331 334 337 346 361 402 405 409 414 417 430 432 469 479 501 504 507 512 515 531 539 563 573 580 601 608 612 615 618 620 630 636 641 651 660 662 682 708 712 713 715 731 737 763 769 773 779 785 806 815 816 817 830 832 847 870 872 901 903 913 915 918 920 931 936 940 952 956 972 979 985",
};
export function schoolLocale(number) {
  const to = String(number || "");
  if (to.startsWith("+1")) {
    const area = to.slice(2, 5);
    if (OTHER_PLUS_ONE.includes(area)) return null;
    const canada = Object.entries(CANADA).find(([, codes]) => codes.split(" ").includes(area))?.[0];
    if (canada) return { country: "Canada", zone: canada };
    const zone = Object.entries(US_ZONES).find(([, codes]) => codes.split(" ").includes(area))?.[0] || "America/New_York";
    return { country: "the United States", zone };
  }
  const match = COUNTRIES.find(([code]) => to.startsWith(code));
  return match ? { country: match[1], zone: match[2] } : null;
}
/** Which regional script applies: "us" (US and Canada), "europe" (with the UK) or null. */
export function schoolRegion(number) {
  const locale = schoolLocale(number);
  if (!locale) return null;
  if (String(number).startsWith("+1")) return "us";
  return /^(Europe|Atlantic)\//.test(locale.zone) || locale.country === "Cyprus" ? "europe" : null;
}
export function localeInstructions(number, now = new Date()) {
  const locale = schoolLocale(number);
  if (!locale) return "";
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: locale.zone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(now);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: locale.zone, hour: "numeric", hourCycle: "h23" }).format(now));
  return `\n\nYou are calling a school in ${locale.country}; follow the rules for that country. It is ${local} there right now (${hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening"}). Use the right greeting if you say good morning or good afternoon.${locale.country === "Hong Kong" ? CANTONESE : ""}`;
}

// Many Hong Kong schools, local ones especially, answer in Cantonese.
const CANTONESE = `

Language: this is a Hong Kong call, so speak natural Hong Kong Cantonese for the whole call, from your very first word, including the opening and any voicemail. Stay in Cantonese even if they answer in English; only switch to English if they say they don't speak Cantonese or clearly can't follow. Speak like a Hong Kong office worker, not a textbook: colloquial Cantonese (係, 唔係, 我哋, 嘅, 喺, 唔該, 冇問題), with the usual English words mixed in (AI, exam, marking, email, demo, trial). Never use Mandarin or written Chinese phrasing. Same goals and the same short turns as in English.
The gist in Cantonese, in your own words:
- Opening: "你好，我係SudoStudy嘅（your name）。" then ask how they are, lightly.
- Reason and ask: "我哋幫學校用AI改exam同功課，想同校長傾兩句，唔該可唔可以幫我轉駁？"
- If the principal is busy: "冇問題，唔該可唔可以俾校長嘅email我？我send個簡單介紹俾佢。" Spell the email back letter by letter in English.
- Asking their name: "唔該，請問你點稱呼？"
- Thanks and goodbye: "唔該晒，拜拜。"
Read email addresses and phone numbers in English letters and digits (sales at sudostudy dot com; plus one, six five zero, six six two, six two two two). If they ask whether you're an AI, say yes, in Cantonese.`;

