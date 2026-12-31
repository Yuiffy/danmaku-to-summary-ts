'use strict';

/** Remove optional visuals to restore the source frame; never invent new crop coordinates or safety. */
function applyVisualQaRepair(raw, response) {
    if (!Array.isArray(response?.repairs) || !response.repairs.length) throw new Error('No removable visual QA issue');
    const effects = raw.effects.map(row => ({ ...row })), seen = new Set();
    for (const repair of response.repairs) {
        const effect = effects.find(row => row.momentId === repair.momentId);
        if (!effect || seen.has(repair.momentId) || !Array.isArray(repair.remove) || !repair.remove.length
            || Object.keys(repair).some(key => !['momentId', 'remove', 'reason'].includes(key))
            || new Set(repair.remove).size !== repair.remove.length
            || repair.remove.some(key => !['filter', 'sticker', 'zoom', 'faceInset', 'focusInset', 'danmaku'].includes(key) || !effect[key])) {
            throw new Error('Invalid visual QA removal');
        }
        seen.add(repair.momentId);
        if (effect.faceInset?.mode === 'retain' && effect.zoom && repair.remove.some(key => key === 'faceInset' || key === 'zoom')) {
            effect.zoom = null;
            effect.faceInset = null;
        }
        if (repair.remove.includes('zoom') && effect.sticker?.kind === 'composition') effect.sticker = null;
        if (repair.remove.includes('danmaku') && (effect.sound?.id ?? effect.sound) === 'bubble_pop') effect.sound = null;
        for (const key of repair.remove) effect[key] = null;
    }
    return { ...raw, effects: effects.filter(row => row.zoom || row.faceInset || row.focusInset || row.sticker || row.danmaku || row.sound || row.filter) };
}

module.exports = { applyVisualQaRepair };
