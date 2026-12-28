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
        enum: ['android'],
        default: 'android'
    }
}, { timestamps: true });

module.exports = mongoose.model('FcmInstallation', FcmInstallationSchema);