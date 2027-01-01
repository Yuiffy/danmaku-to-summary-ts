import type { PrecisionState } from '../../core/admin/contracts';
import { precisionResult } from './precisionResults';

const preview: PrecisionState = {
  eligible: true, mark: null,
  preview: { available: true, stale: false, key: 'first-show', completedAt: '2027-01-01' },
};

describe('精切结果展示', () => {
  it('原片已投稿或标记待精切均不代表另有精切稿', () => {
    const original = { id: 3, status: 'uploaded', precisionMarked: true, precisionEdits: [] };
    expect(precisionResult(original)).toBeUndefined();
    expect(precisionResult(original, { eligible: true, mark: { key: 'a', note: '', markedAt: '', stale: false } })).toBeUndefined();
  });

  it('列表和详情能分别识别独立样片，链接指向原片的精切预览', () => {
    expect(precisionResult({ id: 5, precisionPreview: true })?.label).toBe('已精切');
    expect(precisionResult({ id: 5 }, preview)).toMatchObject({
      label: '已精切', versions: [],
      preview: { stale: false, href: '/api/admin/clips/5/assets/precision-preview?v=first-show' },
    });
    const old = precisionResult({ id: 5 }, {
      ...preview, preview: { ...preview.preview!, available: false, stale: true },
    });
    expect(old?.preview?.stale).toBe(true);
    expect(old?.preview?.href).toBeUndefined();
  });

  it('未进入精切标记流程的待切原片也能打开已登记的精切稿', () => {
    const original = { id: 6, status: 'pending_cut', precisionEdits: [{ id: 17, title: '精切新稿' }] };
    expect(precisionResult(original)).toMatchObject({
      label: '已精切', versions: [{ id: 17, title: '精切新稿', href: '/?clip=17#review', submission: undefined }],
    });
    expect(original.status).toBe('pending_cut');
  });

  it('并列展示样片和所有精切稿，仅有回执的稿件带 BV 链接', () => {
    const original = { id: 8, status: 'needs_review', precisionMarked: true, precisionEdits: [
      { id: 18, title: '待审核', bvid: ' ' },
      { id: 19, title: '已提交', bvid: 'BV1Ab4y1C7zy' },
    ] };
    const result = precisionResult(original, preview);
    expect(result?.label).toBe('精切已投稿');
    expect(result?.preview?.href).toContain('/clips/8/');
    expect(result?.versions).toHaveLength(2);
    expect(result?.versions[0].submission).toBeUndefined();
    expect(result?.versions[1]).toMatchObject({
      href: '/?clip=19#review', submission: { bvid: 'BV1Ab4y1C7zy', href: 'https://www.bilibili.com/video/BV1Ab4y1C7zy/' },
    });
    expect(original.status).toBe('needs_review');
  });
});
