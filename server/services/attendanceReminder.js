const crypto = require('crypto');

const Attendance = require('../models/Attendance');
const Employee = require('../models/Employee');
const PushSubscription = require('../models/PushSubscription');
const FcmInstallation = require('../models/FcmInstallation');
const NotificationLog = require('../models/NotificationLog');
const DeviceNotification = require('../models/DeviceNotification');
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

const NOTIFICATION_TITLE = "Today's Attendance Pending";
const NOTIFICATION_BODY = "Please mark today's attendance.";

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

    return Object.fromEntries(
        parts.map(part => [part.type, part.value])
    );
};

const isReminderDue = (config, now) => {
    const currentMinutes =
        Number(now.hour) * 60 + Number(now.minute);

    const scheduledMinutes =
        config.hour * 60 + config.minute;

    return currentMinutes >= scheduledMinutes;
};

const getAttendanceSummary = async (date) => {
    const dayOfWeek = new Date(
        `${date}T00:00:00.000Z`
    ).getUTCDay();

    const [employees, attendanceRecords] = await Promise.all([
        Employee.find().lean(),
        Attendance.find({ date }).lean()
    ]);

    const attendanceByEmployee = new Map(
        attendanceRecords.map(record => [
            String(record.employeeId),
            record
        ])
    );

    let pendingEmployees = 0;

    for (const employee of employees) {
        if (employee.weekoffs?.includes(dayOfWeek)) {
            continue;
        }

        const record = attendanceByEmployee.get(
            String(employee.id)
        );

        const status = String(
            record?.status || ''
        ).trim().toLowerCase();

        if (EXCLUDED_STATUSES.has(status)) {
            continue;
        }

        const checkin = String(
            record?.time || ''
        ).trim();

        const checkout = String(
            record?.outTime || ''
        ).trim();

        if (
            !record ||
            !checkin ||
            checkin === '--:--' ||
            !checkout ||
            checkout === '--:--'
        ) {
            pendingEmployees++;
        }
    }

    return {
        employeeCount: employees.length,
        pendingEmployees
    };
};

const sendWebPushNotifications = async (
    subscriptions,
    today
) => {
    const results = await Promise.allSettled(
        subscriptions.map(async subscription => {
            try {
                await sendPushNotification(subscription, {
                    title: NOTIFICATION_TITLE,
                    body: NOTIFICATION_BODY,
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
        sent: results.filter(
            result => result.status === 'fulfilled'
        ).length,
        failed: results.filter(
            result => result.status === 'rejected'
        ).length
    };
};


const sendDeviceReminder = async (device, date) => {
    const keyHash = crypto
        .createHash('sha256')
        .update(device.fid)
        .digest('hex');

    const reminderHour = device.reminderHour ?? 22;
    const reminderMinute = device.reminderMinute ?? 0;
    const reminderTime = `${String(reminderHour).padStart(2, '0')}:${String(reminderMinute).padStart(2, '0')}`;

    const key = `attendance-reminder:${date}:${keyHash}:${reminderTime}`;

    let notification;

    try {
        notification = await DeviceNotification.findOneAndUpdate(
            {
                key,
                $or: [
                    {
                        status: 'failed',
                        updatedAt: {
                            $lte: new Date(Date.now() - 5 * 60 * 1000)
                        }
                    },
                    {
                        status: 'processing',
                        updatedAt: {
                            $lte: new Date(Date.now() - 10 * 60 * 1000)
                        }
                    }
                ]
            },
            {
                $set: {
                    status: 'processing',
                    fid: device.fid,
                    date,
                    type: 'attendance-reminder',
                    title: NOTIFICATION_TITLE,
                    body: NOTIFICATION_BODY,
                    sentAt: null
                }
            },
            { new: true }
        );

        if (!notification) {
            try {
                notification = await DeviceNotification.create({
                    fid: device.fid,
                    key,
                    date,
                    type: 'attendance-reminder',
                    title: NOTIFICATION_TITLE,
                    body: NOTIFICATION_BODY,
                    status: 'processing'
                });
            } catch (error) {
                if (error.code === 11000) {
                    return 'duplicate';
                }
                throw error;
            }
        }
    } catch (error) {
        throw error;
    }

    try {
        await sendFcmNotification(device.fid, {
            title: NOTIFICATION_TITLE,
            body: NOTIFICATION_BODY,
            tag: `attendance-reminder-${date}-${reminderTime.replace(':', '')}`
        }, device.platform);

        await DeviceNotification.updateOne(
            { _id: notification._id },
            {
                $set: {
                    status: 'sent',
                    sentAt: new Date()
                }
            }
        );

        return 'sent';
    } catch (error) {
        await DeviceNotification.updateOne(
            { _id: notification._id },
            {
                $set: {
                    status: 'failed'
                }
            }
        );

        return 'failed';
    }
};


const runAttendanceReminder = async () => {
    if (!(await ensurePersistentStore())) {
        throw new Error('Persistent database is unavailable.');
    }

    const config = await getReminderConfig();

    const globalNow = getLocalDateTime(config.timezone);
    const globalDate =
        `${globalNow.year}-${globalNow.month}-${globalNow.day}`;

    const webPushDue =
        config.enabled && isReminderDue(config, globalNow);

    const devices = await FcmInstallation.find({
        platform: { $in: ['android', 'web', 'ios'] },
        reminderEnabled: { $ne: false }
    }).lean();

    const dueDevices = [];

    for (const device of devices) {
        const deviceConfig = {
            hour: device.reminderHour ?? 22,
            minute: device.reminderMinute ?? 0
        };

        let deviceNow;

        try {
            deviceNow = getLocalDateTime(
                device.timezone || 'Asia/Kolkata'
            );
        } catch (error) {
            deviceNow = getLocalDateTime('Asia/Kolkata');
        }

        if (isReminderDue(deviceConfig, deviceNow)) {
            dueDevices.push({
                device,
                date: `${deviceNow.year}-${deviceNow.month}-${deviceNow.day}`
            });
        }
    }

    if (!webPushDue && !dueDevices.length) {
        return {
            status: config.enabled ? 'not_due' : 'global_disabled',
            date: globalDate,
            dueDevices: 0
        };
    }

    const dates = new Set(
        dueDevices.map(item => item.date)
    );

    if (webPushDue) {
        dates.add(globalDate);
    }

    const attendanceByDate = new Map();

    for (const date of dates) {
        attendanceByDate.set(
            date,
            await getAttendanceSummary(date)
        );
    }

    let webPushResult = {
        total: 0,
        sent: 0,
        failed: 0,
        status: webPushDue ? 'no_subscriptions' : 'not_due'
    };

    if (
        webPushDue &&
        attendanceByDate.get(globalDate).pendingEmployees > 0
    ) {
        const subscriptions = await PushSubscription.find().lean();

        if (subscriptions.length) {
            const key = `attendance-reminder:${globalDate}`;

            try {
                await NotificationLog.create({
                    key,
                    date: globalDate,
                    type: 'attendance-reminder',
                    status: 'processing'
                });

                webPushResult = await sendWebPushNotifications(
                    subscriptions,
                    globalDate
                );

                webPushResult.status =
                    webPushResult.failed === 0 ? 'sent' : 'partial';

                await NotificationLog.updateOne(
                    { key },
                    {
                        $set: {
                            status: webPushResult.status,
                            total: webPushResult.total,
                            sent: webPushResult.sent,
                            failed: webPushResult.failed
                        }
                    }
                );
            } catch (error) {
                if (error.code === 11000) {
                    webPushResult.status = 'already_processed';
                } else {
                    await NotificationLog.updateOne(
                        { key },
                        { $set: { status: 'partial' } }
                    );

                    webPushResult.status = 'partial';
                    webPushResult.failed = subscriptions.length;
                    webPushResult.total = subscriptions.length;
                }
            }
        }
    }

    const deviceResults = await Promise.all(
        dueDevices.map(async item => {
            const summary = attendanceByDate.get(item.date);

            if (!summary.pendingEmployees) {
                return 'attendance_complete';
            }

            return sendDeviceReminder(item.device, item.date);
        })
    );

    const fcmResult = {
        total: dueDevices.length,
        sent: deviceResults.filter(
            result => result === 'sent'
        ).length,
        failed: deviceResults.filter(
            result => result === 'failed'
        ).length,
        duplicate: deviceResults.filter(
            result => result === 'duplicate'
        ).length,
        attendanceComplete: deviceResults.filter(
            result => result === 'attendance_complete'
        ).length
    };

    const allSummaries = [...attendanceByDate.values()];
    const hasPendingAttendance = allSummaries.some(
        summary => summary.pendingEmployees > 0
    );

    const totalSent = webPushResult.sent + fcmResult.sent;
    const totalFailed = webPushResult.failed + fcmResult.failed;

    let status = 'processed';

    if (!hasPendingAttendance) {
        status = allSummaries.every(
            summary => summary.employeeCount === 0
        ) ? 'no_employees' : 'attendance_complete';
    } else if (totalFailed > 0) {
        status = 'partial';
    } else if (totalSent > 0) {
        status = 'sent';
    }

    return {
        status,
        date: globalDate,
        webPush: webPushResult,
        fcm: fcmResult,
        totalSent,
        totalFailed
    };
};

module.exports = { runAttendanceReminder };