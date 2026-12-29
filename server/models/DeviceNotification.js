const mongoose = require('mongoose');

const DeviceNotificationSchema = new mongoose.Schema({
    fid: {
        type: String,
        required: true,
        index: true
    },
    key: {
        type: String,
        required: true,
        unique: true
    },
    date: {
        type: String,
        required: true
    },
    type: {
        type: String,
        required: true
    },
    title: {
        type: String,
        required: true,
        maxlength: 200
    },
    body: {
        type: String,
        required: true,
        maxlength: 1000
    },
    status: {
        type: String,
        enum: ['processing', 'sent', 'failed'],
        default: 'processing'
    },
    sentAt: {
        type: Date,
        default: null
    },
    readAt: {
        type: Date,
        default: null
    }
}, { timestamps: true });

DeviceNotificationSchema.index({ fid: 1, createdAt: -1 });

module.exports = mongoose.model(
    'DeviceNotification',
    DeviceNotificationSchema
);