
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

const isValidDate = (date) => {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsedDate = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === date;
};

const normalizeSummaryDates = (value) => {
    const result = {};

    if (Array.isArray(value)) {
        value.forEach(date => {
            if (!isValidDate(date)) return;
            const month = date.slice(0, 7);
            if (!result[month]) result[month] = [];
            result[month].push(date);
        });
    } else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([month, dates]) => {
            if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !Array.isArray(dates)) return;
            const validDates = [...new Set(dates.filter(date => (
                isValidDate(date) && date.slice(0, 7) === month
            )))];
            if (validDates.length) result[month] = validDates;
        });
    }

    return result;
};

const getRulesConfig = async () => {
    if (shouldUseMockStore()) {
        mockStore.mockRules.summaryDates = normalizeSummaryDates(mockStore.mockRules.summaryDates);
        return mockStore.mockRules;
    }

    const rules = await Rules.findOne().lean();
    if (!rules) return mockStore.mockRules;

    const summaryDates = normalizeSummaryDates(rules.summaryDates);

    if (JSON.stringify(summaryDates) !== JSON.stringify(rules.summaryDates)) {
        await Rules.findByIdAndUpdate(rules._id, { $set: { summaryDates } });
    }

    const { _id, __v, ...safeRules } = rules;
    return { ...safeRules, summaryDates };
};

const syncRulesConfig = async (rules = {}) => {
    const rulesData = { ...rules };
    delete rulesData.summaryTimeZones;
    delete rulesData.summaryDates;

    if (shouldUseMockStore()) {
        Object.assign(mockStore.mockRules, rulesData);
        return;
    }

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
        const { month, summaryDates } = req.body;

        if (
            typeof month !== 'string' ||
            !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
            !Array.isArray(summaryDates) ||
            !summaryDates.every(date => isValidDate(date) && date.slice(0, 7) === month)
        ) {
            return res.status(400).json({
                error: 'A valid YYYY-MM month and matching YYYY-MM-DD dates are required.'
            });
        }

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const normalizedDates = [...new Set(summaryDates)];

        if (shouldUseMockStore()) {
            const currentDates = normalizeSummaryDates(mockStore.mockRules.summaryDates);
            currentDates[month] = normalizedDates;
            if (!normalizedDates.length) delete currentDates[month];
            mockStore.mockRules.summaryDates = currentDates;
        } else {
            const existingRules = await Rules.findOne().lean();
            const currentDates = normalizeSummaryDates(existingRules?.summaryDates);

            if (JSON.stringify(currentDates) !== JSON.stringify(existingRules?.summaryDates)) {
                await Rules.findOneAndUpdate(
                    {},
                    { $set: { summaryDates: currentDates } },
                    { upsert: true, new: true }
                );
            }

            await Rules.findOneAndUpdate(
                {},
                { $set: { [`summaryDates.${month}`]: normalizedDates } },
                { upsert: true, new: true }
            );

            if (!normalizedDates.length) {
                await Rules.findOneAndUpdate(
                    {},
                    { $unset: { [`summaryDates.${month}`]: 1 } }
                );
            }
        }

        const updatedRules = await getRulesConfig();

        req.app.get('io').emit('state_changed', { type: 'rules' });
        res.json({
            success: true,
            month,
            summaryDates: updatedRules.summaryDates
        });
    } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
    try {
        if (shouldUseMockStore()) return res.json(await getRulesConfig());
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
