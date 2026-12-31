const mongoose = require('mongoose');

const RulesSchema = new mongoose.Schema({
    grace: Number,
    lateN: Number,
    lateType: String,
    lateFixed: Number,
    summaryTimeZones: [{
        start: String,
        end: String
    }],
    summaryDates: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    }
});

module.exports = mongoose.model('Rules', RulesSchema);