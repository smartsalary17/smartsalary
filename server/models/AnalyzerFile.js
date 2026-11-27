
const mongoose = require('mongoose');

const AnalyzerFileSchema = new mongoose.Schema({
    fileName: { type: String, required: true },
    mimeType: { type: String, required: true, default: 'text/plain' },
    size: { type: Number, required: true },
    data: { type: Buffer, required: true, select: false }
}, { timestamps: true });

AnalyzerFileSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AnalyzerFile', AnalyzerFileSchema);
