
'use client';

import { firebaseConfig } from '@/firebase/config';
import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth, browserLocalPersistence, setPersistence } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  Firestore,
} from 'firebase/firestore';
import { getStorage, FirebaseStorage } from 'firebase/storage';
import { DependencyList, useMemo } from 'react';

export function initializeFirebase() {
  if (typeof window === 'undefined') {
    // On the server, return null placeholders
    return { firebaseApp: null, auth: null, firestore: null, storage: null };
  }

  let firebaseApp: FirebaseApp;
  let firestore: Firestore;
  if (getApps().length) {
    firebaseApp = getApp();
    firestore = getFirestore(firebaseApp);
  } else {
    firebaseApp = initializeApp(firebaseConfig);
    // Keep Firestore data in IndexedDB, so a reload shows the last known data at once
    // and only changes are fetched. This has to run before any getFirestore() call.
    firestore = initializeFirestore(firebaseApp, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  }

  const auth = getAuth(firebaseApp);
  // Set persistence here
  setPersistence(auth, browserLocalPersistence);

  const storage = getStorage(firebaseApp);

  return { firebaseApp, auth, firestore, storage };
}


export * from './provider';
export * from './client-provider';
export * from './firestore/use-collection';
export * from './firestore/use-doc';
export * from './firestore/non-blocking-writes';
export * from './non-blocking-login';
export * from './errors';
export * from './error-emitter';

type MemoFirebase <T> = T & {__memo?: boolean};

export function useMemoFirebase<T>(factory: () => T, deps: DependencyList): T | (MemoFirebase<T>) {
  const memoized = useMemo(factory, deps);

  if(typeof memoized !== 'object' || memoized === null) return memoized;
  (memoized as MemoFirebase<T>).__memo = true;

  return memoized;
}

