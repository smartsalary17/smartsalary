const mongoose = require('mongoose');

const FcmInstallationSchema = new mongoose.Schema({
    fid: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        maxlength: 4096
    },
    platform: {
        type: String,
        enum: ['android', 'web', 'ios'],
        default: 'android'
    },
    deviceKeyHash: {
        type: String,
        select: false,
        default: null
    },
    reminderEnabled: {
        type: Boolean,
        default: true
    },
    reminderHour: {
        type: Number,
        default: 22,
        min: 0,
        max: 23
    },
    reminderMinute: {
        type: Number,
        default: 0,
        min: 0,
        max: 59
    },
    timezone: {
        type: String,
        default: 'Asia/Kolkata'
    }
}, { timestamps: true });

module.exports = mongoose.model('FcmInstallation', FcmInstallationSchema);