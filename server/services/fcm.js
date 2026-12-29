
const { getFirebaseMessaging } = require('./firebaseAdmin');

const sendFcmNotification = async (
    fid,
    notification,
    platform = 'android'
) => {
    const messaging = getFirebaseMessaging();

    if (!messaging) {
        throw new Error('Firebase Admin credentials are not configured.');
    }

    if (!['android', 'web', 'ios'].includes(platform)) {
        throw new Error('Unsupported FCM platform.');
    }

    const message = {
        fid,
        notification: {
            title: notification.title,
            body: notification.body
        },
        data: {
            screen: 'attendance',
            url: '/'
        }
    };

    if (platform === 'android') {
        message.android = {
            priority: 'high',
            notification: {
                channelId: 'attendance_reminders',
                tag: notification.tag || 'smartsalary-notification'
            }
        };
    }

    if (platform === 'web') {
        message.webpush = {
            headers: {
                Urgency: 'high'
            },
            notification: {
                title: notification.title,
                body: notification.body,
                tag: notification.tag || 'smartsalary-notification'
            }
        };
    }

    if (platform === 'ios') {
        message.apns = {
            headers: {
                'apns-priority': '10'
            },
            payload: {
                aps: {
                    sound: 'default'
                }
            }
        };
    }

    return messaging.send(message);
};

module.exports = { sendFcmNotification };
