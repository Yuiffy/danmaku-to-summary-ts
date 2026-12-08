"""Pure boundary decisions for opt-in Paraformer device handoff."""
import math


def request_timeout_s(request, worker_timeout_s):
    if request.get('op') != 'finish':
        return worker_timeout_s
    duration = request.get('recording_duration_s')
    if type(duration) not in (int, float) or not 0 < duration < math.inf:
        return worker_timeout_s
    # Speaker and emotion processing can scan the whole recording. Budget
    # 6 minutes per hour of audio, with a bounded extension for long jobs.
    scaled_timeout = math.ceil(min(duration / 10, 3600))
    return max(worker_timeout_s, scaled_timeout)


def batch_settings(payload, device, low_impact=False, ultra_low_impact=False):
    if device == 'cpu':
        raw = payload.get('cpu_fallback') or {}
        batch = int(float(raw.get('batch_size_s', 60) or 60))
        threshold = int(float(raw.get('batch_size_threshold_s', batch) or batch))
        if batch < 1 or threshold < 1 or batch > 300 or threshold > 300:
            raise ValueError('Invalid CPU fallback batch')
        return batch, threshold
    if ultra_low_impact:
        raw = ((payload.get('gpu_throttle') or {}).get('ultra_low_impact') or {}).get('batch_size_s', 30)
        batch = min(int(float(payload.get('batch_size_s', 300) or 300)), int(float(raw)))
        if batch < 1:
            raise ValueError('Invalid ultra-low-impact GPU batch')
        return batch, min(batch, 60)
    if low_impact:
        raw = ((payload.get('gpu_throttle') or {}).get('low_impact') or {}).get('batch_size_s', 30)
        batch = min(int(float(payload.get('batch_size_s', 300) or 300)), int(float(raw)))
        if batch < 1:
            raise ValueError('Invalid low-impact GPU batch')
        return batch, min(batch, 60)
    return (int(float(payload.get('batch_size_s', 300) or 300)),
            int(float(payload.get('batch_size_threshold_s', 60) or 60)))


def supported(payload):
    profile = str(payload.get('model_profile') or '').strip().lower()
    return (payload.get('backend') == 'paraformer'
            and (payload.get('device_handoff') or {}).get('enabled') is True
            and str(payload.get('device', 'cuda')) in ('cuda', 'cuda:0')
            and payload.get('model', 'paraformer-zh') == 'paraformer-zh'
            and (not payload.get('finetuned_model') or profile == 'default')
            and profile != 'finetuned')


def settings(payload):
    raw = payload.get('device_handoff') or {}
    defaults = {'idle_s': 45, 'min_remaining_s': 600, 'poll_s': 5,
                'gpu_util_pct': 40, 'gpu_memory_pct': 70, 'gpu_free_mb': 4096,
                'min_available_memory_gb': 10, 'window_s': 120, 'worker_timeout_s': 600,
                'shared_gpu_util_pct': 90, 'gpu_busy_s': 15, 'device_cooldown_s': 120}
    value = {}
    for key, default in defaults.items():
        number = float(raw.get(key, default))
        if not math.isfinite(number) or number <= 0:
            raise ValueError(f'Invalid ASR handoff setting: {key}')
        value[key] = number
    value['window_s'] = min(120, max(30, value['window_s']))
    value['poll_s'] = max(1, value['poll_s'])
    value['min_available_memory_gb'] = max(4, value['min_available_memory_gb'])
    value['allow_shared_gpu'] = raw.get('allow_shared_gpu') is True
    value['cpu_fallback_enabled'] = raw.get('cpu_fallback_enabled') is not False
    ultra = (payload.get('gpu_throttle') or {}).get('ultra_low_impact') or {}
    value['ultra_batch_size_s'] = float(ultra.get('batch_size_s', 30))
    value['ultra_yield_s'] = float(ultra.get('yield_s', 1.0))
    value['ultra_max_external_util_pct'] = float(ultra.get('max_external_util_pct', 98))
    value['ultra_max_memory_pct'] = float(ultra.get('max_memory_pct', 85))
    value['ultra_min_free_mb'] = float(ultra.get('min_free_mb', 2048))
    if (not math.isfinite(value['ultra_batch_size_s']) or value['ultra_batch_size_s'] <= 0
            or not math.isfinite(value['ultra_yield_s']) or value['ultra_yield_s'] < 0
            or not math.isfinite(value['ultra_max_external_util_pct'])
            or not 0 < value['ultra_max_external_util_pct'] <= 100
            or not math.isfinite(value['ultra_max_memory_pct'])
            or not 0 < value['ultra_max_memory_pct'] <= 100
            or not math.isfinite(value['ultra_min_free_mb']) or value['ultra_min_free_mb'] <= 0):
        raise ValueError('Invalid ASR ultra-low-impact setting')
    if value['ultra_batch_size_s'] > 300:
        raise ValueError('Invalid ASR ultra-low-impact batch size')
    if value['allow_shared_gpu'] and not value['gpu_util_pct'] < value['shared_gpu_util_pct'] <= 100:
        raise ValueError('Shared GPU threshold must exceed throughput threshold and be at most 100')
    return value


class BoundaryPolicy:
    def __init__(self, config):
        self.config = config
        self.idle_since = None
        self.last_sample = None
        self.busy_since = None
        self.gpu_suspended = False
        self.usable_since = None
        self.overload_since = None
        self.low_impact = False
        self.ultra_low_impact = False
        self.gpu_retry_after = 0

    def suspend_gpu(self, now):
        self.gpu_suspended = True
        self.idle_since = None
        self.usable_since = None
        self.gpu_retry_after = now + self.config['device_cooldown_s']

    def shared_available(self, sample):
        if sample.get('memory_pressure') is True:
            return False
        util = sample.get('external_util_pct')
        return (sample.get('gpu_idle') is True or
                isinstance(util, (int, float)) and math.isfinite(util)
                and 0 <= util < self.config['shared_gpu_util_pct'])

    def ultra_available(self, sample):
        """Whether a busy shared GPU still has enough measured headroom for the ultra tier."""
        util = sample.get('external_util_pct')
        memory = sample.get('external_memory_pct')
        free = sample.get('external_free_mb')
        return (isinstance(util, (int, float)) and math.isfinite(util)
                and (util >= self.config['shared_gpu_util_pct'] or sample.get('memory_pressure') is True)
                and 0 <= util <= self.config['ultra_max_external_util_pct']
                and isinstance(memory, (int, float)) and math.isfinite(memory)
                and 0 <= memory <= self.config['ultra_max_memory_pct']
                and isinstance(free, (int, float)) and math.isfinite(free)
                and free >= self.config['ultra_min_free_mb'])

    def ultra_caps_ok(self, sample):
        """Hard-cap-only check: mid-band external load (busy but below the
        shared-admission bar) still qualifies for the yield-based ultra tier
        as long as the utilization, memory, and free VRAM caps hold. Unknown
        utilization (failed attribution) must not veto admission when the
        memory caps are measured and pass."""
        util = sample.get('external_util_pct')
        memory = sample.get('external_memory_pct')
        free = sample.get('external_free_mb')
        util_ok = ((not isinstance(util, (int, float)) or not math.isfinite(util))
                   or 0 <= util <= self.config['ultra_max_external_util_pct'])
        memory_ok = (isinstance(memory, (int, float)) and math.isfinite(memory)
                     and 0 <= memory <= self.config['ultra_max_memory_pct'])
        free_ok = (isinstance(free, (int, float)) and math.isfinite(free)
                   and free >= self.config['ultra_min_free_mb'])
        return util_ok and memory_ok and free_ok

    def observe(self, sample, now):
        # Missing/error samples and monitoring gaps cannot prove sustained idle.
        stale = self.last_sample is None or now - self.last_sample > self.config['poll_s'] * 3
        self.last_sample = now
        busy = sample.get('gpu_idle') is False or sample.get('game_running') is True
        self.busy_since = (now if self.busy_since is None or stale else self.busy_since) if busy else None
        idle = sample.get('gpu_idle') is True and sample.get('game_running') is False
        if not idle:
            self.idle_since = None
        elif self.idle_since is None or stale:
            self.idle_since = now
        if self.config['allow_shared_gpu']:
            usable = self.shared_available(sample)
            if not usable:
                self.usable_since = None
            elif self.usable_since is None or stale:
                self.usable_since = now
            overload = not usable and sample.get('gpu_idle') is False
            self.overload_since = (now if self.overload_since is None or stale else self.overload_since) if overload else None
            if not idle:
                self.low_impact = True
                self.ultra_low_impact = self.ultra_available(sample) or self.ultra_caps_ok(sample)
            elif self.idle_since is not None and now - self.idle_since >= self.config['idle_s']:
                self.low_impact = False
                self.ultra_low_impact = False

    def choose(self, current, sample, now, remaining, cpu_running=False):
        # The admission headroom includes the model we are about to load.
        # Do not reload a healthy CPU worker each window because its own memory
        # reduced free RAM below that admission threshold; retain a 4GiB floor.
        minimum = 4 if current == 'cpu' and cpu_running else self.config['min_available_memory_gb']
        cpu_ok = self.config['cpu_fallback_enabled'] and sample.get('available_gb', 0) >= minimum
        gpu_ok = (sample.get('gpu_idle') is True and sample.get('game_running') is False
                  and self.last_sample is not None
                  and now - self.last_sample <= self.config['poll_s'] * 3)
        # Missing or stale telemetry leaves the device unconfirmed, but an
        # indefinite "waiting for compute resources" stall serves nobody:
        # fall through to CPU background or the ultra-low-impact GPU tier
        # (small batches plus yields) instead of waiting.
        fresh = self.last_sample is not None and now - self.last_sample <= self.config['poll_s'] * 3
        unconfirmed = ((not fresh or (sample.get('gpu_idle') is None
                                      and not isinstance(sample.get('external_util_pct'), (int, float))))
                       and sample.get('game_running') is not True)
        if unconfirmed:
            if (current == 'cpu' and cpu_running) or cpu_ok:
                return 'cpu'
            self.low_impact = True
            self.ultra_low_impact = True
            return 'cuda'
        if self.config['allow_shared_gpu']:
            fresh = self.last_sample is not None and now - self.last_sample <= self.config['poll_s'] * 3
            usable = fresh and self.shared_available(sample)
            ultra = fresh and self.ultra_available(sample)
            busy_ultra = fresh and not usable and self.ultra_caps_ok(sample)
            recovered = (usable and now >= self.gpu_retry_after and self.usable_since is not None
                         and now - self.usable_since >= self.config['idle_s'])
            # A suspended worker may come back on the ultra-low-impact tier once the cooldown
            # expired: that tier runs small batches and yields, so a busy owner stays usable.
            ultra_recovered = (ultra or busy_ultra) and now >= self.gpu_retry_after
            if current == 'cuda':
                grace = (fresh and not ultra and sample.get('memory_pressure') is not True
                         and self.overload_since is not None
                         and now - self.overload_since < self.config['gpu_busy_s'])
                admitted = (recovered or ultra_recovered) if self.gpu_suspended else usable or ultra or busy_ultra or grace
                return 'cuda' if admitted else ('cpu' if cpu_ok else 'wait')
            if ((ultra or busy_ultra) and not self.shared_available(sample) and not self.gpu_suspended
                    and (remaining >= self.config['min_remaining_s'] or not cpu_ok)):
                return 'cuda'
            return 'cuda' if recovered and (remaining >= self.config['min_remaining_s'] or not cpu_ok) else ('cpu' if cpu_ok else 'wait')
        if current == 'cuda':
            if (sample.get('gpu_idle') is False and sample.get('memory_pressure') is not True
                    and sample.get('game_running') is False and self.busy_since is not None
                    and now - self.busy_since < self.config['poll_s'] and not self.gpu_suspended):
                return 'cuda'  # One utilization spike should not reload the model.
            if self.gpu_suspended:
                gpu_ok = (gpu_ok and self.idle_since is not None
                          and now - self.idle_since >= self.config['idle_s'])
            return 'cuda' if gpu_ok else ('cpu' if cpu_ok else 'wait')
        sustained = gpu_ok and self.idle_since is not None and now - self.idle_since >= self.config['idle_s']
        if sustained and (remaining >= self.config['min_remaining_s'] or not cpu_ok):
            self.low_impact = False
            self.ultra_low_impact = False
            return 'cuda'
        return 'cpu' if cpu_ok else 'wait'

    def interrupt_target(self, current, sample, now, remaining):
        if self.last_sample is None or now - self.last_sample > self.config['poll_s'] * 3:
            return None
        if current == 'cuda':
            shared = self.config['allow_shared_gpu']
            ultra = shared and self.ultra_available(sample)
            urgent = (sample.get('memory_pressure') is True and not ultra) or sample.get('game_running') is True and not shared
            since = self.overload_since if shared else self.busy_since
            sustained = since is not None and now - since >= self.config['gpu_busy_s' if shared else 'poll_s']
            if not urgent and not sustained:
                return None
        selected = self.choose(current, sample, now, remaining, cpu_running=current == 'cpu')
        return selected if selected != current else None
