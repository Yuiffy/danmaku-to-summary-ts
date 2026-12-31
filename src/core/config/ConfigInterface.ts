/**
 * 应用配置接口定义
 */

// Webhook端点配置
export interface WebhookEndpointConfig {
  enabled: boolean;
  endpoint: string;
  basePath?: string;
}

// Webhook配置
export interface WebhookConfig {
  enabled: boolean;
  port: number;
  host: string;
  endpoints: {
    ddtv: WebhookEndpointConfig;
    mikufans: WebhookEndpointConfig;
  };
  timeouts: {
    fixVideoWait: number;
    fileStableCheck: number;
    processTimeout: number;
  };
  streamMerge?: {
    enabled?: boolean;
    maxSegments?: number;
    fillGaps?: boolean;
    backupOriginals?: boolean;
    copyCover?: boolean;
    nearbySegmentRecovery?: boolean;
    nearbySegmentMaxGapSeconds?: number;
  };
  /**
   * Detect a stuck Mikufans recorder state from Bilibili's room status.
   * The monitor only sends an alert and does not change lifecycle state.
   */
  mikufansOfflineFallback?: {
    enabled?: boolean;
    pollIntervalSeconds?: number;
    offlineConfirmations?: number;
    offlineGraceSeconds?: number;
    apiTimeoutMs?: number;
  };
}

// FFmpeg配置
export interface FFmpegConfig {
  path: string;
  timeout: number;
  threads?: number;
  priority?: 'idle' | 'belowNormal' | 'normal' | 'aboveNormal' | 'high' | string;
  cpuGuard?: {
    enabled?: boolean;
    busyThreads?: number;
    busyPercentThreshold?: number;
    sampleIntervalMs?: number;
    consecutiveBusySamples?: number;
    /** Legacy waiting settings are accepted; busy work now continues with capped threads. */
    resumePercentThreshold?: number;
    waitMs?: number;
    maxWaitMs?: number;
    consecutiveIdleSamples?: number;
  };
  asrGuard?: {
    enabled?: boolean;
    claimFile?: string;
    staleMs?: number;
    pollMs?: number;
    maxWaitMs?: number;
    overlapThreads?: number;
  };
  resourcePeak?: {
    enabled?: boolean;
    sampleIntervalMs?: number;
  };
}

// 音频存储配置
export interface AudioStorageConfig {
  keepOriginalVideo: boolean;
  retentionEnabled?: boolean;
  convertAfterDays?: number;
  maxProcessAgeDays?: number | null | false;
  includeBak?: boolean;
  /** Delete old backups only after the audio-only day's merged audio is verified. */
  deleteBakAfterConversion?: boolean;
  scanIntervalHours?: number;
  maxFileAgeDays?: number | null | false;
  archiveEnabled?: boolean;
  moveToArchiveAfterDays?: number | null | false;
  archiveAfterDays?: number | null | false;
  archiveExtraDays?: number | null | false;
  archiveTargetBasePath?: string;
  deleteBakBeforeArchive?: boolean;
  /** Rooms archived without converting their recordings to audio first. */
  additionalArchiveRoomIds?: number[];
  /** Archive every numeric DDTV room directory, independently of audio conversion policy. */
  archiveAllRoomDirectories?: boolean;
  /** Additional archive rooms whose disposable videos are pruned before moving. */
  pruneNonMergedVideosBeforeArchiveRoomIds?: number[];
}

export interface AudioOutputProfileConfig {
  format?: string;
  extension?: string;
  outputSuffix?: string;
  codec?: string;
  audioCodec?: string;
  bitrate?: string;
  ffmpegArgs?: string[];
}

// 音频配置
export interface AudioConfig {
  enabled: boolean;
  audioOnlyRooms: number[];
  formats: string[];
  defaultFormat: string;
  defaultProfile?: string;
  outputProfiles?: Record<string, AudioOutputProfileConfig>;
  ffmpeg: FFmpegConfig;
  storage: AudioStorageConfig;
}

export interface AsrRoutingRule {
  match: {
    room_id?: string;
    uid?: string;
    streamer_name?: string;
    channel_id?: string;
  };
  backend: AsrBackendName;
  hotwords?: AsrHotword[];
  corrections?: AsrCorrectionsConfig;
}

export type AsrBackendName =
  | 'whisper'
  | 'sensevoice'
  | 'fun_asr_nano'
  | 'fun-asr-nano'
  | 'fun_asr_nano_vllm'
  | 'fun-asr-nano-vllm'
  | 'paraformer'
  | 'moss';

export interface AsrHotword {
  word: string;
  weight?: number;
  aliases?: string[];
  aliases_as_hotwords?: boolean;
  alias_hotwords?: boolean;
  hotword_terms?: string[];
  correction_to?: string;
  contextual_aliases?: string[];
  require_nearby?: string[];
  protect?: boolean;
}

export interface AsrCorrection {
  from: string;
  to: string;
  protect?: boolean;
}

export interface AsrContextualCorrection extends AsrCorrection {
  require_nearby: string[];
}

export type AsrCorrectionsConfig =
  | AsrCorrection[]
  | Record<string, string>
  | {
      safe?: AsrCorrection[] | Record<string, string>;
      contextual?: AsrContextualCorrection[];
    };

export interface AsrSpeakerReferenceConfig {
  speaker: string;
  audio_path: string;
  start_s?: number;
  end_s?: number;
  chunk_s?: number;
  max_chunks?: number;
  state?: string;
}

export interface PlannedSpeakerParticipantConfig {
  streamerId: string;
  displayName?: string | null;
  role?: 'host' | 'participant' | string;
  planned?: boolean;
  roomIds?: string[];
  speakerLabels?: string[];
  aliases?: string[];
  mentionLabels?: string[];
}

export interface AsrPythonRuntimeConfig {
  python_executable?: string | null;
  python_args?: string[];
  python_path_map?: Array<{ from: string; to: string }> | Record<string, string>;
  resource_guard?: AsrResourceGuardConfig;
  cpu_throttle?: boolean | AsrCpuThrottleConfig;
  resource_peak_monitor?: AsrResourcePeakMonitorConfig;
}

export interface AsrCpuThrottleConfig {
  enabled?: boolean;
  busy_percent_threshold?: number;
  resume_percent_threshold?: number;
  sample_interval_s?: number;
  check_interval_s?: number;
  wait_s?: number;
  max_wait_s?: number;
  consecutive_busy_samples?: number;
  consecutive_idle_samples?: number;
  torch_num_threads?: number;
  torch_num_interop_threads?: number;
}

export interface AsrResourceGuardConfig {
  enabled?: boolean;
  game_process_names?: string[] | string;
  process_names?: string[] | string;
  pause_when_game_running?: boolean;
  poll_interval_s?: number;
  wait_s?: number;
  max_wait_s?: number;
  priority?: 'idle' | 'belowNormal' | 'normal' | 'aboveNormal' | 'high' | string;
  eco_qos?: boolean;
  prefer_e_cores?: boolean;
  e_core_efficiency_class?: number | null;
  torch_num_threads?: number;
  torch_num_interop_threads?: number;
  claim_enabled?: boolean;
  claim_file?: string;
  claim_heartbeat_s?: number;
  soft_gpu?: AsrGpuSoftPressureConfig;
  low_impact?: AsrGpuLowImpactConfig;
}

export interface AsrGpuSoftPressureConfig {
  enabled?: boolean;
  sm_threshold?: number;
  mem_threshold?: number;
  fb_threshold_mb?: number;
  total_memory_threshold_pct?: number;
  include_total_utilization?: boolean;
}

export interface AsrGpuLowImpactConfig {
  batch_size_s?: number;
  speaker_batch_size?: number;
  emotion_batch_size_s?: number;
  yield_s?: number;
  model_load_max_wait_s?: number;
  model_load_poll_s?: number;
}

export interface AsrGpuUltraLowImpactConfig extends AsrGpuLowImpactConfig {
  max_external_util_pct?: number;
  max_memory_pct?: number;
  min_free_mb?: number;
}

export interface AsrResourcePeakMonitorConfig {
  enabled?: boolean;
  sample_interval_s?: number;
}

export interface AsrGpuThrottleConfig {
  enabled?: boolean;
  busy_sm_threshold?: number;
  busy_mem_threshold?: number;
  busy_fb_threshold_mb?: number;
  check_interval_s?: number;
  wait_s?: number;
  max_wait_s?: number;
  pmon_sample_count?: number;
  segment_paraformer?: boolean;
  hard_wait?: boolean;
  soft_gpu?: AsrGpuSoftPressureConfig;
  low_impact?: AsrGpuLowImpactConfig;
  ultra_low_impact?: AsrGpuUltraLowImpactConfig;
}

export interface AsrEmotionAnalysisConfig {
  enabled?: boolean;
  room_ids?: Array<string | number>;
  model?: string;
  device?: 'cuda' | 'cpu' | string;
  language?: string;
  chunk_s?: number;
  max_gap_s?: number;
  batch_size_s?: number;
  max_batch_chunks?: number;
  inference_batch_size?: number;
  precision?: 'bf16' | 'fp32' | string;
  tf32?: boolean;
  include_events?: boolean;
  fail_open?: boolean;
  model_load_timeout_s?: number;
  batch_timeout_s?: number;
}

export interface AsrAdaptiveSpeakerConfig {
  speaker_detection_mode?: 'auto' | 'always';
  speaker_min_segment_s?: number;
  speaker_max_segment_s?: number;
  speaker_probe_max_chunks?: number;
  speaker_probe_max_assignment_clusters?: number;
  speaker_probe_min_valid_chunks?: number;
  speaker_probe_min_speech_s?: number;
  speaker_probe_min_cluster_chunks?: number;
  speaker_probe_min_cluster_s?: number;
  speaker_probe_min_cohesion?: number;
  speaker_probe_separation_margin?: number;
  speaker_probe_fail_open?: boolean;
  speaker_full_refine_enabled?: boolean;
  speaker_full_refine_iterations?: number;
  speaker_reference_max_sample_chunks?: number;
  speaker_reference_min_support_chunks?: number;
  speaker_reference_min_support_ratio?: number;
  speaker_reference_prototype_merge_threshold?: number;
  speaker_reference_max_prototypes?: number;
  speaker_reference_prototype_min_support_chunks?: number;
  speaker_row_reference_threshold?: number;
  speaker_row_reference_margin?: number;
  speaker_row_reference_top_k?: number;
  speaker_reference_consensus_enabled?: boolean;
  speaker_reference_consensus_min_score?: number;
  speaker_reference_consensus_min_margin?: number;
  speaker_reference_consensus_min_support_chunks?: number;
  speaker_reference_consensus_min_support_ratio?: number;
  speaker_reference_consensus_min_support_mean_score?: number;
  speaker_reference_consensus_min_cluster_similarity?: number;
  speaker_reference_consensus_min_anchor_similarity?: number;
}

export interface AsrConfig {
  speaker_processing?: { mode: 'auto' | 'on' | 'off'; max_pending_jobs?: number; max_wait_s?: number };
  device_handoff?: {
    enabled: boolean;
    idle_s?: number;
    min_remaining_s?: number;
    poll_s?: number;
    gpu_util_pct?: number;
    allow_shared_gpu?: boolean;
    shared_gpu_util_pct?: number;
    gpu_busy_s?: number;
    device_cooldown_s?: number;
    gpu_memory_pct?: number;
    gpu_free_mb?: number;
    window_s?: number;
    worker_timeout_s?: number;
  };
  cpu_fallback?: {
    enabled: boolean;
    min_available_memory_gb?: number;
    torch_num_threads?: number;
    torch_num_interop_threads?: number;
    batch_size_s?: number;
    batch_size_threshold_s?: number;
    inference_batch_size?: number;
  };
  live?: {
    enabled: boolean;
    room_ids: string[];
    room_roots: Record<string, string[]>;
    python_executable?: string;
    idle_release_s?: number;
  };
  participantDiscovery?: {
    enabled?: boolean;
    visual?: {
      enabled?: boolean;
      provider?: 'daiYu' | 'tuZi';
      model?: string;
      maxFrames?: number;
      timeoutMs?: number;
      maxTokens?: number;
      reasoningEffort?: string;
    };
  };
  default_backend: AsrBackendName;
  backend?: AsrBackendName;
  moss_rollout?: {
    enabled: boolean;
    ratio: number;
    room_ids: Array<string | number>;
    eligibility?: 'speaker_enabled' | 'confirmed_multi';
  };
  moss?: AsrPythonRuntimeConfig & {
    model?: string;
    revision?: string;
    device?: string;
    chunk_seconds?: number;
    overlap_seconds?: number;
    process_timeout_s?: number;
  };
  common_hotwords?: AsrHotword[];
  corrections?: AsrCorrectionsConfig;
  routing: AsrRoutingRule[];
  whisper: {
    model: string;
    language: string;
  };
  sensevoice: AsrPythonRuntimeConfig & AsrAdaptiveSpeakerConfig & {
    model: string;
    vad_model: string;
    punc_model: string;
    spk_model?: string | null;
    language: string;
    device: 'cuda' | 'cpu' | string;
    use_itn: boolean;
    max_vad_segment_s?: number;
    merge_length_s?: number;
    process_timeout_s?: number;
    gpu_throttle?: boolean | AsrGpuThrottleConfig;
    enable_speaker: boolean;
    preset_spk_num?: number | null;
    speaker_merge_threshold?: number;
    speaker_references?: AsrSpeakerReferenceConfig[];
    speaker_reference_threshold?: number;
    speaker_reference_margin?: number;
    speaker_embedding_batch_size?: number;
  };
  fun_asr_nano: AsrPythonRuntimeConfig & AsrAdaptiveSpeakerConfig & {
    model: string;
    vad_model: string;
    punc_model?: string | null;
    spk_model?: string | null;
    language: string;
    device: 'cuda' | 'cpu' | string;
    use_itn: boolean;
    max_vad_segment_s?: number;
    merge_length_s?: number;
    process_timeout_s?: number;
    gpu_throttle?: boolean | AsrGpuThrottleConfig;
    enable_speaker: boolean;
    preset_spk_num?: number | null;
    speaker_merge_threshold?: number;
    speaker_references?: AsrSpeakerReferenceConfig[];
    speaker_reference_threshold?: number;
    speaker_reference_margin?: number;
    speaker_embedding_batch_size?: number;
  };
  fun_asr_nano_vllm: AsrPythonRuntimeConfig & AsrAdaptiveSpeakerConfig & {
    model: string;
    vad_model: string;
    punc_model?: string | null;
    spk_model?: string | null;
    language: string;
    device: 'cuda' | 'cpu' | string;
    use_itn: boolean;
    process_timeout_s?: number;
    gpu_throttle?: boolean | AsrGpuThrottleConfig;
    enable_speaker: boolean;
    preset_spk_num?: number | null;
    speaker_merge_threshold?: number;
    speaker_references?: AsrSpeakerReferenceConfig[];
    speaker_reference_threshold?: number;
    speaker_reference_margin?: number;
    speaker_embedding_batch_size?: number;
    hub?: 'ms' | 'hf' | 'modelscope' | 'huggingface' | string;
    dtype?: 'bf16' | 'fp16' | 'fp32' | string;
    tensor_parallel_size?: number;
    gpu_memory_utilization?: number;
    max_model_len?: number;
    max_new_tokens?: number;
    batch_size_s?: number;
    enforce_eager?: boolean;
  };
  paraformer: AsrPythonRuntimeConfig & AsrAdaptiveSpeakerConfig & {
    model: string;
    vad_model: string;
    punc_model: string;
    spk_model?: string | null;
    language: string;
    device: 'cuda' | 'cpu' | string;
    vad_device?: 'cuda' | 'cpu' | string;
    use_itn: boolean;
    vad_max_single_segment_time_ms?: number;
    batch_size_s?: number;
    batch_size_threshold_s?: number;
    process_timeout_s?: number;
    emotion_analysis?: AsrEmotionAnalysisConfig;
    persistent_worker?: {
      enabled?: boolean;
      startup_timeout_s?: number;
      idle_timeout_s?: number;
    };
    gpu_throttle?: boolean | AsrGpuThrottleConfig;
    enable_speaker: boolean;
    preset_spk_num?: number | null;
    speaker_merge_threshold?: number;
    speaker_references?: AsrSpeakerReferenceConfig[];
    speaker_reference_threshold?: number;
    speaker_reference_margin?: number;
    speaker_embedding_batch_size?: number;
  };
}

export interface SubtitleConfig {
  max_chars_per_line: number;
  max_chars_per_segment: number;
  min_duration: number;
  max_duration: number;
  gap_split_threshold: number;
  merge_short_segments: boolean;
  avoid_overlap: boolean;
  strip_punctuation: boolean;
}

// Gemini配置
export interface GeminiConfig {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  proxy?: string;
}

// tuZi配置
export interface TuZiConfig {
  retry?: TextRetryConfig;
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  model: string;
  textModel?: string;
  fallbackModels?: string[];
  includeBuiltInFallbackModels?: boolean;
  apiMode?: 'chatCompletions' | 'responses';
  transientMaxAttempts?: number;
  transientRetryDelayMs?: number;
  temperature?: number;
  maxTokens?: number;
  proxy?: string;
}

// OpenAI配置
export interface OpenAIConfig {
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  proxy?: string;
}

// 文本AI配置
export interface AIProviderConfig {
  type: 'openai' | 'openai-compatible' | string;
  displayName?: string;
  apiKey?: string;
  baseUrl?: string;
  baseURL?: string;
  proxy?: string;
  options?: Record<string, any>;
}

export interface ImageGenerationRouteConfig {
  enabled?: boolean;
  provider: string;
  model: string;
  flow?: 'openaiImages' | 'tuZiCompatible' | 'tuziCompatible' | 'tuzi' | string;
  maxAttempts?: number;
  timeoutMs?: number;
  timeoutSec?: number;
  size?: string;
  quality?: string;
  complexity?: 'low' | 'medium' | 'high';
  outputFormat?: string;
  responseFormat?: string;
  useTuziRetry?: boolean;
}

export interface ImageGenerationConfig {
  enabled: boolean;
  routes: ImageGenerationRouteConfig[];
  rollout?: {
    enabled: boolean;
    variants?: Array<{
      model: string;
      quality: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';
      complexity?: 'low' | 'medium' | 'high';
    }>;
  };
}
  export interface TextRetryConfig {
    maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; jitterRatio?: number;
    statusCodes?: number[]; retryConnectionErrors?: boolean;
  }
  export interface TextAIConfig {
    defaultProfile?: 'flash' | 'pro';
    profiles?: Partial<Record<'flash' | 'pro', { routes: Array<{
      provider: 'daiYu' | 'zai' | 'deepSeek' | 'tuZi'; model: string; apiMode: 'responses' | 'chatCompletions';
    }> }>>;
    retry?: TextRetryConfig;
  enabled: boolean;
  provider: 'gemini' | 'openai' | 'claude' | 'daiYu' | 'tuZi' | 'zai';
  /** Reuse one exact live-facts prefix across goodnight and comic-script requests. */
  sharedPromptCache?: {
    enabled?: boolean;
    /** Reuse accepted Responses history for matching source/model/format requests. */
    continuationEnabled?: boolean;
    explicitRolloutPercent?: number;
    ttl?: '30m';
  };
  gemini?: GeminiConfig;
  tuZi?: TuZiConfig;
  zai?: TuZiConfig;
  deepSeek?: TuZiConfig;
  daiYu?: TuZiConfig & {
    apiMode?: 'chatCompletions' | 'responses';
    fallbackProvider?: 'tuZi' | 'zai' | 'deepSeek';
    fallbackProviderModel?: string;
    fallbackProviderApiMode?: 'chatCompletions' | 'responses';
    /** daiYu 全部候选失败后的兑底链(存在时优先于 fallbackProvider) */
    fallbackChain?: Array<{
      provider: 'tuZi' | 'zai' | 'deepSeek';
      model?: string;
      apiMode?: 'chatCompletions' | 'responses';
    }>;
    thinking?: {
      enabled?: boolean;
      budgetTokens?: number;
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    };
  };
  openai?: OpenAIConfig;
  claude?: any; // 可根据需要具体化
}

// Google图像生成配置
export interface GoogleImageConfig {
  enabled: boolean;
  apiKey: string;
  model: string;
  proxy?: string;
}

export interface ComicStorytellingExperimentConfig {
  enabled: boolean;
  immersivePercent: number;
  salt?: string;
  directedScreenshots?: {
    enabled?: boolean;
    maxImages?: number;
    maxRequests?: number;
    maxFramesPerRequest?: number;
    maxTotalReferenceImages?: number;
    coverageSheetsEnabled?: boolean;
    coverageSheetMaxCandidates?: number;
    coverageSheetWidth?: number;
    maxWidth?: number;
    jpegQuality?: number;
  };
}

export interface FullLiveContextExperimentConfig {
  enabled: boolean;
  tasks: Array<'summary' | 'goodnight' | 'comic' | 'ownStreamClips'>;
  summaryDeliveryMode: 'separate' | 'attach_if_ready';
  /** Preserve the complete source using grouped speech and compact timestamps. */
  compactEvidence?: boolean;
  /** Share a strict reply/comic envelope when both use the same complete source. */
  sharedOutputCache?: boolean;
  /** Per-request explicit prompt-cache rollout for this room experiment. */
  promptCacheRolloutPercent?: number;
  /** Maximum time to delay cache-dependent work while the summary seeds the prefix. */
  cacheWarmupWaitMs?: number;
  /** Delay after goodnight completes so its shared prefix cache can propagate before summary/comic requests start. */
  cachePropagationWaitMs?: number;
  model?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Reuse an identical failed summary for this long before retrying the model. */
  failureRetryCooldownMs?: number;
  maxTokens?: number;
  thinkingBudgetTokens?: number;
  /** Generate the reply and overview together, then check their source evidence. */
  replySummary?: { enabled: boolean; sharedMaterial?: {
    enabled: boolean; maxMoments?: number; contextSeconds?: number; maxSourceChars?: number; maxSourceRatio?: number;
  } };
}

// 漫画AI配置
export interface ComicAIConfig {
  enabled: boolean;
  provider: 'python' | 'huggingface' | 'local';
  outputLockEnabled?: boolean;
  overlapClips?: boolean;
  storytellingExperiment?: ComicStorytellingExperimentConfig;
  python?: {
    script: string;
  };
  googleImage?: GoogleImageConfig;
  tuZi?: TuZiConfig;
  imageGeneration?: ImageGenerationConfig;
  huggingface?: {
    apiToken: string;
    model: string;
  };
  local?: {
    modelPath: string;
  };
  /** 漫画生成全局默认设置 */
  defaults?: {
    /** 生成图片所需的最短直播时长（分钟），默认60 */
    minDurationMinutes: number;
    /** 生成图片的概率（0.0~1.0），默认1.0 */
    generationProbability: number;
  };
}

// 房间AI配置
export interface RoomAIConfig {
  /** Named generation preset; explicit room settings override the preset. */
  generationMode?: string;
  wordLimit?: number;
  imageGeneration?: ImageGenerationConfig;
  audioOnly?: boolean;
  referenceImage?: string;
  characterDescription?: string;
  anchorName?: string;
  /** 可用于称呼主播的昵称/正式名 */
  anchorNicknames?: string[];
  fanName?: string;
  /** 主播 B站 UID (mid)，配置后延迟回复不需调 API 查询 */
  uid?: string;
  /** Whisper 排队优先级，数值越大越优先；同优先级按入队先后处理 */
  whisperPriority?: number;
  enableTextGeneration?: boolean;
  enableComicGeneration?: boolean;
  /** 是否启用延迟回复 */
  enableDelayedReply?: boolean;
  /** 生成图片所需的最短直播时长（分钟），不设置则使用全局默认值 */
  minComicDurationMinutes?: number;
  /** 生成图片的概率（0.0~1.0），不设置则使用全局默认值 */
  comicGenerationProbability?: number;
  storytellingExperiment?: Partial<ComicStorytellingExperimentConfig>;
  fullLiveContextExperiment?: FullLiveContextExperimentConfig;
}

// AI配置
export interface GenerationModeConfig {
  label?: string;
  description?: string;
  extends?: string;
  experimental?: boolean;
  settings: {
    wordLimit?: number;
    minComicDurationMinutes?: number;
    comicGenerationProbability?: number;
    imageGeneration?: Partial<ImageGenerationConfig>;
    fullLiveContextExperiment?: Omit<Partial<FullLiveContextExperimentConfig>, 'replySummary'> & {
      replySummary?: Partial<NonNullable<FullLiveContextExperimentConfig['replySummary']>>;
    };
  };
}

export interface AIConfig {
  streamerMemory?: { enabled: boolean; streamerIds: string[]; model?: string; file?: string };
  itineraryMemory?: {
    enabled: boolean;
    scope: 'selected' | 'all';
    streamerIds: string[];
    model?: string;
    directory?: string;
  };
  defaultGenerationMode?: string;
  generationModes?: Record<string, GenerationModeConfig>;
  providers?: Record<string, AIProviderConfig>;
  text: TextAIConfig;
  comic: ComicAIConfig;
  defaultNames: {
    anchor: string;
    fan: string;
  };
  roomSettings: Record<string, RoomAIConfig>;
}

// 字幕融合配置
export interface FusionConfig {
  timeWindowSec: number;
  densityPercentile: number;
  lowEnergySampleRate: number;
  myUserId: string;
  stopWords: string[];
  fillerRegex: string;
}

export interface ClipTopicsConfig {
  memeRecall?: {
    enabled?: boolean;
    contextSeconds?: number;
    rules?: Array<{ id: string; keyword: string; forms: string[]; targetNames?: string[]; roomIds?: string[] }>;
  };
  editorialStyles?: { enabled?: boolean; mode?: 'auto' | 'ordinary' | 'highlight_first' | 'precision'; opManifest?: string; opManifests?: string[];
    requirePrecision?: boolean; precisionConcurrency?: number };
  enabled: boolean;
  mode: 'local_review' | string;
  keywords: string[];
  aiModel?: string;
  ignoredRoomIds?: string[];
  prePaddingSeconds: number;
  postPaddingSeconds: number;
  contextPrePaddingSeconds?: number;
  contextPostPaddingSeconds?: number;
  maxSegmentsPerBurst?: number;
  minClipSeconds?: number;
  boundaryEndExtensionSeconds?: number;
  boundarySilenceGapSeconds?: number;
  preferredClipSeconds?: number;
  maxClipSeconds: number;
  editorial?: {
    enabled?: boolean;
    maxGroupSeconds?: number;
    maxEvidenceChars?: number;
  };
  review?: {
    modelProfile?: 'flash' | 'pro';
    enabled?: boolean;
    mode?: 'shadow' | 'preflight';
    strategy?: 'single' | 'staged' | 'audited';
    concurrency?: 1 | 2;
    qualityRules?: boolean;
    auditModel?: string;
    auditReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    verifiedFactsPath?: string;
    model?: string;
    reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    maxOutputTokens?: number;
    maxDanmakuRows?: number;
    maxEvidenceChars?: number;
    timeoutMs?: number;
  };
  mergeGapSeconds: number;
  burnSubtitles: boolean;
  ffmpegTimeoutMs?: number;
  outputDirName: string;
  archiveSourceRoot?: string;
  activeOutputRoot?: string;
  backgroundQueue?: {
    separateArchives?: boolean;
    enabled?: boolean;
    directory?: string;
    pollMs?: number;
    idleGraceMs?: number;
    staleLockMs?: number;
  };
  tags?: string[];
  extraTags: string[];
  autoUpload: {
    enabled: boolean;
  };
  notify: {
    enabled: boolean;
    includeSubtitleContext?: boolean;
    subtitleContextLines?: number;
    includeDanmakuContext?: boolean;
    maxDanmakuLines?: number;
    danmakuContextSeconds?: number;
  };
}

// 存储配置
export interface StorageConfig {
  basePath: string;
  tempPath: string;
  outputPath: string;
  cleanup: {
    enabled: boolean;
    intervalHours: number;
    maxAgeDays: number;
  };
}

// 延迟回复配置
export interface DelayedReplyConfig {
  /** 是否启用延迟回复 */
  enabled: boolean;
  /** 延迟时间（分钟） */
  delayMinutes: number;
  /** 最大重试次数 */
  maxRetries: number;
  /** 重试延迟（分钟） */
  retryDelayMinutes: number;
  maxTaskAgeHours?: number;
  /** 将每条晚安回复集中发布到一个固定动态，便于统一查看 */
  summaryDynamic?: {
    enabled: boolean;
    dynamicId: string;
  };
}

// 弹幕风控监控配置
export interface DanmuRiskControlConfig {
  /** 是否启用弹幕风控监控 */
  enabled: boolean;
  /** 本地录播日志读取间隔（毫秒），默认 1800000 (30分钟)，不请求 B 站 */
  intervalMs: number;
  /** 留空时从 recorder-watchdog 的当前进程路径定位 logs 目录 */
  logDirectory?: string;
  /** 录播进程身份来源，默认 data/runtime/recorder_watchdog.state.json */
  recorderStatePath?: string;
  /** 告警、待发通知和日志位置的本地持久化文件 */
  monitorStatePath?: string;
  /** 要监控的房间ID列表 */
  roomIds: string[];
  /** 通知冷却时间（毫秒），同一房间在此时间内不重复通知，默认 1800000 (30分钟) */
  notifyCooldownMs: number;
}

// B站配置
export interface BilibiliConfig {
  enabled: boolean;
  cookie?: string;
  csrf?: string;
  ac_time_value?: string;
  acTimeValue?: string;
  upload?: {
    /** 创作中心合集分区 ID（用于投稿后加入合集）。 */
    collectionSectionId?: number | null;
    /** @deprecated Use collectionSectionId. */
    collectionSeriesId?: number | null;
    /** 按主播来源选择合集；seasonId 是 B 站页面展示的合集 ID，sectionId 用于投稿接口。 */
    collectionRouting?: {
      sui?: {
        seasonId?: number | null;
        sectionId?: number | null;
        roomIds?: Array<string | number>;
        markers?: string[];
      };
      other?: {
        seasonId?: number | null;
        sectionId?: number | null;
      };
      default?: {
        seasonId?: number | null;
        sectionId?: number | null;
      };
    };
  };
  polling: {
    interval: number;
    maxRetries: number;
    retryDelay: number;
  };
  anchors: Record<string, {
    uid: string;
    name: string;
    roomId?: string;
    enabled: boolean;
    delayedReplyEnabled?: boolean;
  }>;
  delayedReply: DelayedReplyConfig;
  danmuRiskControl?: DanmuRiskControlConfig;
}

// 企业微信配置
export interface WeChatWorkConfig {
  /** 企业微信机器人webhook URL */
  webhookUrl?: string;
}

/** Complete per-stream performances and viewing sessions, published as multipart archives. */
export interface StreamActivityClipsConfig {
  enabled: boolean;
  detectionMode?: 'summary' | 'standalone_scan';
  roomIds: Array<string | number>;
  outputDirName?: string;
  chunkSeconds?: number;
  contextSeconds?: number;
  maxEvidenceChars?: number;
  ai?: { model?: string; boundaryModel?: string; timeoutMs?: number; maxTokens?: number };
  verification?: { enabled?: boolean; modelProfile?: 'flash' | 'pro'; provider?: 'tuZi' | 'gemini' | 'daiYu' | 'zai' | 'deepSeek'; apiMode?: 'gemini_native' | 'openai_chat'; model?: string; contextSeconds?: number; maxAudioSeconds?: number; timeoutMs?: number;
    boundaryContextSeconds?: number; batchMaxEvents?: number; batchMaxAudioSeconds?: number; maxBatchRequests?: number; boundaryTimeoutMs?: number;
    preludeReviewVersion?: 3;
    nativeListening?: { version: 1; protocolVersion?: 2 | 3; model: string } };
  songs?: { enabled?: boolean; identifyNames?: boolean; paddingSeconds?: number; tid?: number; tags?: string[];
    collection?: { seasonId?: number | null; sectionId?: number | null } };
  watch?: { enabled?: boolean; targetPartSeconds?: number; maxPartSeconds?: number; tid?: number; tags?: string[];
    blackAlignment?: { enabled?: boolean; region?: [number, number, number, number]; searchSeconds?: number;
      minBlackSeconds?: number; maxBlackSeconds?: number; pixelThreshold?: number; pictureThreshold?: number; minPartSeconds?: number;
      cadence?: { enabled?: boolean; bootstrapSeconds?: number; minPeriodSeconds?: number; maxPeriodSeconds?: number;
        searchSeconds?: number; recoverySeconds?: number; seeds?: [number, number] } };
    collection?: { seasonId?: number | null; sectionId?: number | null } };
}

/** Complete allowlisted gameplay, with optional external subtitles and account-aware grouping. */
export interface StreamGameClipsConfig {
  enabled: boolean;
  roomIds: Array<string | number>;
  outputDirName?: string;
  chunkSeconds?: number;
  contextSeconds?: number;
  maxEvidenceChars?: number;
  targetPartSeconds?: number;
  maxPartSeconds?: number;
  maxSingleVideoSeconds?: number;
  maxPartsPerSubmission?: number;
  autoUpload?: boolean;
  authorizationNote?: string;
  ai?: { model?: string; boundaryEvidenceMethod?: 'native_audio' | 'independent_local_asr';
    boundaryModel?: string; boundaryProvider?: 'tuZi' | 'gemini' | 'daiYu';
    boundaryApiMode?: 'gemini_native' | 'openai_chat'; frameModel?: string; frameProvider?: 'tuZi' | 'gemini' | 'daiYu';
    frameModelProfile?: 'flash' | 'pro'; boundaryModelProfile?: 'flash' | 'pro';
    frameApiMode?: 'gemini_native' | 'openai_chat'; timeoutMs?: number; maxTokens?: number };
  visual?: { provider?: 'tuZi' | 'gemini' | 'daiYu'; apiMode?: 'gemini_native' | 'openai_chat'; model?: string;
    sampleSeconds?: number; aiSampleSeconds?: number; aiOtherSampleSeconds?: number; aiBoundaryPaddingSeconds?: number;
    maxFramesPerBatch?: number; timeoutMs?: number;
    localEvidence?: { sceneCutThreshold?: number; deathThreshold?: number; deathMinGapSeconds?: number } };
  games: Array<{ id: string; name: string; aliases: string[]; tid?: number; tags?: string[];
    collection?: { seasonId?: number | null; sectionId?: number | null } }>;
}

export interface RecorderStallDiagnosticsConfig {
  /** 是否在 SessionStarted 后自动诊断迟迟没有 FileOpening 的录制会话。 */
  enabled?: boolean;
  /** 等待 FileOpening 的秒数，默认 480。 */
  delaySeconds?: number;
  /** 相对 storage.tempPath 的诊断输出目录，也可以填写绝对路径。 */
  outputDirectory?: string;
  /** 是否在诊断触发时自动采集 BililiveRecorder 进程完整 dump，默认开启。 */
  includeProcessDump?: boolean;
  /** 采集 dotnet-dump 后是否自动导出 clrstack/clrthreads，默认开启。 */
  analyzeDump?: boolean;
  /** auto、dotnet-dump 或 procdump。 */
  dumpTool?: string;
  /** 可选的 dump 工具绝对路径。 */
  dumpToolPath?: string;
  /** dump 工具最长运行秒数。 */
  dumpTimeoutSeconds?: number;
  /** BililiveRecorder 日志目录；为空时自动搜索。 */
  logDirectory?: string;
  /** 每个日志文件最多读取的尾部字节数。 */
  maxLogBytes?: number;
  /** 录播目录最多记录多少个匹配文件。 */
  maxFileEntries?: number;
}

// 监控配置
export interface MonitoringConfig {
  enabled: boolean;
  recorderStallDiagnostics?: RecorderStallDiagnosticsConfig;
  processingAlerts?: {
    enabled: boolean;
    cpuHighPercent: number;
    mergeSlowSeconds: number;
    screenshotSlowSeconds: number;
    asrSlowSeconds: number;
    /** StreamStarted 后多久仍未见 SessionStarted/FileOpening 时告警。 */
    streamStartNoFileOpeningSeconds: number;
    /** StreamEnded 后等待迟到 FileClosed/片段事件的告警宽限。 */
    streamEndNoSegmentGraceSeconds: number;
    /** 正常收尾等待结束后，再给 watchdog 的额外宽限。 */
    finalizationWatchdogGraceSeconds: number;
    cooldownMs: number;
  };
  metrics: {
    enabled: boolean;
    port: number;
  };
  health: {
    enabled: boolean;
    endpoint: string;
  };
}

// 应用基础配置
export interface AppConfig {
  recordingEvents?: import('../media/RecordingEvent').RecordingEvent[];
  app: {
    name: string;
    version: string;
    environment: 'development' | 'staging' | 'production';
    logLevel: 'error' | 'warn' | 'info' | 'debug';
  };
  webhook: WebhookConfig;
  audio: AudioConfig;
  asr: AsrConfig;
  subtitle: SubtitleConfig;
  ai: AIConfig;
  fusion: FusionConfig;
  clipTopics: ClipTopicsConfig;
  clipMediaReview?: { songAudio?: boolean; automaticAudio?: boolean; videoRead?: 'auto' | 'off'; maxAudioSeconds?: number;
    finalMode?: 'selective' | 'full'; maxFinalReviewsPerStage?: number };
  streamActivityClips?: StreamActivityClipsConfig;
  streamGameClips?: StreamGameClipsConfig;
  storage: StorageConfig;
  monitoring: MonitoringConfig;
  bilibili: BilibiliConfig;
  wechatWork: WeChatWorkConfig;
}

// 配置验证结果
export interface ValidationResult {
  valid: boolean;
  errors: Array<{
    path: string;
    message: string;
    type: string;
  }>;
  config: AppConfig | null;
}

// 配置加载选项
export interface ConfigLoaderOptions {
  configPath?: string;
  environment?: string;
  validate?: boolean;
}
