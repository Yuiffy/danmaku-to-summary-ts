/**
 * PM2生态系统配置文件
 * 用于管理弹幕转总结应用程序的进程
 */

const path = require('path');

// PATH 上的 python 不一定装了切片封面所需依赖（Pillow/requests）；
// 切片链路统一通过 CLIP_PYTHON_PATH 指定装了依赖的解释器。
const clipPythonEnv = {
  PYTHONIOENCODING: 'utf-8',
  CLIP_PYTHON_PATH: process.env.CLIP_PYTHON_PATH || 'D:/develop/Python/python'
};

const gpuTdrEnv = {
  NODE_ENV: 'production',
  GPU_TDR_CAPTURE_DIR: 'D:\\diagnostics\\gpu-tdr',
  GPU_TDR_EVENT_POLL_MS: '5000',
  GPU_TDR_DUMP_POLL_MS: '1500'
};

module.exports = {
  apps: [
    {
      name: 'shikamochi-qqbot',
      script: 'dist/qqbot/tools/qqbot/run.js',
      args: ['--config', 'config/qqbot.example.json', '--live'],
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      stop_exit_codes: [0, 2],
      restart_delay: 10000,
      watch: false,
      shutdown_with_message: true,
      kill_timeout: 45000,
      windowsHide: true,
      env: { NODE_ENV: 'production', DANMAKU_PROJECT_ROOT: __dirname },
      error_file: path.join(__dirname, 'logs', 'qqbot-error.log'),
      out_file: path.join(__dirname, 'logs', 'qqbot-out.log'),
      time: true
    },
    {
      name: 'campaign-early-trigger',
      script: 'src/tools/clipping/campaignEarly.ts',
      interpreter: process.execPath,
      args: ['--loop'],
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 10000,
      watch: false,
      windowsHide: true,
      env: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'campaign-early-error.log'),
      out_file: path.join(__dirname, 'logs', 'campaign-early-out.log'),
      time: true
    },
    {
      name: 'shikamochi-comment-replies',
      script: 'dist/comment-replies/tools/bilibili/commentReplies.js',
      args: ['--config', 'config/comment-replies.example.json', '--live'],
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      stop_exit_codes: [0, 2],
      restart_delay: 10000,
      watch: false,
      shutdown_with_message: true,
      kill_timeout: 25000,
      windowsHide: true,
      env: { NODE_ENV: 'production', DANMAKU_PROJECT_ROOT: __dirname },
      error_file: path.join(__dirname, 'logs', 'comment-replies-error.log'),
      out_file: path.join(__dirname, 'logs', 'comment-replies-out.log'),
      time: true
    },
    {
      name: 'sui-live-asr',
      script: 'dist/tools/live-asr/runLiveAsr.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      restart_delay: 10000,
      kill_timeout: 10000,
      windowsHide: true,
      env: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'live-asr-error.log'),
      out_file: path.join(__dirname, 'logs', 'live-asr-out.log'),
      time: false
    },
    {
      name: 'danmaku-webhook',
      script: 'dist/app/main.js',
      // 使用绝对路径确保正确
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
        PORT: 15123,
        HOST: '0.0.0.0',
        LOG_LEVEL: 'info'
      },
      env_development: {
        NODE_ENV: 'development',
        PORT: 15124,
        HOST: 'localhost',
        LOG_LEVEL: 'debug'
      },
      env_test: {
        NODE_ENV: 'test',
        PORT: 12525,
        HOST: 'localhost',
        LOG_LEVEL: 'debug'
      },
      // 日志配置 - 禁用 PM2 日志时间戳，使用应用自己的日志
      log_date_format: '',
      error_file: path.join(__dirname, 'logs', 'pm2-error.log'),
      out_file: path.join(__dirname, 'logs', 'pm2-out.log'),
      log_file: path.join(__dirname, 'logs', 'pm2-combined.log'),
      time: false,
      // 合并日志输出
      merge_logs: false,
      // 禁用 PM2 的日志缓冲，确保实时输出
      pm2_module: false,
      automation: false,
      // 进程管理
      min_uptime: '10s',
      max_restarts: 10,
      restart_delay: 5000,
      // 禁用PM2的日志合并，使用自定义日志格式
      output: path.join(__dirname, 'logs', 'pm2-out.log'),
      error: path.join(__dirname, 'logs', 'pm2-error.log'),
      // 等待就绪配置
      listen_timeout: 10000,
      kill_timeout: 5000,
      wait_ready: false,
      // 禁用自动重启计数（避免无限重启）
      exp_backoff_restart_delay: 100
    },
    {
      name: 'tuzi-balance-daily',
      script: 'src/scripts/tuzi_balance_check.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      watch: false,
      cron_restart: '0 9 * * *',
      env: {
        NODE_ENV: 'production'
      },
      log_date_format: '',
      error_file: path.join(__dirname, 'logs', 'tuzi-balance-error.log'),
      out_file: path.join(__dirname, 'logs', 'tuzi-balance-out.log'),
      time: false
    },
    {
      name: 'recording-fts-index',
      script: 'dist/tools/live-vote/recordingIndex.js',
      args: '--loop --first-room 25788785',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      restart_delay: 30000,
      kill_timeout: 10000,
      windowsHide: true,
      env: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'recording-fts-index-error.log'),
      out_file: path.join(__dirname, 'logs', 'recording-fts-index-out.log'),
      time: false
    },
    {
      name: 'subtitle-index-daily',
      script: 'dist/tools/live-vote/subtitleIndex.js',
      args: '--loop --first-room 25788785',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      restart_delay: 60000,
      kill_timeout: 35000,
      windowsHide: true,
      env: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'subtitle-index-error.log'),
      out_file: path.join(__dirname, 'logs', 'subtitle-index-out.log'),
      time: false
    },
    {
      name: 'recording-question-lab',
      script: 'dist/tools/live-vote/questionLab.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      restart_delay: 10000,
      kill_timeout: 10000,
      windowsHide: true,
      env: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'question-lab-error.log'),
      out_file: path.join(__dirname, 'logs', 'question-lab-out.log'),
      time: false
    },
    {
      name: 'seedance-queue-runner',
      script: 'scripts/seedance_queue_runner.js',
      cwd: __dirname,
      args: '--loop --max-vip-inflight 24 --max-normal-inflight 1 --max-submissions-per-pass 24 --submit-delay 2 --submit-interval 15 --error-interval 300',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PYTHONIOENCODING: 'utf-8'
      },
      log_date_format: '',
      error_file: path.join(__dirname, 'logs', 'seedance-queue-error.log'),
      out_file: path.join(__dirname, 'logs', 'seedance-queue-out.log'),
      log_file: path.join(__dirname, 'logs', 'seedance-queue-combined.log'),
      time: false,
      min_uptime: '10s',
      restart_delay: 10000
    },
    {
      name: 'clip-upload-queue-runner',
      script: 'scripts/clip_upload_queue_runner.js',
      cwd: __dirname,
      args: '--loop --interval 30 --idle-interval 30',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        ...clipPythonEnv
      },
      log_date_format: '',
      error_file: path.join(__dirname, 'logs', 'clip-upload-queue-error.log'),
      out_file: path.join(__dirname, 'logs', 'clip-upload-queue-out.log'),
      log_file: path.join(__dirname, 'logs', 'clip-upload-queue-combined.log'),
      time: false,
      min_uptime: '10s',
      restart_delay: 10000
    },
    {
      name: 'background-clip-queue-runner',
      script: 'src/scripts/background_clip_runner.js',
      args: '--queue-worker --loop',
      stop_exit_codes: [78],
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      env: { NODE_ENV: 'production', ...clipPythonEnv },
      error_file: path.join(__dirname, 'logs/background-clip-queue-error.log'),
      out_file: path.join(__dirname, 'logs/background-clip-queue-out.log'),
      min_uptime: '10s',
      restart_delay: 10000
    },
    {
      name: 'game-subtitle-queue-runner',
      script: 'scripts/game_subtitle_queue_runner.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      // PM2 6 on this Windows host cannot invoke the removed `wmic` binary.
      // A memory threshold causes the runner to be killed on failed pidusage
      // probes even though its actual heap stays small.
      max_memory_restart: 0,
      env: { NODE_ENV: 'production', PYTHONIOENCODING: 'utf-8' },
      error_file: path.join(__dirname, 'logs/game-subtitle-error.log'),
      out_file: path.join(__dirname, 'logs/game-subtitle-out.log'),
      restart_delay: 10000
    },
    {
      name: 'gpu-tdr-capture',
      script: 'scripts/gpu_tdr_capture.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      env: gpuTdrEnv,
      env_production: gpuTdrEnv,
      log_date_format: '',
      error_file: path.join(__dirname, 'logs', 'gpu-tdr-capture-error.log'),
      out_file: path.join(__dirname, 'logs', 'gpu-tdr-capture-out.log'),
      log_file: path.join(__dirname, 'logs', 'gpu-tdr-capture-combined.log'),
      time: false,
      min_uptime: '10s',
      restart_delay: 5000,
      kill_timeout: 10000
    },
    {
      name: 'recorder-watchdog',
      script: 'scripts/recorder_watchdog.js',
      args: 'run',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      env: { NODE_ENV: 'production' },
      env_production: { NODE_ENV: 'production' },
      error_file: path.join(__dirname, 'logs', 'recorder-watchdog-error.log'),
      out_file: path.join(__dirname, 'logs', 'recorder-watchdog-out.log'),
      time: false,
      min_uptime: '10s',
      max_restarts: 10,
      restart_delay: 10000,
      kill_timeout: 5000
    }
  ],

  // 部署配置
  deploy: {
    production: {
      user: 'node',
      host: 'localhost',
      ref: 'origin/main',
      repo: 'git@github.com:yourusername/danmaku-to-summary-ts.git',
      path: '/var/www/danmaku-to-summary-ts',
      'post-deploy': 'npm install && npm run build:all && pm2 reload ecosystem.config.js --env production'
    },
    development: {
      user: 'node',
      host: 'localhost',
      ref: 'origin/develop',
      repo: 'git@github.com:yourusername/danmaku-to-summary-ts.git',
      path: '/var/www/danmaku-to-summary-ts-dev',
      'post-deploy': 'npm install && npm run build:all && pm2 reload ecosystem.config.js --env development'
    }
  }
};
