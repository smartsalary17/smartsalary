const mongoose = require('mongoose');

const AnalyzerMessageSchema = new mongoose.Schema({
    hash: { type: String, required: true, unique: true, index: true },
    date: { type: String, required: true, index: true },
    time: { type: String, default: '' },
    sender: { type: String, default: '' },
    message: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
}, { versionKey: false });

module.exports = mongoose.model('AnalyzerMessage', AnalyzerMessageSchema);