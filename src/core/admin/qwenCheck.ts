import { AdminJob } from './contracts';

export interface CheckWindow { start: number; end: number; text: string }
export interface QwenView {
  revision: string;
  job?: Pick<AdminJob, 'status' | 'output'>;
  rows?: (CheckWindow & { heard: string; different: boolean })[];
}
