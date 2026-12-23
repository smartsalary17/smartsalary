let mockEmployees = [];
const mockEmployeeAssets = new Map();
const mockAnalyzerFiles = new Map();
const mockAnalyzerMessages = new Map();
const mockAnalyzerGeneratedFiles = new Map();
const mockAnalyzerAttendance = new Map();
const mockAnalyzerPenalties = new Map();
const mockNameMappings = [];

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

module.exports = {
    mockEmployees,
    mockEmployeeAssets,
    mockAttendance,
    mockRules,
    mockAnalyzerFiles,
    mockAnalyzerMessages,
    mockAnalyzerGeneratedFiles,
    mockAnalyzerAttendance,
    mockAnalyzerPenalties,
    mockNameMappings
};