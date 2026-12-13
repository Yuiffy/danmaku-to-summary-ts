import { defaultButtonCategory, defaultButtonLabel, defaultButtonText, isSuiButtonCategory, parseSuiButtonRequest, sourceUrlForComment, validButtonWindow } from './suiButton';

test('recognizes explicit Sui button requests and preserves an optional label', () => {
  expect(parseSuiButtonRequest('@鹿饼 加入岁己按钮，叫好唐我好喜欢')).toMatchObject({ label: '好唐我好喜欢' });
  expect(parseSuiButtonRequest('这个视频好好看')).toBeUndefined();
});

test('builds safe video sources and bounded windows', () => {
  expect(sourceUrlForComment('123', 1)).toBe('https://www.bilibili.com/video/av123/');
  expect(sourceUrlForComment('123', 17)).toBeUndefined();
  expect(validButtonWindow(0, 59.4, 59.4)).toBe(true);
  expect(validButtonWindow(0, 301)).toBe(false);
  expect(defaultButtonLabel('【自用循环1分钟】好唐我好喜欢【岁己SUI】')).toBe('好唐我好喜欢');
  expect(defaultButtonCategory()).toBe('suiShortVoice');
  expect(defaultButtonText('好唐我好喜欢')).toBe('好唐我好喜欢');
  expect(isSuiButtonCategory('suiShortVoice')).toBe(true);
  expect(isSuiButtonCategory('missing')).toBe(false);
});
