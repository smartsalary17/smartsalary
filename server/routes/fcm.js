
const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const FcmInstallation = require('../models/FcmInstallation');
const DeviceNotification = require('../models/DeviceNotification');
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

const hashDeviceKey = (deviceKey) => {
    if (
        typeof deviceKey !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(deviceKey)
    ) {
        return null;
    }

    return crypto.createHash('sha256').update(deviceKey).digest('hex');
};

const verifyDeviceKey = (deviceKey, storedHash) => {
    const suppliedHash = hashDeviceKey(deviceKey);

    if (
        !suppliedHash ||
        typeof storedHash !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(storedHash)
    ) {
        return false;
    }

    return crypto.timingSafeEqual(
        Buffer.from(suppliedHash, 'hex'),
        Buffer.from(storedHash, 'hex')
    );
};

const getAuthenticatedInstallation = async (fid, deviceKey) => {
    const installation = await FcmInstallation.findOne({
        fid
    }).select('+deviceKeyHash');

    if (
        !installation ||
        !verifyDeviceKey(deviceKey, installation.deviceKeyHash)
    ) {
        return null;
    }

    return installation;
};


router.post('/register', async (req, res, next) => {
    try {
        const {
            fid,
            platform = 'android',
            deviceKey
        } = req.body || {};

        const headerDeviceKey = req.headers['x-device-key'];

        if (
            typeof fid !== 'string' ||
            !fid.trim() ||
            fid.length > 4096 ||
            !['android', 'web', 'ios'].includes(platform) ||
            !hashDeviceKey(deviceKey) ||
            headerDeviceKey !== deviceKey
        ) {
            return res.status(400).json({
                error: 'Valid installation platform and device credentials required.'
            });
        }

        if (!(await requireDatabase(res))) return;

        const normalizedFid = fid.trim();

        let installation = await FcmInstallation.findOne({
            fid: normalizedFid
        }).select('+deviceKeyHash');

        if (!installation) {
            try {
                await FcmInstallation.create({
                    fid: normalizedFid,
                    platform,
                    deviceKeyHash: hashDeviceKey(deviceKey)
                });

                return res.status(201).json({
                    success: true,
                    message: 'Firebase installation registered.'
                });
            } catch (error) {
                if (error.code !== 11000) throw error;

                installation = await FcmInstallation.findOne({
                    fid: normalizedFid
                }).select('+deviceKeyHash');

                if (!installation) throw error;
            }
        }

        if (!installation.deviceKeyHash) {
            return res.status(409).json({
                error: 'Legacy installation requires controlled migration.'
            });
        }

        if (!verifyDeviceKey(deviceKey, installation.deviceKeyHash)) {
            return res.status(409).json({
                error: 'Installation is registered with different device credentials.'
            });
        }

        installation.platform = platform;
        await installation.save();

        return res.json({
            success: true,
            message: 'Firebase installation verified.'
        });
    } catch (error) {
        next(error);
    }
});

router.get('/settings', async (req, res, next) => {
    try {
        const fid = req.query.fid;
        const deviceKey = req.headers['x-device-key'];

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

        const installation = await getAuthenticatedInstallation(
            fid.trim(),
            deviceKey
        );

        if (!installation) {
            return res.status(401).json({
                error: 'Device authentication failed.'
            });
        }

        res.json({
            success: true,
            enabled: installation.reminderEnabled,
            hour: installation.reminderHour,
            minute: installation.reminderMinute,
            timezone: installation.timezone
        });
    } catch (error) {
        next(error);
    }
});

router.get('/notifications', async (req, res, next) => {
    try {
        const fid = req.query.fid;
        const deviceKey = req.headers['x-device-key'];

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

        const installation = await getAuthenticatedInstallation(
            fid.trim(),
            deviceKey
        );

        if (!installation) {
            return res.status(401).json({
                error: 'Device authentication failed.'
            });
        }

        const notifications = await DeviceNotification.find({
            fid: installation.fid,
            status: 'sent'
        })
            .select('key date type title body sentAt readAt createdAt')
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();

        res.json({
            success: true,
            notifications
        });
    } catch (error) {
        next(error);
    }
});

router.put('/settings', async (req, res, next) => {
    try {
        const { fid, enabled, hour, minute } = req.body || {};
        const deviceKey = req.headers['x-device-key'];

        if (
            typeof fid !== 'string' ||
            !fid.trim() ||
            fid.length > 4096 ||
            typeof enabled !== 'boolean' ||
            !Number.isInteger(hour) || hour < 0 || hour > 23 ||
            !Number.isInteger(minute) || minute < 0 || minute > 59
        ) {
            return res.status(400).json({
                error: 'Invalid device reminder settings.'
            });
        }

        if (!(await requireDatabase(res))) return;

        const installation = await getAuthenticatedInstallation(
            fid.trim(),
            deviceKey
        );

        if (!installation) {
            return res.status(401).json({
                error: 'Device authentication failed.'
            });
        }

        installation.reminderEnabled = enabled;
        installation.reminderHour = hour;
        installation.reminderMinute = minute;
        installation.timezone = 'Asia/Kolkata';

        await installation.save();

        res.json({
            success: true,
            enabled: installation.reminderEnabled,
            hour: installation.reminderHour,
            minute: installation.reminderMinute,
            timezone: installation.timezone
        });
    } catch (error) {
        next(error);
    }
});

router.delete('/installation', async (req, res, next) => {
    try {
        const { fid } = req.body || {};
        const deviceKey = req.headers['x-device-key'];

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

        const installation = await getAuthenticatedInstallation(
            fid.trim(),
            deviceKey
        );

        if (!installation) {
            return res.status(401).json({
                error: 'Device authentication failed.'
            });
        }

        await FcmInstallation.deleteOne({
            _id: installation._id
        });

        res.json({
            success: true,
            removed: true
        });
    } catch (error) {
        next(error);
    }
});

router.post('/test', async (req, res, next) => {
    try {
        const { fid } = req.body || {};
        const deviceKey = req.headers['x-device-key'];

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

        const installation = await getAuthenticatedInstallation(
            fid.trim(),
            deviceKey
        );

        if (!installation) {
            return res.status(401).json({
                error: 'Device authentication failed.'
            });
        }

        await sendFcmNotification(installation.fid, {
            title: 'SmartSalary Test',
            body: 'FCM notifications are working!',
            tag: 'smartsalary-test'
        }, installation.platform);

        res.json({
            success: true,
            sent: 1,
            failed: 0
        });
    } catch (error) {
        next(error);
    }
});

module.exports = { route: router };
