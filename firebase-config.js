/* ==========================================================
   FIREBASE SETTINGS (for the optional "Cloud save")

   Cloud save lets a player sign in with Google and keep their
   progress, settings and snippets on every device.

   Until you fill in the four values below, cloud save stays off
   and CodeType works exactly as before (progress in this browser
   only). See "Cloud save" in README.md for the 10-minute setup.

   These values are NOT secrets. They only say which Firebase
   project to talk to. What protects the data is the Firestore
   rules in firestore.rules (each player can only reach their own
   save).
   ========================================================== */

window.CODETYPER_FIREBASE = {
  apiKey: 'AIzaSyAMdIU1msSZtRpEylxyuksmusAtQzKE5KY',
  authDomain: 'codetyperv2.firebaseapp.com',
  projectId: 'codetyperv2',
  appId: '1:364789166017:web:7f7c6e6635bcb129df8940',

  // Only for multiplayer (race.html). Copy the address shown at the top of
  // Firebase console > Realtime Database > Data. If your database is in the
  // US it is exactly the line below; databases in other regions look like
  // https://codetyperv2-default-rtdb.europe-west1.firebasedatabase.app
  databaseURL: 'https://codetyperv2-default-rtdb.asia-southeast1.firebasedatabase.app/'
};