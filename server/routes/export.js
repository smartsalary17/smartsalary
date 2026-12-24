const express = require('express');
const { generateAttendancePdf } = require('../services/attendancePdfService');

const router = express.Router();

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

        if (error.message?.startsWith('Invalid ') ||
            error.message?.startsWith('Month ') ||
            error.message?.startsWith('Select ') ||
            error.message?.startsWith('No valid ')) {
            return res.status(400).json({
                success: false,
                error: error.message
            });
        }

        return next(error);
    }
});

module.exports = { route: router };
