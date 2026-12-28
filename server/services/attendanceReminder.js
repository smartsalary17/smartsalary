const Attendance = require('../models/Attendance');
const Employee = require('../models/Employee');
const PushSubscription = require('../models/PushSubscription');
const FcmInstallation = require('../models/FcmInstallation');
const NotificationLog = require('../models/NotificationLog');
const AttendanceReminderSetting = require('../models/AttendanceReminderSetting');
const { ensurePersistentStore } = require('../config/db');
const { sendPushNotification } = require('./webPush');
const { sendFcmNotification } = require('./fcm');
const fallbackConfig = require('../../shared/attendanceReminder.json');

const EXCLUDED_STATUSES = new Set([
    'weekoff',
    'absent',
    'sick_leave',
    'holiday',
    'office_leave'
]);

const getReminderConfig = async () => {
    const setting = await AttendanceReminderSetting.findOne({
        key: 'attendance-reminder'
    }).lean();

    return {
        enabled: setting?.enabled ?? true,
        hour: setting?.hour ?? fallbackConfig.hour,
        minute: setting?.minute ?? fallbackConfig.minute,
        timezone: setting?.timezone || 'Asia/Kolkata'
    };
};

const getLocalDateTime = (timezone) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date());

    return Object.fromEntries(parts.map(part => [part.type, part.value]));
};

const sendWebPushNotifications = async (subscriptions, today) => {
    const results = await Promise.allSettled(
        subscriptions.map(async subscription => {
            try {
                await sendPushNotification(subscription, {
                    title: "Today's Attendance Pending",
                    body: "Please mark today's attendance.",
                    url: '/',
                    tag: `attendance-reminder-${today}`
                });

                return true;
            } catch (error) {
                if ([404, 410].includes(error.statusCode)) {
                    await PushSubscription.deleteOne({
                        _id: subscription._id
                    });
                }

                throw error;
            }
        })
    );

    return {
        total: subscriptions.length,
        sent: results.filter(result => result.status === 'fulfilled').length,
        failed: results.filter(result => result.status === 'rejected').length
    };
};

const sendFcmNotifications = async (devices, today) => {
    const results = await Promise.allSettled(
        devices.map(device =>
            sendFcmNotification(device.fid, {
                title: "Today's Attendance Pending",
                body: "Please mark today's attendance.",
                tag: `attendance-reminder-${today}`
            })
        )
    );

    return {
        total: devices.length,
        sent: results.filter(result => result.status === 'fulfilled').length,
        failed: results.filter(result => result.status === 'rejected').length
    };
};

const runAttendanceReminder = async () => {
    if (!(await ensurePersistentStore())) {
        throw new Error('Persistent database is unavailable.');
    }

    const config = await getReminderConfig();

    if (!config.enabled) {
        return { status: 'disabled' };
    }

    const now = getLocalDateTime(config.timezone);
    const today = `${now.year}-${now.month}-${now.day}`;
    const currentMinutes = Number(now.hour) * 60 + Number(now.minute);
    const scheduledMinutes = config.hour * 60 + config.minute;

    if (currentMinutes < scheduledMinutes) {
        return { status: 'not_due', date: today };
    }

    const dayOfWeek = new Date(`${today}T00:00:00.000Z`).getUTCDay();

    const [employees, attendanceRecords] = await Promise.all([
        Employee.find().lean(),
        Attendance.find({ date: today }).lean()
    ]);

    const attendanceByEmployee = new Map(
        attendanceRecords.map(record => [
            String(record.employeeId),
            record
        ])
    );

    const pendingEmployees = [];

    for (const employee of employees) {
        if (employee.weekoffs?.includes(dayOfWeek)) {
            continue;
        }

        const record = attendanceByEmployee.get(String(employee.id));
        const status = String(record?.status || '').trim().toLowerCase();

        if (EXCLUDED_STATUSES.has(status)) {
            continue;
        }

        const checkin = String(record?.time || '').trim();
        const checkout = String(record?.outTime || '').trim();

        if (
            !record ||
            !checkin ||
            checkin === '--:--' ||
            !checkout ||
            checkout === '--:--'
        ) {
            pendingEmployees.push(employee.id);
        }
    }

    if (!pendingEmployees.length) {
        return {
            status: employees.length ? 'attendance_complete' : 'no_employees',
            date: today
        };
    }

    const [subscriptions, devices] = await Promise.all([
        PushSubscription.find().lean(),
        FcmInstallation.find().lean()
    ]);

    const totalTargets = subscriptions.length + devices.length;

    if (!totalTargets) {
        return {
            status: 'no_subscriptions',
            date: today,
            pendingEmployees: pendingEmployees.length
        };
    }

    const key = `attendance-reminder:${today}`;

    try {
        await NotificationLog.create({
            key,
            date: today,
            type: 'attendance-reminder',
            status: 'processing'
        });
    } catch (error) {
        if (error.code === 11000) {
            return { status: 'already_processed', date: today };
        }

        throw error;
    }

    try {
        const [webPushResult, fcmResult] = await Promise.all([
            subscriptions.length
                ? sendWebPushNotifications(subscriptions, today)
                : Promise.resolve({ total: 0, sent: 0, failed: 0 }),
            devices.length
                ? sendFcmNotifications(devices, today)
                : Promise.resolve({ total: 0, sent: 0, failed: 0 })
        ]);

        const total = webPushResult.total + fcmResult.total;
        const sent = webPushResult.sent + fcmResult.sent;
        const failed = webPushResult.failed + fcmResult.failed;
        const status = failed === 0 ? 'sent' : 'partial';

        await NotificationLog.updateOne(
            { key },
            {
                $set: {
                    status,
                    total,
                    sent,
                    failed
                }
            }
        );

        return {
            status,
            date: today,
            pendingEmployees: pendingEmployees.length,
            total,
            sent,
            failed,
            webPush: webPushResult,
            fcm: fcmResult
        };
    } catch (error) {
        await NotificationLog.updateOne(
            { key },
            { $set: { status: 'partial' } }
        );

        throw error;
    }
};

module.exports = { runAttendanceReminder };
