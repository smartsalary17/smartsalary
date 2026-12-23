const mongoose = require('mongoose');

const AnalyzerGeneratedFileSchema = new mongoose.Schema({
    fileName: { type: String, required: true },
    mimeType: { type: String, default: 'text/plain' },
    size: { type: Number, required: true },
    data: { type: Buffer, required: true, select: false },
    newMessageCount: { type: Number, default: 0 },
    duplicateMessageCount: { type: Number, default: 0 }
}, { timestamps: true });

AnalyzerGeneratedFileSchema.index({ createdAt: -1 });

module.exports = mongoose.model('AnalyzerGeneratedFile', AnalyzerGeneratedFileSchema);