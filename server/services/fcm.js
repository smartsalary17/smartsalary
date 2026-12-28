const { getFirebaseMessaging } = require('./firebaseAdmin');

const sendFcmNotification = async (fid, notification) => {
    const messaging = getFirebaseMessaging();

    if (!messaging) {
        throw new Error('Firebase Admin credentials are not configured.');
    }

    return messaging.send({
        fid,
        notification: {
            title: notification.title,
            body: notification.body
        },
        data: {
            screen: 'attendance',
            url: '/'
        },
        android: {
            priority: 'high',
            notification: {
                channelId: 'attendance_reminders',
                tag: notification.tag || 'smartsalary-notification'
            }
        }
    });
};

module.exports = { sendFcmNotification };