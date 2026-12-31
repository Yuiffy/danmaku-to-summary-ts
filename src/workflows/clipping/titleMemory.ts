/** Local, human-edited pairs are stylistic feedback only. Never put a past title in a model prompt. */
export interface TitlePair {
  id: number; before: string; after: string; published: number; source: string;
}
type RecordView = {
  id: number; status: string; roomId: string; publicationKind?: string; title: string; prefix: string;
  uploadedAt: string; sourceMediaPath?: string; uploadState?: { submittedTitle?: string; bvid?: string };
};
type Choice = { options?: { id: string; title: string }[]; selection?: { strategy: string; title: string } };

export function confirmedEdit(row: RecordView, sets: Choice[]): TitlePair | undefined {
  const published = Date.parse(row.uploadedAt);
  if (row.roomId !== '25788785' || row.publicationKind || row.status !== 'uploaded' || !Number.isFinite(published)
    || !row.uploadState?.bvid || row.uploadState.submittedTitle !== row.prefix + row.title || !Array.isArray(sets)) return;
  for (const set of [...sets].reverse()) {
    if (set?.selection?.strategy !== 'custom' || set.selection.title !== row.title || !Array.isArray(set.options)) continue;
    const before = set.options.find(o => o?.id === 'default')?.title;
    if (typeof before !== 'string' || !before.trim() || before === row.title || !row.title?.trim()) continue;
    return { id: row.id, before, after: row.title, published, source: row.sourceMediaPath || '' };
  }
  return undefined;
}

const moves = {
  voice: '试着让读者听见当事人说话。保留口头语、自问自答和改口，先核对谁在说、谁在被转述。',
  dialogue: '试写一个来回。留下对方触发这句话的提问或称呼，再接最有性格的回答。',
  punch: '把笑点演一次。可以保留猜错的词、停顿和改口，或让最后几个字自己推翻前半句。',
  detail: '让具体数字、物名或游戏里的动作担任主角，检查名词、版本号和单位是否有片内依据。',
  chat: '如果是观众把话题带歪，标明弹幕和主播各说了什么，别把弹幕写成主播台词。',
  context: '检查是否需要补一个入口。作品、工具、人物若是理解笑点的前提，用最少的字点明。',
  direct: '去掉串场的解说词。试试并排放两句原话，让反差自行成立。'
};
type Move = keyof typeof moves;
function differences({ before, after }: TitlePair): Move[] {
  const out: Move[] = [];
  const added = (r: RegExp) => r.test(after) && !r.test(before);
  if (added(/[!！…（(]|什么[，？]/u)) out.push('punch');
  if (added(/[0-9]/u)) out.push('detail');
  if (added(/弹幕|观众/u)) out.push('chat');
  if (added(/你|大家|[?？]/u)) out.push('dialogue');
  if (added(/我|本人|咱|哎呀|啊|呀|吧|嘛|呜/u)) out.push('voice');
  if (added(/[a-zA-Z]{2}|《/u) || (after.length > before.length + 3 && after.endsWith(before))) out.push('context');
  const narration = /转头|下一秒|反被|结果|没想到|竟然|当场|小岁/u;
  if (narration.test(before) && !narration.test(after)) out.push('direct');
  return out;
}

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const filler = new Set(('这个 那个 自己 不是 什么 怎么 知道 你们 就是 真的 觉得 一个 没有 可以 小岁 岁己 转头 结果 突然 最后 '
  + '反被 当场 不好意思 时候 没想到 直接 大家 还是 弹幕 观众 怎么回事 原来 为什么 刚说 开始 以为 已经 还有 这么 这样 出来 '
  + '看到 一下 个人 事情 东西 视频 好意思 名字 别人 感觉 需要 一直 一样 然后 刚刚 发现 竟然 只是 其实 只有 反应 现在 问题 现场 '
  + '请不要 不要 非常 肯定 进来 回来 一次 叫啥 哪儿 结束 小时 小时候').split(' '));

function terms(text: string) {
  const values = new Set<string>();
  for (const word of text.toLowerCase().match(/[\u4e00-\u9fff]+|[a-z0-9]+/gu) || []) {
    if (/^[a-z0-9]/u.test(word)) {
      if (word.length >= 2 && word.length <= 16) values.add(word);
      continue;
    }
    const boundaries = [...segmenter.segment(word)].map(part => part.index);
    boundaries.push(word.length);
    for (let i = 0; i < boundaries.length; i++) {
      for (let j = i + 1; j < boundaries.length && boundaries[j] - boundaries[i] <= 6; j++) {
        const fragment = word.slice(boundaries[i], boundaries[j]);
        if (fragment.length >= 2 && !filler.has(fragment)) values.add(fragment);
      }
    }
  }
  return values;
}

export function titleTaste(pairs: TitlePair[], input: { topic: string; speech: string; now: number; id?: number }) {
  const topic = terms(input.topic.slice(0, 200)), speech = terms(input.speech.slice(0, 5000));
  const counts = new Map<string, number>();
  const past = pairs.filter(p => p.id !== input.id && p.published < input.now && p.after !== input.topic);
  const rows = past.map(pair => {
    const keys = [...terms(pair.before + '\n' + pair.after)].filter(t => topic.has(t) && speech.has(t));
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    return { pair, keys, moves: differences(pair) };
  });
  const ranked = rows.flatMap(row => {
    const matches = row.keys.filter(t => counts.get(t)! <= Math.max(2, past.length * .08)
      && !/^[我的你他她它有说了就都又被让很把不在要是到才还对先]|[我你的他她它了说吗呢吧呀啊哦也就都还在着有很去上是到和给又得个过不才]$/u.test(t)
      && !/^[一二三四五六七八九十两]+[次个人颗天分秒年点块]$/u.test(t)
      && !/^(?:小岁|岁己|饼干岁|转头|知道|怎么|什么|结果|看到|自己)/u.test(t))
      .sort((a, b) => b.length - a.length);
    const distinct = matches.filter((key, i) => !matches.slice(0, i).some(long => long.includes(key)));
    if (!distinct.length) return [];
    const score = distinct.map(t => Math.log((past.length + 1) / counts.get(t)!) * (t.length - 1)
      * (row.pair.after.toLowerCase().includes(t) ? 1.5 : 1))
      .sort((a,b) => b - a).slice(0, 4).reduce((a,b) => a + b, 0);
    return [{ ...row, score, matches: distinct }];
  }).sort((a,b) => b.score - a.score || b.pair.published - a.pair.published);
  const examples = ranked.slice(0, 4);
  const selected = new Set<Move>();
  const context = input.topic + '\n' + input.speech;
  const applicable: Record<Move, boolean> = {
    chat: /弹幕|观众|评论/u.test(context), detail: /[0-9]|[一二三四五六七八九十]点/u.test(context),
    dialogue: /你|大家|[?？吗]|为什么|怎么/u.test(context), voice: /我|本人|咱|哎呀|啊|呀|吧|嘛|呜/u.test(context),
    context: /[a-zA-Z]{2}|《|游戏|电影|电视剧/u.test(context), direct: true, punch: true
  };
  for (const row of examples) {
    const move = row.moves.find(m => applicable[m]);
    if (move) selected.add(move);
  }
  if (past.length >= 20) {
    const frequency = new Map<Move, number>();
    for (const { moves: hints } of rows) for (const hint of hints) frequency.set(hint, (frequency.get(hint) || 0) + 1);
    for (const [hint, count] of [...frequency].sort((a,b) => b[1] - a[1])) if (count >= 5 && applicable[hint]) selected.add(hint);
  }
  // Only repeat terms present verbatim in this transcript and used on two separate recent recordings.
  const recurring = [...new Set(ranked.flatMap(r => r.matches))].filter(t => t.length >= 3 && counts.get(t)! >= 2
    && new Set(past.filter(p => p.source && input.now - p.published <= 30 * 86400000
      && p.after.toLowerCase().includes(t)).map(p => p.source)).size >= 2)
    .sort((a,b) => b.length - a.length).filter((t,i,all) => !all.slice(0,i).some(long => long.includes(t))).slice(0, 2);
  const guidance = [...selected].slice(0, 2).map(key => moves[key]);
  if (/尺码|鞋码|几码|多大|多长|多重|[0-9]+\s*码/u.test(context)
    && /当.{1,8}用|拿.{1,12}当|用.{1,12}(?:当|做)|划.{0,2}船|装得下|坐得下/u.test(input.speech)) {
    guidance.unshift('先问日常问题，再用意想不到的用途回答。交代什么场景下把什么当成了什么，读者能想象画面就收住。数字、谁坐哪边等细节留给正片。');
  } else if (/只能.{0,14}(?:不到|不能|不会)|(?:看|刷|听)到.{1,10}(?:看|刷|听)不到/su.test(input.speech)) {
    guidance.unshift('找出一正一反的两半。试用当事人的叫法开头，再让两半的具体区别解释这个叫法。');
  } else if (/怎么读|怎么念|念错|读错/u.test(input.speech)) {
    guidance.unshift('读错字时，试把难读的原词和脱口而出的答案放在一起。先核对原词和误读，不能把字幕误识别当笑点。');
  } else if ((/称呼|改名|名字|叫(什么|啥)|叫我|我叫/u.test(input.topic) || /一直称呼|一直叫我/u.test(input.speech))
    && /称呼|名字|叫什么|叫啥|知道我叫|我叫[\p{L}]{2}/u.test(input.speech)) {
    guidance.unshift('称呼梗先说谁怎么叫我，再用半句交代这个名字怎么来的。若片内有随口自称、对方却一直照叫的反差，优先写它。无需观众认识这个名字。没有次数依据就不要写“只说过一次”。');
  } else if (/自信|高手|无敌|厉害|稳了|夸自己/u.test(context) && /死了|输了|翻车|失败|掉下去|就死/u.test(input.speech)) {
    guidance.unshift('核实自夸和失败是否确属同一次操作。若是，试着让自夸先说完，再用极短的括号交代结果，不要提前解说反转。');
  }
  return { examples, recurring, guidance };
}

export const newcomerCheck = '先让第一次刷到小岁的人只看标题，不看封面、不知道上次直播，也能听懂哪里好笑或值得看。'
  + '缺前情就用半句补足起因。专名换成陌生名字仍要能懂，不能只剩圈内暗号或笑点之后的细节。已经能懂就别多解释。';

export const titleBrief = newcomerCheck + '先问路人会在哪个词上犯迷糊，再挑一句最有现场感的话。'
  + '自然口语可以忠实压缩几句对话，留下最有辨识度的叫法和语气。不要把概括冒充逐字引语。'
  + '有时直接给答案最有趣，有时只留问题和意外反应更好。用最能传达现场的一种做主标题。备选要换看点，不要只换语序。'
  + '让熟悉她的人听出她的口气，但不要为追求辨识度删掉理解所需的前提。严肃话题不硬凑笑点。'
  + '历史偏好只指导写法，不能当作本片事实或全站流行的证据。不要硬套人设或梗，第一人称和引号必须有保留段支持。';

export function titleHints(taste: ReturnType<typeof titleTaste>) {
  return { techniques: taste.guidance, checkInRetainedSpeech: taste.recurring };
}
