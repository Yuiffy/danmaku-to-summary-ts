// A per-turn deletion quota outlives the interactive turn in a persistent worker.
export function assertClipWorkerEnvironment(env: NodeJS.ProcessEnv, service = 'background-clip-queue-runner'): void {
    if (env.CODEBUDDY_SAFE_DELETE_ENABLED === '1' && env.CODEBUDDY_SAFE_DELETE_BULK_GUARD
        && /[\\/]node-language-shim\.cjs(?=["'\s]|$)/i.test(env.NODE_OPTIONS ?? '')) {
        throw Object.assign(new Error(
            `Interactive safe-delete quota would block clip lock cleanup. Re-register ${service} from a production terminal.`
        ), { code: 'CLIP_WORKER_INTERACTIVE_ENV' });
    }
}
