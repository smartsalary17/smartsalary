const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

let firebaseApp = null;

const getFirebaseMessaging = () => {
    if (firebaseApp) {
        return getMessaging(firebaseApp);
    }

    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    if (!serviceAccountJson) {
        return null;
    }

    let serviceAccount;

    try {
        serviceAccount = JSON.parse(serviceAccountJson);
    } catch {
        throw new Error('Invalid FIREBASE_SERVICE_ACCOUNT_JSON configuration.');
    }

    if (
        !serviceAccount.project_id ||
        !serviceAccount.client_email ||
        !serviceAccount.private_key
    ) {
        throw new Error('Firebase service account credentials are incomplete.');
    }

    firebaseApp = initializeApp({
        credential: cert(serviceAccount)
    }, 'smartsalary-fcm');

    return getMessaging(firebaseApp);
};

module.exports = { getFirebaseMessaging };