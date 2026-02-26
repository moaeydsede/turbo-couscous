// Firebase init (Modular SDK via CDN)
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-storage.js";

export const firebaseConfig = {
  apiKey: "AIzaSyCZiGxUHq8tGuU9BWoXDNJuy-0dbUakA5I",
  authDomain: "sweng-2f675.firebaseapp.com",
  projectId: "sweng-2f675",
  storageBucket: "sweng-2f675.firebasestorage.app",
  messagingSenderId: "815669038878",
  appId: "1:815669038878:web:d7487b86cadf40bbf0c30f"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);

// Admin UID (hard-coded as requested)
export const ADMIN_UID = "31ZskJ12hdNhy5D5lwP6dPB5Kw92";
