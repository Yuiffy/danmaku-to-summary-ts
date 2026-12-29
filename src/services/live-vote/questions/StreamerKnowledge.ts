/** Maintained broadcaster facts confirmed by the operator; not inferred from audience messages. */
const KNOWLEDGE = [{
  roomId: '25788785', name: '岁己SUI', updatedOn: '2026-10-29', provenance: '用户明确确认的常识，非逐字录播引文',
  facts: [{ id: 'work-rest-cycle', text: '通常上五休一：连续直播5天后休息1天，每6天一轮，不是每周固定某个星期几休息。',
    workDays: 5, restDays: 1, cycleDays: 6,
    limits: '常规节奏可能因请假、加播或调休改变。推算具体日期须核对最近一次休息日或连续直播日期，优先采用较新的明确安排，并在长短答中标明预计/按惯例推算。' },
  { id: 'audience-speech-reactions', updatedOn: '2026-12-20',
    text: '岁己房间“说藏话了”常指“说脏话了”。问这类记录先查弹幕“说藏话”“说脏话”“讲藏话”，按同段聚合，再回查同录制稍早的字幕。',
    limits: '弹幕提醒不证明本人说过。明确问语言、方言或藏语时按原义理解。' }]
}];

export function streamerKnowledge(roomIds: readonly string[], question = ''): string {
  const entries = KNOWLEDGE.filter(entry => roomIds.includes(entry.roomId));
  const hints: string[] = [];
  if (/型号|品牌|牌子|哪款|哪一款|什么|哪种|配置|同款|用的啥|买的啥/u.test(question)) {
    const sui = roomIds.includes('25788785');
    if (sui && /笔记本|游戏本|拯救者|[yr]7000/iu.test(question)) {
      hints.push('笔记本：字幕搜“我是y七零零零x”“联想y七零零零x”，核对2026-09-13和11-26，年份款式另查。');
    }
    if (sui && /椅子|电脑椅|电竞椅|工学椅|办公椅|座椅/u.test(question)) {
      hints.push('电脑椅：查2026-12-02字幕“有人问我椅子”，展开上下文区分本人和观众所购版本。另查同日弹幕“OC1”，仅作猜测。');
    }
  }
  const guidance = hints.length ? '岁己SUI检索线索（不是证据）：逐件调用search_recordings，优先本人自述，检查后续更换。仅弹幕提及须标明未确认。' + hints.join('') : '';
  return entries.length ? `维护的主播常识（仅适用于对应房间；不是本周日程公告，也不能冒充主播原话）：${JSON.stringify(entries)}${guidance}` : '';
}
