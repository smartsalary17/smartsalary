const mongoose = require('mongoose');

const AnalyzerFileSchema = new mongoose.Schema({
    fileName: { type: String, required: true },
    mimeType: { type: String, required: true, default: 'text/plain' },
    size: { type: Number, required: true },
    contentHash: { type: String, select: false },
    data: { type: Buffer, required: true, select: false }
}, { timestamps: true });

AnalyzerFileSchema.index({ createdAt: -1 });
AnalyzerFileSchema.index({ contentHash: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('AnalyzerFile', AnalyzerFileSchema);