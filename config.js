// Sahaab backend config.
// Leave blank = Local Mode (works on one device only, for testing UI).
// To enable real team sync: create a free Firebase project, add a Web app,
// enable Authentication (Email/Password) + Firestore, paste the config below,
// and publish firestore.rules from this repo. Firebase web apiKey is a public
// project identifier, not a private secret; security comes from Firestore rules.
window.SAHAAB_FIREBASE_CONFIG = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};
