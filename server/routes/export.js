
const express = require('express');
const Attendance = require('../models/Attendance');
const AttendanceRecord = require('../models/AttendanceRecord');
const mockStore = require('../config/mockStore');
const {
    shouldUseMockStore,
    ensurePersistentStore,
    respondStorageUnavailable
} = require('../config/db');
const { generateAttendancePdf } = require('../services/attendancePdfService');
const { generateSummaryPdf } = require('../services/summaryPdfService');

const router = express.Router();

const getAvailableYears = async (source) => {
    let dates = [];

    if (source === 'system') {
        if (shouldUseMockStore()) {
            dates = Object.keys(mockStore.mockAttendance || {});
        } else {
            dates = await Attendance.distinct('date');
        }
    } else if (source === 'whatsapp') {
        if (shouldUseMockStore()) {
            const error = new Error(
                'WhatsApp attendance requires persistent database storage.'
            );
            error.status = 503;
            error.code = 'STORAGE_UNAVAILABLE';
            throw error;
        }

        dates = await AttendanceRecord.distinct('date');
    } else {
        const error = new Error('Invalid attendance source.');
        error.status = 400;
        throw error;
    }

    const currentYear = new Date().getFullYear();

    return [...new Set(
        dates
            .filter(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
            .map(date => Number(date.slice(0, 4)))
            .filter(year => year > 0 && year <= currentYear)
    )].sort((a, b) => b - a);
};

router.get('/available-years', async (req, res, next) => {
    try {
        const source = String(req.query.source || '');

        if (!shouldUseMockStore() && !(await ensurePersistentStore())) {
            return await respondStorageUnavailable(res);
        }

        const years = await getAvailableYears(source);

        return res.json({
            success: true,
            source,
            years
        });
    } catch (error) {
        if (error.status) {
            return res.status(error.status).json({
                success: false,
                error: error.message,
                code: error.code
            });
        }

        return next(error);
    }
});

router.post('/attendance-pdf', async (req, res, next) => {
    try {
        const { source, month, year, employees } = req.body || {};

        const result = await generateAttendancePdf({
            source,
            month: Number(month),
            year: Number(year),
            employees
        });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${result.filename}"`
        );
        res.setHeader('Content-Length', result.buffer.length);

        return res.send(result.buffer);
    } catch (error) {
        if (error.status) {
            return res.status(error.status).json({
                success: false,
                error: error.message,
                code: error.code
            });
        }

        if (
            error.message?.startsWith('Invalid ') ||
            error.message?.startsWith('Month ') ||
            error.message?.startsWith('Select ') ||
            error.message?.startsWith('No valid ')
        ) {
            return res.status(400).json({
                success: false,
                error: error.message
            });
        }

        return next(error);
    }
});


router.post('/summary-pdf', async (req, res, next) => {
    try {
        const result = await generateSummaryPdf(req.body || {});

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${result.filename}"`
        );
        res.setHeader('Content-Length', result.buffer.length);

        return res.send(result.buffer);
    } catch (error) {
        if (error.status) {
            return res.status(error.status).json({
                success: false,
                error: error.message,
                code: error.code
            });
        }

        return next(error);
    }
});
module.exports = { route: router };
