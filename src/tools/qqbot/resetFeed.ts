import { qqResetNotice, QQResetNotice } from '../../services/qqbot/QQReset';

export async function fetchQQReset(signal: AbortSignal, transport = fetch): Promise<QQResetNotice> {
  const response = await transport('https://tibosay.com/api/codex/v1/status', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), redirect: 'error'
  });
  if (!response.ok) throw new Error('Reset feed unavailable');
  return qqResetNotice(await response.json(), Date.now());
}

export function watchQQResets(images: { resetNotice?: QQResetNotice }) {
  const controller = new AbortController();
  const refresh = async () => {
    try {
      const notice = await fetchQQReset(controller.signal);
      images.resetNotice = notice;
      console.info(JSON.stringify({ event: 'qq_reset_feed', pid: process.pid, ...notice }));
    } catch {
      if (!controller.signal.aborted) console.warn('QQ reset feed unavailable');
    }
  };
  void refresh();
  const timer = setInterval(refresh, 15 * 60000);
  timer.unref();
  return () => { clearInterval(timer); controller.abort(); };
}
