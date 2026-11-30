const mongoose = require('mongoose');
const RulesSchema = new mongoose.Schema({
    grace: Number,
    lateN: Number,
    lateType: String,
    lateFixed: Number,
    summaryTimeZones: [{
        _id: false,
        start: String,
        end: String
    }],
    summaryDates: [String]
});
module.exports = mongoose.model('Rules', RulesSchema);
