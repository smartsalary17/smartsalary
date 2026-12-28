const express = require('express');
const router = express.Router();

const FcmInstallation = require('../models/FcmInstallation');
const { ensurePersistentStore } = require('../config/db');
const { sendFcmNotification } = require('../services/fcm');

const requireDatabase = async (res) => {
    const available = await ensurePersistentStore();

    if (available) return true;

    res.status(503).json({
        error: 'Persistent database is unavailable.'
    });

    return false;
};

router.post('/register', async (req, res, next) => {
    try {
        const { fid, platform = 'android' } = req.body || {};

        if (
            typeof fid !== 'string' ||
            !fid.trim() ||
            fid.length > 4096 ||
            platform !== 'android'
        ) {
            return res.status(400).json({
                error: 'Valid Android Firebase Installation ID required.'
            });
        }

        if (!(await requireDatabase(res))) return;

        await FcmInstallation.findOneAndUpdate(
            { fid: fid.trim() },
            {
                $set: {
                    platform: 'android'
                }
            },
            {
                upsert: true,
                new: true,
                runValidators: true,
                setDefaultsOnInsert: true
            }
        );

        res.status(201).json({
            success: true,
            message: 'Firebase installation registered.'
        });
    } catch (error) {
        next(error);
    }
});

router.delete('/installation', async (req, res, next) => {
    try {
        const { fid } = req.body || {};

        if (
            typeof fid !== 'string' ||
            !fid.trim() ||
            fid.length > 4096
        ) {
            return res.status(400).json({
                error: 'Valid Firebase Installation ID required.'
            });
        }

        if (!(await requireDatabase(res))) return;

        const result = await FcmInstallation.deleteOne({
            fid: fid.trim()
        });

        res.json({
            success: true,
            removed: result.deletedCount > 0
        });
    } catch (error) {
        next(error);
    }
});

router.post('/test', async (req, res, next) => {
    try {
        if (!(await requireDatabase(res))) return;

        const installations = await FcmInstallation.find().lean();

        if (!installations.length) {
            return res.status(404).json({
                error: 'No Android installations registered.'
            });
        }

        const results = await Promise.allSettled(
            installations.map(device =>
                sendFcmNotification(device.fid, {
                    title: 'SmartSalary Test',
                    body: 'FCM notifications are working!',
                    tag: 'smartsalary-test'
                })
            )
        );

        const sent = results.filter(
            result => result.status === 'fulfilled'
        ).length;

        const failed = results.length - sent;

        res.json({
            success: sent > 0,
            total: installations.length,
            sent,
            failed
        });
    } catch (error) {
        next(error);
    }
});

module.exports = { route: router };