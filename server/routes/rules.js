const express = require('express');
const router = express.Router();
const Rules = require('../models/Rules');
const mockStore = require('../config/mockStore');
const { shouldUseMockStore, ensurePersistentStore, respondStorageUnavailable } = require('../config/db');

const isValidTime = (value) => {
    if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false;
    const [hours, minutes] = value.split(':').map(Number);
    return hours < 24 && minutes < 60;
};

const getRulesConfig = async () => {
    if (shouldUseMockStore()) return mockStore.mockRules;

    const rules = await Rules.findOne().lean();
    if (!rules) return mockStore.mockRules;
    
    // Strip _id and __v before returning to frontend
    const { _id, __v, ...safeRules } = rules;
    return safeRules;
};

const syncRulesConfig = async (rules = {}) => {
    const rulesData = { ...rules };
    delete rulesData.summaryTimeZones;
    delete rulesData.summaryDates;

    if (shouldUseMockStore()) {
        Object.assign(mockStore.mockRules, rulesData);
        return;
    }

    // Strip _id and __v before saving to DB
    delete rulesData._id;
    delete rulesData.__v;

    await Rules.findOneAndUpdate({}, rulesData, { upsert: true, new: true });
};

router.put('/summary-time-zones', async (req, res, next) => {
    try {
        const { summaryTimeZones } = req.body;
        if (
            !Array.isArray(summaryTimeZones) ||
            summaryTimeZones.length !== 3 ||
            summaryTimeZones.some(zone => (
                !zone ||
                !isValidTime(zone.start) ||
                !isValidTime(zone.end)
            ))
        ) {
            return res.status(400).json({
                error: 'Exactly three time ranges with valid start and end times are required.'
            });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        if (shouldUseMockStore()) {
            mockStore.mockRules.summaryTimeZones = summaryTimeZones;
        } else {
            await Rules.findOneAndUpdate(
                {},
                { $set: { summaryTimeZones } },
                { upsert: true, new: true, runValidators: true }
            );
        }

        req.app.get('io').emit('state_changed', { type: 'rules' });
        res.json({ success: true, summaryTimeZones });
    } catch (e) { next(e); }
});

router.put('/summary-dates', async (req, res, next) => {
    try {
        const { summaryDates } = req.body;
        const validDates = Array.isArray(summaryDates) && summaryDates.every(date => {
            if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
            const parsedDate = new Date(`${date}T00:00:00.000Z`);
            return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === date;
        });
        if (!validDates) {
            return res.status(400).json({ error: 'summaryDates must be an array of valid YYYY-MM-DD dates.' });
        }

        const normalizedDates = [...new Set(summaryDates)];
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        if (shouldUseMockStore()) {
            mockStore.mockRules.summaryDates = normalizedDates;
        } else {
            await Rules.findOneAndUpdate(
                {},
                { $set: { summaryDates: normalizedDates } },
                { upsert: true, new: true, runValidators: true }
            );
        }

        req.app.get('io').emit('state_changed', { type: 'rules' });
        res.json({ success: true, summaryDates: normalizedDates });
    } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
    try {
        if (shouldUseMockStore()) return res.json(mockStore.mockRules);
        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }
        res.json(await getRulesConfig());
    } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
    try {
        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        await syncRulesConfig(req.body);
        req.app.get('io').emit('state_changed', { type: 'rules' });
        res.json({ success: true });
    } catch (e) { next(e); }
});

module.exports = { route: router, getRulesConfig, syncRulesConfig };
