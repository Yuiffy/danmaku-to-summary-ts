// Recall alternatives only. Keep the original transcript for citations and literal counts.
export function speechTerms(terms: string[], question: string): string[] {
  if (/逐字|原话|精确|字面|一字不差/u.test(question)) return terms;
  const variants: Record<string, string[]> = {
    '帕可': ['帕克'], '伊藤洋华堂': ['伊藤洋花糖', '伊藤洋华糖'],
    '四糸乃': ['四四奶', '四蜜奶', '四细奶', '约会大作战']
  };
  const extra = Object.entries(variants).flatMap(([key, words]) =>
    question.includes(key) && terms.some(term => term.includes(key)) ? words : []);
  if (/玩|打到|进度/u.test(question) && /法环/u.test(question) && terms.some(t => t.includes('法环'))) {
    extra.push('赐福', '亚坦高原', '亚坛高原', '黄金树', '大卢恩', '褪色者');
  }
  // Spoken model numbers often use individual Chinese digits in the transcript.
  if (/型号|配置|笔记本|游戏本|显卡|处理器/u.test(question)) {
    for (const term of terms) {
      if (/[a-z]\d{3,5}|\d{3,5}[a-z]/iu.test(term)) {
        extra.push(term.toLowerCase().replace(/\d/g, digit => '零一二三四五六七八九'[Number(digit)]));
      }
    }
  }
  return [...new Set([...terms, ...extra])];
}

export function asksHabit(question: string): boolean {
  return /习惯|偏好|爱好|口味|吃法|喝法|爱吃|爱喝|喜欢吃|喜欢喝|怎么吃|怎么喝|(?:吃|喝).{0,20}(?:剩|留下|不吃|不喝|吃完|喝完|只吃|边边|中间)/u.test(question);
}

/** Prefer cues answering the requested detail; scores only recall, never establish a fact. */
export function evidenceScorer(terms: string[], question = ''): (text: string) => number {
  // Overlapping variants (奶茶 / 喝奶茶 / 奶茶数量) are one concept, not three independent matches.
  const concepts = terms.filter(term => !terms.some(other => other !== term && term.includes(other)));
  const unit = /(?:多少|几)\s*(杯|次|个月|个|件|首|本|场|小时|分钟|天|元)/u.exec(question)?.[1] ||
    /(杯|次|个|件|首|本|场)数/u.exec(question)?.[1];
  const quantity = unit ? new RegExp(`(?:[0-9]+(?:\\.[0-9]+)?|[零一二两三四五六七八九十百千万]+)(?:多|余|来)?\\s*${unit}`, 'u') : undefined;
  const annual = /\d{4}年|今年|去年|全年|年度/u.test(question);
  const habit = asksHabit(question);
  const named = /哪家|什么店|哪(?:个|种)?(?:牌子|品牌)|什么(?:牌子|品牌)|店名|叫什么/u.test(question);
  return raw => {
    const text = raw.toLowerCase(), matched = concepts.filter(term => text.includes(term)).length;
    if (!matched) return 0;
    const preference = habit && /我.{0,8}(?:喜欢|爱吃|爱喝|每次|习惯|会剩|不吃|不喝)/u.test(text);
    return matched + (preference ? 3 : 0) + (named && /叫|名为|名字|店名|品牌|就是|这家|那家/u.test(text) ? 2 : 0) +
      (quantity?.test(text) ? 3 + (annual && /今年|去年|前年|全年|一年|年度|年终|\d{4}年/u.test(text) ? 2 : 0) : 0);
  };
}
