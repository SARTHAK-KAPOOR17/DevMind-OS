import { useSyncExternalStore } from 'react';
import { BACKEND_URL } from '../config/apiConfig';
import { createWaker } from './serverWaker';

const waker = createWaker(`${BACKEND_URL}/health`);

export const { serverFetch, ready: serverReady } = waker;

/** True while people have to wait for a sleeping server. */
export const useServerStarting = () => useSyncExternalStore(waker.subscribe, waker.isStarting);
