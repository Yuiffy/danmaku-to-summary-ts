import { createOwnDelivery } from './ownDelivery';

const row = (index: number, action = 'auto_queue') => ({
    window: { index, start: index * 10, end: index * 10 + 8 }, output: { metadataPath: index + '.json' },
    uploadReady: true, automaticPublicationRequired: true, publicationReview: { status: 'passed' }, publicationDecision: { action }
});

function fixture() {
    const registered = new Set<number>();
    const events: string[] = [];
    let checkpoint: any, last: any;
    const io = {
        count: 3, binding: 'source',
        assertCurrent: jest.fn(),
        restore: (slot: any) => row(slot.index),
        persist: (state: any) => { checkpoint = structuredClone(state); },
        register: jest.fn(async (rows: any[]) => {
            const ids = rows.map(item => item.window.index);
            const createdReviewIndices = ids.filter(id => !registered.has(id));
            ids.forEach(id => registered.add(id));
            events.push('register:' + ids.join(','));
            return {
                createdReviewIndices,
                clipStatusByReviewIndex: Object.fromEntries(ids.map(i => [i, 'review'])),
                clipIdsByReviewIndex: Object.fromEntries(ids.map(i => [i, i + 100]))
            };
        }),
        enqueue: jest.fn(async (rows: any[]) => {
            const id = rows[0].window.index + 100;
            events.push('enqueue:' + id);
            expect(checkpoint.slots.find(slot => slot.id === id)).toMatchObject({ id, receipt: { outcomeUnknown: true } });
            return { queuedIds: [id], results: [{ id, status: 'queued' }] };
        }),
        save: (_rows: any[], _registry: unknown, publication: any) => { last = publication; }
    };
    return { io, events, checkpoint: () => checkpoint, last: () => last };
}

test('out of order finals publish independently, preserve IDs and never submit held or rejected rows', async () => {
    const f = fixture(), delivery = createOwnDelivery(f.io);
    await delivery.accept(row(2));
    expect(f.events).toEqual(['register:2', 'enqueue:102']);
    await Promise.all([delivery.accept(row(3, 'needs_human')), delivery.accept(row(1))]);
    await delivery.finish([row(1), row(2), row(3), row(100005, 'rejected')]);
    expect(f.events).toEqual(['register:2', 'enqueue:102', 'register:2,3', 'register:1,2,3', 'enqueue:101', 'register:1,2,3,100005']);
    expect(f.last()).toMatchObject({ queuedIds: [102, 101] });
    expect(f.io.enqueue).toHaveBeenCalledTimes(2);
});

test('an ambiguous enqueue is durable across recovery, does not block siblings and cannot be retried', async () => {
    const f = fixture(), delivery = createOwnDelivery(f.io);
    f.io.enqueue.mockRejectedValueOnce(new Error('response lost'));
    await delivery.accept(row(1));
    const restart = createOwnDelivery({ ...f.io, checkpoint: f.checkpoint() });
    expect(restart.restored(1)).toEqual(row(1));
    await restart.accept(row(2));
    await restart.accept(row(3, 'needs_human'));
    await restart.finish([row(1), row(2), row(3)]);
    expect(f.io.enqueue).toHaveBeenCalledTimes(2);
    expect(f.last()).toMatchObject({ outcomeUnknown: true, unknownIds: [101], queuedIds: [102] });
    expect(() => createOwnDelivery({ ...f.io, checkpoint: f.checkpoint(), binding: 'changed' })).toThrow(/source/);
    await expect(restart.accept(row(1))).rejects.toThrow(/Duplicate/);
});

test('a registration refresh, blocked ID, or stale source cannot supply enqueue authority', async () => {
    const f = fixture();
    await f.io.register([row(1)]);
    const delivery = createOwnDelivery(f.io);
    await delivery.accept(row(1));
    f.io.register.mockResolvedValueOnce({ createdReviewIndices: [2],
        clipIdsByReviewIndex: { 1: 101, 2: 102 }, clipStatusByReviewIndex: { 2: 'needs_review' } });
    await delivery.accept(row(2));
    f.io.assertCurrent.mockImplementationOnce(() => { throw new Error('source changed'); });
    await expect(delivery.accept(row(3))).rejects.toThrow(/changed/);
    expect(f.io.enqueue).not.toHaveBeenCalled();
});

test('recovers a failed registration on a newly created ID, never treating an ambiguous decision as an approval', async () => {
    const f = fixture();
    f.io.register.mockImplementationOnce(async () => null as any);
    const delivery = createOwnDelivery(f.io);
    await delivery.accept(row(1));
    expect(f.io.enqueue).not.toHaveBeenCalled();
    await delivery.accept({ ...row(2), publicationReview: { status: 'needs_review' } });
    await delivery.accept({ ...row(3), uploadReady: false });
    await delivery.finish([row(1), row(2), row(3)]);
    expect(f.last().queuedIds).toEqual([101]);
    expect(f.io.enqueue).toHaveBeenCalledTimes(1);
});

test('a persistent registration error cannot mark a batch complete or silently authorize a retry', async () => {
    const f = fixture();
    f.io.register.mockResolvedValue(null as any);
    const delivery = createOwnDelivery({ ...f.io, count: 1 });
    await delivery.accept(row(1));
    await expect(delivery.finish([row(1)])).rejects.toThrow(/registration incomplete/);
    expect(f.checkpoint().slots).toHaveLength(1);
    expect(f.io.enqueue).not.toHaveBeenCalled();
});

test('a failed final append cannot silently discard deferred selection records', async () => {
    const f = fixture();
    const delivery = createOwnDelivery({ ...f.io, count: 1 });
    await delivery.accept(row(1));
    f.io.register.mockResolvedValueOnce(null as any);
    await expect(delivery.finish([row(1), row(11000, 'needs_human')])).rejects.toThrow(/registration incomplete/);
    expect(f.io.enqueue).toHaveBeenCalledTimes(1);
});
