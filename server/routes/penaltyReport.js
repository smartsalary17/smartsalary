const express = require('express');
const PenaltyRecord = require('../models/PenaltyRecord');
const {
    ensurePersistentStore,
    respondStorageUnavailable,
    shouldUseMockStore
} = require('../config/db');
const mockStore = require('../config/mockStore');

const router = express.Router();

router.get('/', async (req, res, next) => {
    try {
        const isMock = shouldUseMockStore();

        if (!isMock && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const { month, year, date, employeeId } = req.query;
        const filter = {};

        if (date) {
            filter.date = String(date);
        } else if (month && year) {
            const m = String(month).padStart(2, '0');
            filter.date = { $regex: '^' + year + '-' + m + '-' };
        }

        if (employeeId) {
            filter.employeeId = String(employeeId);
        }

        let records;

        if (isMock) {
            records = [...mockStore.mockAnalyzerPenalties.values()]
                .filter(rec => {
                    if (date && rec.date !== String(date)) return false;
                    if (month && year && !String(rec.date).startsWith(`${year}-${String(month).padStart(2, '0')}-`)) return false;
                    if (employeeId && String(rec.employeeId || '') !== String(employeeId)) return false;
                    return true;
                })
                .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.name).localeCompare(String(b.name)));
        } else {
            records = await PenaltyRecord.find(filter)
                .sort({ date: -1, name: 1 })
                .lean();
        }

        const byEmployee = new Map();

        for (const rec of records) {
            const key = String(rec.name || '').toLowerCase();
            const existing = byEmployee.get(key) || {
                name: rec.name,
                employeeId: rec.employeeId || null,
                total: 0,
                count: 0,
                reasons: new Set()
            };

            existing.total += Number(rec.penalty || 0);
            existing.count += 1;

            if (rec.penaltyReason) {
                existing.reasons.add(rec.penaltyReason);
            }

            byEmployee.set(key, existing);
        }

        const aggregated = Array.from(byEmployee.values())
            .map(e => ({
                name: e.name,
                employeeId: e.employeeId,
                total: e.total,
                count: e.count,
                reasons: Array.from(e.reasons).join(' | ')
            }))
            .sort((a, b) => b.total - a.total);

        const allDates = isMock
            ? [...mockStore.mockAnalyzerPenalties.values()].map(rec => rec.date)
            : await PenaltyRecord.distinct('date');

        const availableMonths = Array.from(
            new Set(allDates.map(d => String(d).slice(0, 7)))
        ).sort().reverse();

        res.json({
            success: true,
            count: records.length,
            records,
            aggregated,
            availableMonths
        });
    } catch (e) {
        next(e);
    }
});

router.delete('/', async (req, res, next) => {
    try {
        const { date } = req.query;

        if (!date) {
            return res.status(400).json({ error: 'date is required.' });
        }

        if (shouldUseMockStore()) {
            let deleted = 0;

            for (const [id, rec] of mockStore.mockAnalyzerPenalties.entries()) {
                if (String(rec.date) === String(date)) {
                    mockStore.mockAnalyzerPenalties.delete(id);
                    deleted++;
                }
            }

            return res.json({ success: true, deleted });
        }

        if (!(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const result = await PenaltyRecord.deleteMany({
            date: String(date)
        });

        res.json({
            success: true,
            deleted: result.deletedCount || 0
        });
    } catch (e) {
        next(e);
    }
});

module.exports = { route: router };