import { resolveLocale } from "@asterdesk/i18n";

/** Main-only copy resource, independent of renderer panel resources. No source quote. */
const questions = {
  en: "How is that going?",
  "zh-CN": "\u8fd9\u4ef6\u4e8b\u8fdb\u5c55\u600e\u4e48\u6837\u4e86\uff1f",
  "zh-TW": "\u9019\u4ef6\u4e8b\u9032\u5c55\u600e\u9ebc\u6a23\u4e86\uff1f",
  de: "Wie l\u00e4uft es damit?",
  es: "\u00bfC\u00f3mo va eso?",
  fr: "Comment \u00e7a se passe ?",
  ko: "\uadf8 \uc77c\uc740 \uc5b4\ub5bb\uac8c \ub418\uc5b4 \uac00\uace0 \uc788\ub098\uc694?",
  tr: "O i\u015f nas\u0131l gidiyor?",
} as const;

export function naturalFollowUpQuestion(locale?: string): string {
  return questions[resolveLocale(locale)];
}
