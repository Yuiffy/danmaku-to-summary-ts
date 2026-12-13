export const songReviewReasons = {
  humming: '哼唱', listening: '听歌', learning: '学歌', recording: '播放录歌', other: '其他',
} as const;

export type SongReviewReason = keyof typeof songReviewReasons;

export interface SongReview {
  activityId: string;
  start: number;
  end: number;
  revision: string;
  excluded: boolean;
  reasons: SongReviewReason[];
}
