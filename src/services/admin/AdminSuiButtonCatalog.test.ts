import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AdminSuiButtonCatalog } from './AdminSuiButtonCatalog';

test('lists groups and supports empty group management', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sui-button-catalog-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/voices.json'), JSON.stringify({ voices: [{ categoryName: 'short', categoryDescription: { 'zh-CN': '短句' }, voiceList: [] }] }));
    const catalog = new AdminSuiButtonCatalog(root);
    expect(catalog.view().categories[0].count).toBe(0);
    catalog.addGroup({ key: 'eventVoice', label: '活动语音' });
    expect(catalog.view().categories.map(group => group.categoryName)).toEqual(['short', 'eventVoice']);
    catalog.removeGroup('eventVoice');
    expect(catalog.view().categories.map(group => group.categoryName)).toEqual(['short']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
