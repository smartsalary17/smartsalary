let mockEmployees = [];
const mockEmployeeAssets = new Map();
const mockAnalyzerFiles = new Map();

let mockAttendance = {};
let mockRules = {
    grace: 10,
    lateN: 3,
    lateType: 'halfday',
    lateFixed: 500,
    summaryTimeZones: [
        { start: '02:15', end: '02:45' },
        { start: '05:00', end: '05:15' },
        { start: '05:15', end: '06:30' }
    ],
    summaryDates: []
};

module.exports = { mockEmployees, mockEmployeeAssets, mockAttendance, mockRules, mockAnalyzerFiles };
