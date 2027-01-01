const fs = require('fs');
const path = require('path');
const Joi = require('joi');
const configLayers = require('./workflow-runtime').loadWorkflow('config/layers');
const findSecretsPath = () => configLayers.findSecretsPath();
const EditorialStylesSchema = Joi.object({ enabled: Joi.boolean(), requirePrecision: Joi.boolean(),
    precisionConcurrency: Joi.number().integer().min(1).max(3),
    mode: Joi.string().valid('auto', 'ordinary', 'highlight_first', 'precision'), opManifest: Joi.string(),
    opManifests: Joi.array().items(Joi.string().trim().min(1)).min(1).unique() });

/**
 * 统一配置加载器
 * 使用 Joi 进行类型定义和验证
 */

// 缓存配置，避免重复读取
let cachedConfig = null;

// ============================================================================
// Schema 定义
// ============================================================================

const RoomSettingsSchema = Joi.object({
    anchorName: Joi.string().optional(),
    fanName: Joi.string().optional(),
    wordLimit: Joi.number().optional()
}).pattern(Joi.string(), Joi.any());

const TextRetrySchema = Joi.object({
    maxAttempts: Joi.number().integer().min(1).max(5),
    baseDelayMs: Joi.number().integer().min(0).max(60000),
    maxDelayMs: Joi.number().integer().min(0).max(60000),
    jitterRatio: Joi.number().min(0).max(1),
    statusCodes: Joi.array().items(Joi.number().integer().min(400).max(599)),
    retryConnectionErrors: Joi.boolean()
});

const AISchema = Joi.object({
    providers: Joi.object().pattern(
        Joi.string(),
        Joi.object({
            type: Joi.string().default('openai'),
            displayName: Joi.string().optional(),
            apiKey: Joi.string().allow('').default(''),
            baseUrl: Joi.string().allow('').optional(),
            baseURL: Joi.string().allow('').optional(),
            proxy: Joi.string().allow('', null).default(''),
            options: Joi.object().unknown(true).optional()
        }).unknown(true)
    ).default({}),
    text: Joi.object({
        defaultProfile: Joi.string().valid('flash', 'pro'),
        profiles: Joi.object().pattern(Joi.string().valid('flash', 'pro'), Joi.object({
            routes: Joi.array().min(1).items(Joi.object({ provider: Joi.string().valid('daiYu', 'zai', 'deepSeek', 'tuZi').required(),
                model: Joi.string().pattern(/^[a-zA-Z0-9._-]+$/u).required(),
                apiMode: Joi.string().valid('responses', 'chatCompletions').required() })).required()
        })),
        retry: TextRetrySchema.optional(),
        enabled: Joi.boolean().default(true),
        provider: Joi.string().default('daiYu'),
        sharedPromptCache: Joi.object({
            enabled: Joi.boolean().default(true),
            explicitRolloutPercent: Joi.number().min(0).max(100).default(0),
            ttl: Joi.string().valid('30m').default('30m')
        }).default(),
        gemini: Joi.object({
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            model: Joi.string().default('gemini-3-flash-preview'),
            temperature: Joi.number().default(0.7),
            maxTokens: Joi.number().default(100000),
            proxy: Joi.string().allow('', null).default('')
        }).default(),
        tuZi: Joi.object({
            retry: TextRetrySchema.optional(),
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            baseUrl: Joi.string().default('https://api.tu-zi.com'),
            model: Joi.string().default('gemini-3-flash-preview'),
            fallbackModels: Joi.array().items(Joi.string()).default(['gemini-3-flash-preview']),
            temperature: Joi.number().default(0.7),
            maxTokens: Joi.number().default(100000),
            proxy: Joi.string().allow('', null).default('')
        }).default(),
        zai: Joi.object({
            retry: TextRetrySchema.optional(),
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            baseUrl: Joi.string().default('https://open.bigmodel.cn/api/paas/v4'),
            model: Joi.string().default('glm-5.3-flash'),
            temperature: Joi.number().default(0.1),
            maxTokens: Joi.number().default(2000),
            proxy: Joi.string().allow('', null).default('')
        }).default(),
        daiYu: Joi.object({
            retry: TextRetrySchema.optional(),
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            baseUrl: Joi.string().default('http://localhost:8080'),
            apiMode: Joi.string().valid('chatCompletions', 'responses').default('chatCompletions'),
            model: Joi.string().default('gpt-6-luna'),
            fallbackModels: Joi.array().items(Joi.string()).default(['gemini-3-flash-preview']),
            thinking: Joi.object({
                enabled: Joi.boolean().default(true),
                budgetTokens: Joi.number().integer().min(1024).default(10000),
                reasoningEffort: Joi.string()
                    .valid('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
                    .default('high')
            }).default(),
            temperature: Joi.number().default(0.7),
            maxTokens: Joi.number().default(100000),
            proxy: Joi.string().allow('', null).default('')
        }).default()
    }).default(),
    comic: Joi.object({
        enabled: Joi.boolean().default(true),
        provider: Joi.string().default('python'),
        overlapClips: Joi.boolean().default(false),
        python: Joi.object({
            script: Joi.string().default('ai_comic_generator.py')
        }).default(),
        googleImage: Joi.object({
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            model: Joi.string().default('imagen-3.0-generate-001'),
            proxy: Joi.string().allow('', null).default('')
        }).default(),
        tuZi: Joi.object({
            enabled: Joi.boolean().default(true),
            apiKey: Joi.string().allow('').default(''),
            baseUrl: Joi.string().default('https://api.tu-zi.com'),
            model: Joi.string().default('dall-e-3'),
            proxy: Joi.string().allow('', null).default('')
        }).default(),
        imageGeneration: Joi.object({
            enabled: Joi.boolean().default(true),
            rollout: Joi.object({
                enabled: Joi.boolean().default(false),
                variants: Joi.array().items(Joi.object({
                    model: Joi.string().required(),
                    quality: Joi.string().valid('low', 'medium', 'high', 'xhigh', 'max', 'auto').required(),
                    complexity: Joi.string().valid('low', 'medium', 'high').optional()
                })).min(1).required()
            }).optional(),
            routes: Joi.array().items(Joi.object({
                enabled: Joi.boolean().default(true),
                provider: Joi.string().required(),
                model: Joi.string().default('gpt-image-2'),
                flow: Joi.string().valid('openaiImages', 'tuZiCompatible', 'tuziCompatible', 'tuzi').default('openaiImages'),
                maxAttempts: Joi.number().integer().min(1).default(1),
                timeoutMs: Joi.number().integer().min(1).optional(),
                timeoutSec: Joi.number().integer().min(1).optional(),
                size: Joi.string().default('1:1'),
                quality: Joi.string().default('high'),
                complexity: Joi.string().valid('low', 'medium', 'high').optional(),
                outputFormat: Joi.string().default('png'),
                responseFormat: Joi.string().default('b64_json'),
                useTuziRetry: Joi.boolean().default(false)
            }).unknown(true)).default([])
        }).default()
    }).default(),
    defaultNames: Joi.object({
        anchor: Joi.string().default('主播'),
        fan: Joi.string().default('粉丝')
    }).default(),
    defaultWordLimit: Joi.number().default(100),
    tuZiBalance: Joi.object({
        enabled: Joi.boolean().default(true),
        accessToken: Joi.string().allow('').default(''),
        newApiUser: Joi.string().allow('').default(''),
        lowBalanceThreshold: Joi.number().default(5),
        notifyOnSuccess: Joi.boolean().default(true),
        alertCooldownMinutes: Joi.number().default(30),
        stateFile: Joi.string().allow('').optional()
    }).default(),
    roomSettings: Joi.object().pattern(Joi.string(), RoomSettingsSchema).default()
}).default();

const ConfigSchema = Joi.object({
    clipCuration: Joi.object({
        enabled: Joi.boolean(), roomIds: Joi.array().items(Joi.string()).min(1).unique(), includeKeywordTopics: Joi.boolean(),
        minScore: Joi.number().integer().min(0).max(100), maxStandalone: Joi.number().integer().min(1).max(5),
        maxCandidates: Joi.number().integer().min(1).max(100), maxSearchResults: Joi.number().integer().min(1).max(5),
        maxSearchQueries: Joi.number().integer().min(1).max(6),
        candidateConcurrency: Joi.number().integer().min(1).max(4),
        preUploadSearchQuery: Joi.string().min(3).max(80),
        supportActions: Joi.array().items(Joi.string().valid('like', 'favorite', 'repost')).unique(), favoriteFolderId: Joi.string().pattern(/^[1-9]\d*$/u),
        maxSupportPerDay: Joi.number().integer().min(0).max(20), supportIntervalSeconds: Joi.number().integer().min(30).max(86400)
    }),
    app: Joi.object({
        name: Joi.string().default('danmaku-to-summary'),
        version: Joi.string().default('0.2.0'),
        environment: Joi.string().default('development'),
        logLevel: Joi.string().default('info')
    }).default(),
    webhook: Joi.object({
        enabled: Joi.boolean().default(true),
        port: Joi.number().default(15121),
        host: Joi.string().default('localhost'),
        endpoints: Joi.object({
            ddtv: Joi.object({
                enabled: Joi.boolean().default(true),
                endpoint: Joi.string().default('/ddtv')
            }).default(),
            mikufans: Joi.object({
                enabled: Joi.boolean().default(true),
                endpoint: Joi.string().default('/mikufans'),
                basePath: Joi.string()
            }).default()
        }).default(),
        timeouts: Joi.object({
            fixVideoWait: Joi.number().default(30000),
            fileStableCheck: Joi.number().default(30000),
            processTimeout: Joi.number().default(1800000)
        }).default()
    }).default(),
    audio: Joi.object({
        enabled: Joi.boolean().default(true),
        audioOnlyRooms: Joi.array().items(Joi.number()).default([]),
        formats: Joi.array().items(Joi.string()).default(['.m4a', '.aac', '.mp3', '.wav', '.ogg', '.flac', '.opus']),
        defaultFormat: Joi.string().default('.opus'),
        defaultProfile: Joi.string().default('opus48k'),
        outputProfiles: Joi.object().pattern(Joi.string(), Joi.object({
            format: Joi.string().optional(),
            extension: Joi.string().optional(),
            outputSuffix: Joi.string().allow('').optional(),
            codec: Joi.string().optional(),
            audioCodec: Joi.string().optional(),
            bitrate: Joi.string().optional(),
            ffmpegArgs: Joi.array().items(Joi.string()).optional()
        }).unknown(true)).default({
            opus48k: {
                format: '.opus',
                ffmpegArgs: ['-c:a', 'libopus', '-b:a', '48k']
            },
            aac64k: {
                format: '.m4a',
                outputSuffix: '_64k',
                ffmpegArgs: ['-c:a', 'aac', '-b:a', '64k']
            }
        }),
        ffmpeg: Joi.object({
            path: Joi.string().default('ffmpeg'),
            timeout: Joi.number().default(300000),
            threads: Joi.number().integer().min(0).default(2),
            priority: Joi.string().valid('idle', 'belowNormal', 'normal', 'aboveNormal', 'high').default('belowNormal')
        }).default(),
        storage: Joi.object({
            keepOriginalVideo: Joi.boolean().default(false),
            retentionEnabled: Joi.boolean().default(true),
            convertAfterDays: Joi.number().default(3),
            maxProcessAgeDays: Joi.number().allow(null, false).default(null),
            includeBak: Joi.boolean().default(false),
            deleteBakAfterConversion: Joi.boolean().default(false),
            scanIntervalHours: Joi.number().default(24),
            maxFileAgeDays: Joi.number().allow(null, false).default(null),
            archiveEnabled: Joi.boolean().default(true),
            moveToArchiveAfterDays: Joi.number().allow(null, false).default(33),
            archiveAfterDays: Joi.number().allow(null, false).default(33),
            archiveExtraDays: Joi.number().allow(null, false).default(30),
            archiveTargetBasePath: Joi.string().default('E:/EFiles/Evideo/DDTV录播-E'),
            deleteBakBeforeArchive: Joi.boolean().default(true),
            additionalArchiveRoomIds: Joi.array().items(Joi.number().integer().positive()).default([]),
            archiveAllRoomDirectories: Joi.boolean().default(false),
            pruneNonMergedVideosBeforeArchiveRoomIds: Joi.array().items(Joi.number().integer().positive()).default([])
        }).default()
    }).default(),
    ai: AISchema,
    fusion: Joi.object({
        timeWindowSec: Joi.number().default(30),
        densityPercentile: Joi.number().default(0.35),
        lowEnergySampleRate: Joi.number().default(0.1),
        myUserId: Joi.string().default('14279'),
        stopWords: Joi.array().items(Joi.string()).default(['晚上好', '晚安', '来了', '打call', '拜拜', '卡了', '嗯', '好', '草', '哈哈', '确实', '牛', '可爱']),
        fillerRegex: Joi.string().default('^(呃|那个|就是|然后|哪怕|其实|我觉得|算是|哎呀|有点|怎么说呢|所以|这种|啊|哦)+')
    }).default(),
    clipTopics: Joi.object({
        editorialStyles: EditorialStylesSchema,
        enabled: Joi.boolean().default(false),
        mode: Joi.string().default('local_review'),
        keywords: Joi.array().items(Joi.string()).default(['岁己', '小岁', '小岁姐', '岁己姐', '饼干岁', 'SUI']),
        aiModel: Joi.string().default('gpt-6-luna'),
        ignoredRoomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).default([]),
        prePaddingSeconds: Joi.number().default(20),
        postPaddingSeconds: Joi.number().default(35),
        contextPrePaddingSeconds: Joi.number().default(180),
        contextPostPaddingSeconds: Joi.number().default(300),
        maxSegmentsPerBurst: Joi.number().integer().min(1).default(200),
        minClipSeconds: Joi.number().default(30),
        boundaryEndExtensionSeconds: Joi.number().default(60),
        boundarySilenceGapSeconds: Joi.number().default(3),
        preferredClipSeconds: Joi.number().min(1).default(180),
        maxClipSeconds: Joi.number().min(1).default(480),
        editorial: Joi.object({
            enabled: Joi.boolean().default(true),
            maxGroupSeconds: Joi.number().min(1).default(1800),
            maxEvidenceChars: Joi.number().integer().min(1).default(80000)
        }).default(),
        review: Joi.object({
            modelProfile: Joi.string().valid('flash', 'pro'),
            enabled: Joi.boolean().default(false),
            mode: Joi.string().valid('shadow', 'preflight').default('shadow'),
            strategy: Joi.string().valid('single', 'staged', 'audited').default('single'),
            concurrency: Joi.number().integer().min(1).max(2),
            qualityRules: Joi.boolean().default(false),
            auditModel: Joi.string().optional(),
            auditReasoningEffort: Joi.string().valid('low', 'medium', 'high', 'xhigh', 'max').optional(),
            verifiedFactsPath: Joi.string().optional(),
            model: Joi.string().optional(),
            reasoningEffort: Joi.string().valid('low', 'medium', 'high', 'xhigh', 'max').default('max'),
            maxOutputTokens: Joi.number().integer().min(1024).max(128000).default(24000),
            maxDanmakuRows: Joi.number().integer().min(0).max(1000).default(120),
            maxEvidenceChars: Joi.number().integer().min(1).default(40000),
            transientMaxAttempts: Joi.number().integer().min(1).max(3).default(2),
            timeoutMs: Joi.number().integer().min(1000).default(120000)
        }).default(),
        mergeGapSeconds: Joi.number().default(45),
        burnSubtitles: Joi.boolean().default(true),
        ffmpegTimeoutMs: Joi.number().integer().min(1000).default(600000),
        outputDirName: Joi.string().default('topic_clips'),
        archiveSourceRoot: Joi.string().allow('').default(''),
        activeOutputRoot: Joi.string().allow('').default(''),
        backgroundQueue: Joi.object({
            enabled: Joi.boolean().default(true),
            separateArchives: Joi.boolean().default(true),
            directory: Joi.string().allow('').default(''),
            pollMs: Joi.number().integer().min(100).default(500),
            idleGraceMs: Joi.number().integer().min(0).default(1000),
            staleLockMs: Joi.number().integer().min(1000).default(60000)
        }).default(),
        tags: Joi.array().items(Joi.string()).optional(),
        extraTags: Joi.array().items(Joi.string()).default([]),
        autoUpload: Joi.object({
            enabled: Joi.boolean().default(false)
        }).default(),
        notify: Joi.object({
            enabled: Joi.boolean().default(true),
            includeSubtitleContext: Joi.boolean().default(true),
            subtitleContextLines: Joi.number().default(3),
            includeDanmakuContext: Joi.boolean().default(true),
            maxDanmakuLines: Joi.number().default(6),
            danmakuContextSeconds: Joi.number().default(45)
        }).default()
    }).default(),
    clipMediaReview: Joi.object({
        songAudio: Joi.boolean().default(false), automaticAudio: Joi.boolean().default(false),
        videoRead: Joi.string().valid('auto', 'off').default('off'),
        finalMode: Joi.string().valid('selective', 'full').default('full'),
        maxFinalReviewsPerStage: Joi.number().integer().min(0).max(20).default(2),
        maxAudioSeconds: Joi.number().integer().min(1).max(1200).default(600)
    }).optional(),
    streamActivityClips: Joi.object({
        enabled: Joi.boolean().default(false),
        detectionMode: Joi.string().valid('summary', 'standalone_scan').default('summary'),
        roomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).min(1).default(['25788785']),
        outputDirName: Joi.string().pattern(/^[^\\/]+$/).default('stream_activity_clips'),
        chunkSeconds: Joi.number().positive().default(1800), contextSeconds: Joi.number().positive().default(180),
        maxEvidenceChars: Joi.number().integer().positive().default(90000),
        ai: Joi.object({ model: Joi.string(), boundaryModel: Joi.string(), timeoutMs: Joi.number().integer().positive(), maxTokens: Joi.number().integer().positive() }),
        verification: Joi.object({ enabled: Joi.boolean(), modelProfile: Joi.string().valid('flash', 'pro'),
            provider: Joi.string().valid('tuZi', 'gemini', 'daiYu', 'zai', 'deepSeek'), apiMode: Joi.string().valid('gemini_native', 'openai_chat'), model: Joi.string(),
            evidenceMethod: Joi.string().valid('native_audio', 'independent_local_asr'),
            localAsr: Joi.object({ sensevoiceModel: Joi.string(), whisperModel: Joi.string(), device: Joi.string().valid('cuda', 'cpu'), chunkSeconds: Joi.number().integer().min(2).max(16) }), contextSeconds: Joi.number().min(30).max(600),
            maxAudioSeconds: Joi.number().min(60).max(1800), timeoutMs: Joi.number().integer().positive(),
            boundaryContextSeconds: Joi.number().min(15).max(90), batchMaxEvents: Joi.number().integer().min(1).max(20),
            batchMaxAudioSeconds: Joi.number().min(120).max(1200), maxBatchRequests: Joi.number().integer().min(1).max(10),
            boundaryTimeoutMs: Joi.number().integer().min(1000).max(180000) }),
        songs: Joi.object({ enabled: Joi.boolean(), paddingSeconds: Joi.number().min(0).max(10), tid: Joi.number().integer().positive(),
            tags: Joi.array().items(Joi.string()), collection: Joi.object({ seasonId: Joi.number().integer().positive().allow(null), sectionId: Joi.number().integer().positive().allow(null) }) }),
        watch: Joi.object({ enabled: Joi.boolean(), targetPartSeconds: Joi.number().min(1200).max(1800), maxPartSeconds: Joi.number().min(1200).max(1800),
            tid: Joi.number().integer().positive(), tags: Joi.array().items(Joi.string()),
            collection: Joi.object({ seasonId: Joi.number().integer().positive().allow(null), sectionId: Joi.number().integer().positive().allow(null) }) })
    }).optional(),
    streamGameClips: Joi.object({
        otherGames: Joi.object({ enabled: Joi.boolean().strict().default(false), tid: Joi.number().integer().positive(),
            tags: Joi.array().items(Joi.string()), collection: Joi.object({ seasonId: Joi.number().integer().positive().required(),
                sectionId: Joi.number().integer().positive().required() }).required() }).optional(),
        enabled: Joi.boolean().default(false),
        roomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).min(1).required(),
        outputDirName: Joi.string().pattern(/^[^\\/]+$/),
        chunkSeconds: Joi.number().positive(), contextSeconds: Joi.number().positive(),
        maxEvidenceChars: Joi.number().integer().positive(),
        targetPartSeconds: Joi.number().positive(), maxPartSeconds: Joi.number().positive().max(3600),
        maxSingleVideoSeconds: Joi.number().positive().max(36000),
        maxPartsPerSubmission: Joi.number().integer().min(1).max(100),
        requireOriginalStreamCopy: Joi.boolean().strict().default(false),
        autoUpload: Joi.boolean().default(false), authorizationNote: Joi.string().allow(''),
        ai: Joi.object({ model: Joi.string(), frameModelProfile: Joi.string().valid('flash', 'pro'),
            boundaryModelProfile: Joi.string().valid('flash', 'pro'), boundaryEvidenceMethod: Joi.string().valid('native_audio', 'independent_local_asr'),
            boundaryModel: Joi.string(), boundaryProvider: Joi.string().valid('tuZi', 'gemini', 'daiYu', 'zai'),
            boundaryApiMode: Joi.string().valid('gemini_native', 'openai_chat'), frameModel: Joi.string(), frameProvider: Joi.string().valid('tuZi', 'gemini', 'daiYu', 'zai'),
            frameApiMode: Joi.string().valid('gemini_native', 'openai_chat'), timeoutMs: Joi.number().integer().positive(), maxTokens: Joi.number().integer().positive() }),
        visual: Joi.object({ provider: Joi.string().valid('tuZi', 'gemini', 'daiYu', 'zai'), apiMode: Joi.string().valid('gemini_native', 'openai_chat'), model: Joi.string(),
            sampleSeconds: Joi.number().min(30).max(120), aiSampleSeconds: Joi.number().positive(), aiOtherSampleSeconds: Joi.number().positive(),
            aiBoundaryPaddingSeconds: Joi.number().min(0), maxFramesPerBatch: Joi.number().integer().min(1).max(24), timeoutMs: Joi.number().integer().positive(),
            maxTokens: Joi.number().integer().positive(), reasoningEffort: Joi.string().valid('low', 'high', 'max'),
            coverageGuard: Joi.string().valid('off', 'warn', 'fail'), coverageMinDroppedMinutes: Joi.number().min(0),
            coverageDroppedRatio: Joi.number().min(0).max(1),
            localEvidence: Joi.object({ sceneCutThreshold: Joi.number().min(0).max(1), deathThreshold: Joi.number().min(0).max(1), deathMinGapSeconds: Joi.number().positive() }) }),
        games: Joi.array().items(Joi.object({ id: Joi.string().pattern(/^[a-z0-9-]+$/).required(), name: Joi.string().required(),
            aliases: Joi.array().items(Joi.string()).min(1).required(), tid: Joi.number().integer().positive(), tags: Joi.array().items(Joi.string()),
            collection: Joi.object({ seasonId: Joi.number().integer().positive().allow(null), sectionId: Joi.number().integer().positive().allow(null) }) })).min(1).required()
    }).optional(),
    ownStreamClips: Joi.object({
        editorialStyles: EditorialStylesSchema,
        roomOverrides: Joi.object().pattern(Joi.string().pattern(/^\d+$/), Joi.object({
            maxClips: Joi.number().integer().min(1),
            precisionMaxClips: Joi.number().integer().min(1).max(100),
            preferQuietAngles: Joi.boolean(),
            ai: Joi.object({
                maxCandidateLines: Joi.number().integer().min(1),
                recallMaxClipsPerChunk: Joi.number().integer().min(1).max(24),
                rankThenEdit: Joi.object({
                    cardChars: Joi.number().integer().min(300).max(2000),
                    detailConcurrency: Joi.number().integer().min(1).max(8),
                    maxSkipped: Joi.number().integer().min(0),
                    model: Joi.string(),
                    repairModel: Joi.string().valid('gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'),
                    detailRepairLimit: Joi.number().integer().min(0).max(2),
                    detailBoundaryEffort: Joi.string().valid('low', 'medium', 'high'),
                    reasoningEffort: Joi.string().valid('medium', 'high', 'xhigh')
                }).and('model', 'reasoningEffort')
            })
        })).optional(),
        enabled: Joi.boolean().default(false),
        mode: Joi.string().default('local_review'),
        roomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).default([]),
        maxCandidates: Joi.number().default(80),
        maxClips: Joi.number().default(50),
        publicationPolicy: Joi.object({
            mode: Joi.string().valid('all', 'score', 'curated', 'shadow'),
            roomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).min(1),
            minScore: Joi.number().min(0).max(100),
            maxStandalone: Joi.number().integer().min(1).max(100),
            standoutScore: Joi.number().min(0).max(100),
            hardLimit: Joi.boolean(),
            bundles: Joi.object({ enabled: Joi.boolean(), minScore: Joi.number().min(0).max(100),
                protectScore: Joi.number().min(0).max(100), maxGroups: Joi.number().integer().min(1).max(5),
                maxMembers: Joi.number().integer().min(2).max(4), maxSeconds: Joi.number().min(30).max(900),
                minCombinedScore: Joi.number().min(0).max(100), minScoreGain: Joi.number().min(0).max(100),
                maxCandidates: Joi.number().integer().min(2).max(50) }).optional()
        }).optional(),
        chunkSeconds: Joi.number().default(2700),
        aiConcurrency: Joi.number().default(3),
        streamReviewRendering: Joi.boolean().default(false),
        clipConcurrency: Joi.number().integer().min(1).default(3),
        enhancementConcurrency: Joi.number().integer().min(1).max(16).default(3),
        enhancements: Joi.object({
            workflow: Joi.string().valid('pacing', 'creative', 'legacy_packaging').optional(),
            creative: Joi.object({ style: Joi.string().valid('accent', 'compact'), avatarMode: Joi.string().valid('auto', 'circle', 'closeup'),
                storyRepairModel: Joi.string().valid('gpt-6.2-sol', 'gpt-6.3-astra'),
                focusPlacement: Joi.string().valid('source', 'free'), faceInsetDiameter: Joi.number().min(.28).max(.72), allowCoverFaceOverlap: Joi.boolean(), laughAsset: Joi.string().pattern(/^[a-z][a-z0-9_]{1,60}$/),
                laughAssets: Joi.array().items(Joi.string().pattern(/^[a-z][a-z0-9_]{1,60}$/)).min(1).max(20).unique(), maxMoments: Joi.number().integer().min(1).max(24), maxZoom: Joi.number().min(1.15).max(5),
                soundEffects: Joi.boolean(), filters: Joi.boolean(), variety: Joi.boolean(), assetManifest: Joi.string() }).optional(),
            pacing: Joi.object({ noiseDb: Joi.number().min(-80).max(-35), nonSpeechVad: Joi.boolean(),
                minRemovedSeconds: Joi.number().min(3), minRemovedRatio: Joi.number().min(0).max(.2),
                maxRemovedRatio: Joi.number().min(0).max(.4), maxPausesPerClip: Joi.number().integer().min(1).max(2),
                maxScannedSeconds: Joi.number().min(1).max(600), vadModelPath: Joi.string(), pythonPath: Joi.string() }).optional()
        }).unknown(true).optional(),
        clipFfmpegThreads: Joi.number().integer().min(0).default(4),
        clipResourceAdaptive: Joi.object({
            enabled: Joi.boolean().default(true),
            idleConcurrency: Joi.number().integer().min(1).optional(),
            busyConcurrency: Joi.number().integer().min(1).default(1),
            idleFfmpegThreads: Joi.number().integer().min(0).optional(),
            busyFfmpegThreads: Joi.number().integer().min(0).default(1),
            pollIntervalMs: Joi.number().integer().min(1000).default(3000),
            busyCpuPercentThreshold: Joi.number().min(1).max(100).default(70),
            busyGpuUtilizationThreshold: Joi.number().min(1).max(100).default(35),
            foregroundGpuUtilizationThreshold: Joi.number().min(1).max(100).default(20),
            externalGpuActivityThreshold: Joi.number().min(1).max(100).default(25),
            busySamples: Joi.number().integer().min(1).default(2),
            idleSamples: Joi.number().integer().min(1).default(3),
            gameProcessNames: Joi.array().items(Joi.string()).optional(),
            ignoredGpuProcessNames: Joi.array().items(Joi.string()).optional(),
            nvidiaSmiPath: Joi.string().default('nvidia-smi'),
            powerShellPath: Joi.string().default('powershell.exe'),
            tasklistPath: Joi.string().default('tasklist.exe')
        }).default(),
        maxSubtitleCharsPerChunk: Joi.number().default(14000),
        maxDanmakuLinesPerChunk: Joi.number().default(220),
        fullContextDanmakuMergeWindowSeconds: Joi.number().min(1).default(30),
        avoidOverlappingClips: Joi.boolean().default(true),
        finalOverlapToleranceSeconds: Joi.number().min(0).default(0),
        minClipSeconds: Joi.number().default(35),
        maxClipSeconds: Joi.number().default(210),
        burnSubtitles: Joi.boolean().default(true),
        twoStageSubtitleBurn: Joi.boolean().default(true),
        twoStageMode: Joi.string().valid('copy', 'transcode').default('copy'),
        twoStagePreRollSeconds: Joi.number().min(0).default(8),
        twoStagePostRollSeconds: Joi.number().min(0).default(2),
        subtitleVideoEncoder: Joi.string().default('libx264'),
        subtitleVideoPreset: Joi.string().default('ultrafast'),
        subtitleVideoCrf: Joi.number().default(23),
        subtitleVideoCq: Joi.number().default(23),
        subtitleHwaccel: Joi.string().allow('', null).default(''),
        outputDirName: Joi.string().default('own_stream_fun_clips'),
        archiveSourceRoot: Joi.string().allow('').default(''),
        activeOutputRoot: Joi.string().allow('').default(''),
        alignBoundaries: Joi.boolean().default(true),
        boundaryStartBacktrackSeconds: Joi.number().default(12),
        boundaryEndExtendSeconds: Joi.number().default(35),
        boundarySilenceGapSeconds: Joi.number().default(2),
        boundaryTrailingSilenceLookbackSeconds: Joi.number().default(14),
        reactionKeywords: Joi.array().items(Joi.string()).optional(),
        subtitleKeywords: Joi.array().items(Joi.string()).optional(),
        ai: Joi.object({
            enabled: Joi.boolean().default(true),
            strategy: Joi.string().valid('staged', 'chunked', 'candidate_only', 'full_context').default('staged'),
            retry: TextRetrySchema.optional(),
            retryByStage: Joi.object().pattern(Joi.string().valid('recall', 'rerank', 'detail', 'actorReview', 'dialogueEvidence'), TextRetrySchema).optional(),
            rankThenEdit: Joi.object({ enabled: Joi.boolean(), cardChars: Joi.number().integer().min(300).max(2000),
                rankMaxTokens: Joi.number().integer().min(1000).max(50000), detailBatchSize: Joi.number().integer().min(1).max(6),
                detailConcurrency: Joi.number().integer().min(1).max(8), detailMaxTokens: Joi.number().integer().min(1000).max(50000),
                detailTimeoutMs: Joi.number().integer().min(1000).max(1200000) }).optional(),
            model: Joi.string().allow('', null).default(null),
            timeoutMs: Joi.number().min(1000).default(600000),
            rerankTimeoutMs: Joi.number().min(1000).default(1200000),
            rerankMaxAttempts: Joi.number().integer().min(1).max(3).default(2),
            maxCandidateLines: Joi.number().integer().min(1).default(100),
            maxCandidateSubtitleChars: Joi.number().integer().min(100).default(520),
            maxCandidateDanmakuLines: Joi.number().integer().min(1).default(14),
            fallbackToLocalRules: Joi.boolean().default(true)
        }).default(),
        parallel: Joi.object({
            enabled: Joi.boolean().default(false),
            danmakuHeatClips: Joi.number().integer().min(0).default(6),
            modelClips: Joi.number().integer().min(0).default(12),
            dedupeAcrossSources: Joi.boolean().default(true),
            overlapToleranceSeconds: Joi.number().min(0).default(12),
            preferModelOnOverlap: Joi.boolean().default(true)
        }).default(),
        emotionScoring: Joi.object({
            enabled: Joi.boolean().default(true),
            minCandidateScore: Joi.number().min(0).default(20),
            transitionScore: Joi.number().min(0).default(20),
            maxContextLines: Joi.number().integer().min(1).default(160),
            emotionScores: Joi.object().pattern(Joi.string(), Joi.number()).default(),
            eventScores: Joi.object().pattern(Joi.string(), Joi.number()).default()
        }).default(),
        selectionPolicy: Joi.object({
            roomOverrides: Joi.object().pattern(Joi.string().pattern(/^\d+$/), Joi.object({
                excludedCategories: Joi.array().items(Joi.string()).default([])
            })).default({}),
            requireTimeCoverage: Joi.boolean().default(false),
            excludedCategories: Joi.array().items(Joi.string()).default([]),
            priorityCategories: Joi.array().items(Joi.string()).default([])
        }).default(),
        residualAudit: Joi.object({
            enabled: Joi.boolean().default(false),
            reviewOnly: Joi.boolean().default(true),
            windowSeconds: Joi.number().min(30).default(90),
            stepSeconds: Joi.number().min(15).default(45),
            maxCandidates: Joi.number().integer().min(1).default(12)
        }).default(),
        notify: Joi.object({
            enabled: Joi.boolean().default(true)
        }).default()
    }).default(),
    storage: Joi.object({
        basePath: Joi.string().default('./output'),
        tempPath: Joi.string().default('./temp'),
        outputPath: Joi.string().default('./output'),
        cleanup: Joi.object({
            enabled: Joi.boolean().default(true),
            intervalHours: Joi.number().default(24),
            maxAgeDays: Joi.number().default(7)
        }).default()
    }).default(),
    monitoring: Joi.object({
        enabled: Joi.boolean().default(false),
        metrics: Joi.object({
            enabled: Joi.boolean().default(false),
            port: Joi.number().default(9090)
        }).default(),
        health: Joi.object({
            enabled: Joi.boolean().default(true),
            endpoint: Joi.string().default('/health')
        }).default()
    }).default(),
    wechatWork: Joi.object({
        enabled: Joi.boolean().default(true),
        webhookUrl: Joi.string().allow('').default('')
    }).default(),
    bilibili: Joi.object({
        enabled: Joi.boolean().default(true),
        upload: Joi.object({
            collectionSectionId: Joi.number().integer().positive().allow(null).default(null),
            collectionSeriesId: Joi.number().integer().positive().allow(null).default(null),
            collectionRouting: Joi.object({
                sui: Joi.object({
                    seasonId: Joi.number().integer().positive().allow(null),
                    sectionId: Joi.number().integer().positive().allow(null),
                    roomIds: Joi.array().items(Joi.alternatives(Joi.string(), Joi.number())).default([]),
                    markers: Joi.array().items(Joi.string()).default([])
                }).unknown(true).optional(),
                other: Joi.object({
                    seasonId: Joi.number().integer().positive().allow(null),
                    sectionId: Joi.number().integer().positive().allow(null)
                }).unknown(true).optional(),
                default: Joi.object({
                    seasonId: Joi.number().integer().positive().allow(null),
                    sectionId: Joi.number().integer().positive().allow(null)
                }).unknown(true).optional()
            }).unknown(true).optional()
        }).default(),
        polling: Joi.object({
            interval: Joi.number().default(60000),
            maxRetries: Joi.number().default(3),
            retryDelay: Joi.number().default(5000)
        }).default(),
        anchors: Joi.object().pattern(Joi.string(), Joi.object({
            uid: Joi.string(),
            name: Joi.string(),
            enabled: Joi.boolean()
        })).default(),
        delayedReply: Joi.object({
            enabled: Joi.boolean().default(false),
            delayMinutes: Joi.number().default(10),
            maxRetries: Joi.number().default(3),
            retryDelayMinutes: Joi.number().default(5),
            maxTaskAgeHours: Joi.number().default(24),
            maxSupplementalComicWaitMinutes: Joi.number().default(20)
        }).default()
    }).default(),
    // 兼容旧格式
    aiServices: Joi.object({
        gemini: Joi.object({ apiKey: Joi.string() }).optional(),
        tuZi: Joi.object({ apiKey: Joi.string() }).optional(),
        defaultAnchorName: Joi.string().optional(),
        defaultFanName: Joi.string().optional()
    }).optional(),
    roomSettings: Joi.object().pattern(Joi.string(), RoomSettingsSchema).optional()
}).default();

// ============================================================================
// 工具函数
// ============================================================================

/**
 * 查找配置文件路径
 * 优先级: /config/production.json > /config/default.json
 */
function findConfigPath() {
    return configLayers.findConfigPaths().at(-1) || path.join(process.env.DANMAKU_PROJECT_ROOT || path.resolve(__dirname, '../..'), 'config/default.json');
}

// ============================================================================
// 配置加载
// ============================================================================

/**
 * 获取完整配置（合并主配置和secrets）
 */
function getConfig() {
    if (cachedConfig) return cachedConfig;
    const config = configLayers.loadConfigLayers();
    const { error, value } = ConfigSchema.validate(config, { allowUnknown: true, stripUnknown: false });
    if (error) console.warn('Configuration validation warning: ' + error.message);
    cachedConfig = value || config;
    return cachedConfig;
}

// ============================================================================
// 配置访问器 - 使用路径访问简化代码
// ============================================================================

/**
 * 通过路径获取配置值
 * @param {string} path - 点分隔的路径，如 'ai.text.gemini.apiKey'
 * @param {*} defaultValue - 默认值
 */
function getByPath(pathStr, defaultValue = undefined) {
    const config = getConfig();
    const keys = pathStr.split('.');
    let value = config;

    for (const key of keys) {
        if (value && typeof value === 'object' && key in value) {
            value = value[key];
        } else {
            return defaultValue;
        }
    }

    return value !== undefined ? value : defaultValue;
}

/**
 * 获取Gemini API Key
 */
function getGeminiApiKey() {
    return getByPath('ai.text.gemini.apiKey') ||
           getByPath('aiServices.gemini.apiKey') ||
           '';
}

/**
 * 获取tuZi API Key
 */
function getTuZiApiKey() {
    return getByPath('ai.comic.tuZi.apiKey') ||
           getByPath('aiServices.tuZi.apiKey') ||
           getByPath('ai.text.tuZi.apiKey') ||
           '';
}

function getTuZiTextApiKey() {
    return getByPath('ai.text.tuZi.apiKey') ||
           getByPath('aiServices.tuZi.textApiKey') ||
           getByPath('aiServices.tuZi.apiKey') ||
           '';
}

/**
 * 检查Gemini是否配置
 */
function isGeminiConfigured() {
    const apiKey = getGeminiApiKey();
    return apiKey && apiKey.trim() !== '';
}

/**
 * 检查tuZi是否配置
 */
function isTuZiConfigured() {
    const apiKey = getTuZiApiKey();
    return apiKey && apiKey.trim() !== '';
}

function isTuZiTextConfigured() {
    const apiKey = getTuZiTextApiKey();
    return apiKey && apiKey.trim() !== '';
}

/**
 * 获取daiYu API Key
 */
function getDaiYuApiKey() {
    return getByPath('ai.text.daiYu.apiKey') ||
           getByPath('ai.providers.daiYu.apiKey') ||
           '';
}

function isDaiYuTextConfigured() {
    const apiKey = getDaiYuApiKey();
    return apiKey && apiKey.trim() !== '';
}

/**
 * 获取zai(智谱GLM) API Key (兜底文本生成用)
 */
function getZaiTextApiKey() {
    return getByPath('ai.text.zai.apiKey') ||
           getByPath('zai.apiKey') ||
           '';
}

function isZaiTextConfigured() {
    const apiKey = getZaiTextApiKey();
    return apiKey && apiKey.trim() !== '';
}

/**
 * 获取DeepSeek API Key (兜底文本生成用)
 */
function getDeepSeekTextApiKey() {
    return getByPath('ai.text.deepSeek.apiKey') ||
           getByPath('deepSeek.apiKey') ||
           // deepSeek 兑底默认走 sub2api(daiYu)时复用其 key
           getByPath('ai.text.daiYu.apiKey') ||
           getByPath('providers.daiYu.apiKey') ||
           '';
}

function isDeepSeekTextConfigured() {
    const apiKey = getDeepSeekTextApiKey();
    return apiKey && apiKey.trim() !== '';
}

/**
 * 获取主播和粉丝名称
 */
function getNames(roomId) {
    const config = getConfig();
    let anchor = getByPath('ai.defaultNames.anchor') ||
                 getByPath('aiServices.defaultAnchorName') ||
                 '主播';
    let fan = getByPath('ai.defaultNames.fan') ||
              getByPath('aiServices.defaultFanName') ||
              '粉丝';

    if (roomId) {
        const roomStr = String(roomId);
        const roomSettings = getByPath(`ai.roomSettings.${roomStr}`) ||
                             getByPath(`roomSettings.${roomStr}`);
        if (roomSettings) {
            if (roomSettings.anchorName) anchor = roomSettings.anchorName;
            if (roomSettings.fanName) fan = roomSettings.fanName;
        }
    }

    return { anchor, fan };
}

/**
 * 获取字数限制
 */
function getWordLimit(roomId) {
    let wordLimit = getByPath('ai.defaultWordLimit', 100);

    if (roomId) {
        const roomStr = String(roomId);
        const roomSettings = getByPath(`ai.roomSettings.${roomStr}`) ||
                             getByPath(`roomSettings.${roomStr}`);
        if (roomSettings && roomSettings.wordLimit !== undefined) {
            wordLimit = roomSettings.wordLimit;
        }
    }

    return wordLimit;
}

/**
 * 清除缓存
 */
function clearCache() {
    cachedConfig = null;
}

/**
 * 重新加载配置
 */
function reloadConfig() {
    clearCache();
    return getConfig();
}

module.exports = {
    getConfig,
    getGeminiApiKey,
    getTuZiApiKey,
    getTuZiTextApiKey,
    getDaiYuApiKey,
    isGeminiConfigured,
    isTuZiConfigured,
    isTuZiTextConfigured,
    isDaiYuTextConfigured,
    getZaiTextApiKey,
    isZaiTextConfigured,
    getDeepSeekTextApiKey,
    isDeepSeekTextConfigured,
    getNames,
    getWordLimit,
    clearCache,
    reloadConfig,
    findConfigPath,
    findSecretsPath,
    getByPath
};
