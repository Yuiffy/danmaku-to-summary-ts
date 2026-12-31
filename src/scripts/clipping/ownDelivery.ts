type Row = Record<string, any>;
type Registry = {
    clipIdsByReviewIndex: Record<number, number>;
    createdReviewIndices?: number[];
    clipStatusByReviewIndex?: Record<number, string>;
};
type Receipt = {
    queuedIds?: number[];
    results?: Row[];
    outcomeUnknown?: boolean;
    error?: string;
};
type Slot = { index: number; metadataPath: string; id?: number; receipt?: Receipt; precision?: boolean };
type Checkpoint = { version: 1; binding: string; slots: Slot[] };
interface Ports {
    binding: string;
    count: number;
    checkpoint?: Checkpoint;
    restore(slot: Slot): Row;
    persist(state: Checkpoint): void;
    assertCurrent(row: Row): void;
    register(rows: Row[]): Promise<Registry | null>;
    enqueue?(rows: Row[], registry: Registry): Promise<Receipt>;
    save(rows: Row[], registry: Registry | undefined, publication: Receipt): void;
}

function indexOf(row: Row): number {
    const index = row.reviewIndex ?? row.window?.index;
    if (!Number.isSafeInteger(index) || index < 1 || !row.output?.metadataPath) throw new Error('Invalid incremental review identity');
    return index;
}

function aggregate(slots: Slot[]) {
    const queuedIds = new Set<number>(), results: Row[] = [];
    const unknownIds: number[] = [];
    for (const slot of slots) {
        const receipt = slot.receipt;
        if (!receipt) continue;
        for (const id of receipt.queuedIds || []) queuedIds.add(id);
        results.push(...(receipt.results || []));
        if (receipt.outcomeUnknown && slot.id) unknownIds.push(slot.id);
        if (receipt.error && !receipt.outcomeUnknown && slot.id) results.push({ id: slot.id, error: receipt.error });
    }
    return { enabled: true, mode: 'auto', queuedIds: [...queuedIds], results,
        ...(unknownIds.length ? { outcomeUnknown: true, unknownIds } : {}) };
}

/** Only registry writes and automatic enqueue intents are serialized. A completed
 * review never waits for an unrelated encoder or model call. */
export function createOwnDelivery(io: Ports) {
    const state: Checkpoint = io.checkpoint ?? { version: 1, binding: io.binding, slots: [] };
    if (state.version !== 1 || state.binding !== io.binding || !Array.isArray(state.slots)) {
        throw new Error('Automatic delivery source or selected windows changed; preserve the existing IDs for review');
    }
    const delivered = new Map<number, Row>();
    for (const slot of state.slots) {
        if (delivered.has(slot.index) || slot.index > io.count) throw new Error('Invalid saved delivery slot');
        const row = io.restore(slot);
        if (indexOf(row) !== slot.index || row.output.metadataPath !== slot.metadataPath) throw new Error('Saved delivery identity changed');
        delivered.set(slot.index, row);
    }
    let commits = Promise.resolve();
    let failure: unknown;
    let registry: Registry | undefined;
    const snapshot = () => [...delivered.values()].sort((a, b) => a.window.start - b.window.start || indexOf(a) - indexOf(b));
    // Only live, approved work is eligible. Recovered metadata cannot grant permission.
    const pending = new Map<number, Row>();
    const register = async (rows: Row[]) => {
        const next = await io.register(rows);
        if (!next) return;
        for (const slot of state.slots) {
            const id = next.clipIdsByReviewIndex[slot.index];
            if (!Number.isSafeInteger(id) || id < 1 || (slot.id && slot.id !== id)) throw new Error('Incremental upload ID changed');
            slot.id = id;
        }
        registry = next;
        io.persist(state);
        for (const [index, row] of pending) {
            const slot = state.slots.find(item => item.index === index)!;
            pending.delete(index);
            if (!io.enqueue || slot.receipt || !next.createdReviewIndices?.includes(index)
                || next.clipStatusByReviewIndex?.[index] !== 'review') continue;
            io.assertCurrent(row);
            // Persist uncertainty BEFORE invoking the external worker. A restart can
            // reconcile its status but must never resubmit an ambiguous request.
            slot.receipt = { outcomeUnknown: true };
            io.persist(state);
            io.save(rows, registry, aggregate(state.slots));
            try { slot.receipt = await io.enqueue([row], next); }
            catch { slot.receipt = { outcomeUnknown: true }; }
            io.persist(state);
            if (slot.receipt.queuedIds?.includes(slot.id!)) next.clipStatusByReviewIndex[index] = 'queued';
        }
    };
    const commit = async (row: Row, precision: boolean) => {
        const index = indexOf(row);
        if (index > io.count || delivered.has(index)) throw new Error('Duplicate or unexpected final candidate');
        io.assertCurrent(row);
        delivered.set(index, row);
        const slot: Slot = { index, metadataPath: row.output.metadataPath, precision };
        state.slots.push(slot);
        // Binding and final path survive a crash before or during registry import.
        io.persist(state);
        const rows = snapshot();
        io.save(rows, registry, aggregate(state.slots));
        if (io.enqueue && row.uploadReady === true && !row.preRenderHold && row.automaticPublicationRequired === true
            && row.publicationReview?.status === 'passed' && row.publicationDecision?.action === 'auto_queue') {
            pending.set(index, row);
        }
        await register(rows);
        io.save(rows, registry, aggregate(state.slots));
    };
    return {
        restored(index: number) { return delivered.get(index); },
        priorStyle(index: number) {
            const slot = state.slots.find(item => item.index === index);
            if (!slot) return;
            return (slot.precision ?? delivered.get(index)?.editorialStyle?.selected === 'precision') ? 'precision' : 'other';
        },
        async accept(row: Row, precision = row.editorialStyle?.selected === 'precision') {
            const task = commits.then(() => {
                if (failure) throw failure;
                return commit(row, precision);
            });
            commits = task.catch(error => { failure = error; });
            await task;
            return row;
        },
        async finish(rows: Row[]) {
            await commits;
            if (failure) throw failure;
            if (delivered.size !== io.count || state.slots.some(slot => !rows.some(row =>
                indexOf(row) === slot.index && row.output.metadataPath === slot.metadataPath))) {
                throw new Error('Incomplete automatic review manifest');
            }
            // Refresh statuses and recover a failed import only if this run obtains a new ID.
            await register(rows);
            io.save(rows, registry, aggregate(state.slots));
            if (rows.some(row => !registry?.clipIdsByReviewIndex[indexOf(row)])) {
                throw new Error('Review saved but registration incomplete; retry the existing manifest');
            }
        }
    };
}
