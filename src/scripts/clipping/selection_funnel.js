'use strict';
function createSelectionFunnel(candidates, diagnostics, clips) {
    return { localSignals: candidates.length, modelRecall: Number(diagnostics.candidatePool?.chunkModelCandidates || 0),
        recallPoolAfterMerge: Number(diagnostics.recallPool?.afterMerge || diagnostics.candidatePool?.rerankCandidates || 0),
        globalSelected: Array.isArray(diagnostics.ranking?.selected) ? diagnostics.ranking.selected.length : clips.length,
        detailAccepted: Array.isArray(diagnostics.detailBatches) ? diagnostics.detailBatches.reduce((sum, batch) => sum + Number(batch.accepted || 0), 0) : clips.length };
}
module.exports = { createSelectionFunnel };
