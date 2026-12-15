// api.js injects the API client and a session guard to avoid a circular import.
const UNSUBSCRIBE_WAIT_MS = 5000;
let pushApi = null;
let captureAccount = () => () => true;
let warnedUnconfigured = false;
let pushGeneration = 0;
let currentEnable = null;
const pendingCleanup = new Set();
const nativeRemovals = new Map();

export function configurePushClient(client, accountGuard) {
  pushApi = typeof client === 'function' ? client : null;
  if (accountGuard) captureAccount = accountGuard;
  if (pushApi) warnedUnconfigured = false;
}

function requirePushApi() {
  if (pushApi) return pushApi;
  if (!warnedUnconfigured) {
    warnedUnconfigured = true;
    console.warn('[push] Push client is not configured.');
  }
  return null;
}

function trackCleanup(generation, work) {
  const operation = { generation, changed: false };
  pendingCleanup.add(operation);
  const result = Promise.resolve().then(() => work(() => { operation.changed = true; }));
  operation.settled = result.then(() => {}, () => {}).then(() => { pendingCleanup.delete(operation); });
  return result.finally(async () => {
    await operation.settled;
    // Repairs are not part of cleanup's wait set: a newer enable must never await itself.
    if (operation.changed && generation !== pushGeneration) await repairLatestEnable();
  });
}

async function waitForPendingCleanup() {
  if (!pendingCleanup.size) return false;
  let timer;
  const first = await Promise.race([
    Promise.all([...pendingCleanup].map(operation => operation.settled)).then(() => false),
    new Promise(resolve => { timer = setTimeout(() => resolve(true), UNSUBSCRIBE_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return first;
}

export function isPushSupported() {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator &&
    'PushManager' in window && 'Notification' in window;
}

export function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function statusIsCurrent(generation) {
  return generation === pushGeneration && !hasRelevantCleanup() && !currentEnable?.repair;
}

function hasRelevantCleanup() {
  return [...pendingCleanup].some(operation => operation.changed || operation.generation === pushGeneration);
}

export async function getExistingSubscription() {
  const generation = pushGeneration;
  if (!isPushSupported() || !statusIsCurrent(generation)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  return statusIsCurrent(generation) ? subscription ?? null : null;
}

export async function checkSubscriptionStatus(endpoint) {
  const generation = pushGeneration;
  if (!endpoint || !isPushSupported() || !statusIsCurrent(generation)) return false;
  const client = requirePushApi();
  if (!client) return false;
  try {
    const result = await client('/push/subscriptions/status', {
      method: 'POST', auth: 'required', body: { endpoint },
    });
    return statusIsCurrent(generation) && Boolean(result?.data?.subscribed);
  } catch {
    return false;
  }
}

function isLatest(intent) {
  return currentEnable === intent && intent.accountUnchanged();
}

function requireCurrent(stillCurrent) {
  if (!stillCurrent()) throw new DOMException('Push request was superseded.', 'AbortError');
}

function removeInBrowser(subscription) {
  const { endpoint } = subscription;
  if (!nativeRemovals.has(endpoint)) {
    const removal = Promise.resolve(subscription.unsubscribe()).finally(() => nativeRemovals.delete(endpoint));
    nativeRemovals.set(endpoint, removal);
  }
  return nativeRemovals.get(endpoint);
}

async function removeStaleRegistration(intent, client, endpoint) {
  if (currentEnable || !intent.accountUnchanged()) return;
  const generation = pushGeneration;
  try {
    await trackCleanup(generation, changed => client('/push/subscriptions', {
      method: 'DELETE', auth: 'required', body: { endpoint },
      beforeSend: () => {
        requireCurrent(() => generation === pushGeneration && intent.accountUnchanged());
        changed();
      },
    }));
  } catch (error) {
    if (error.name !== 'AbortError') console.warn('[push] Could not remove stale registration:', error);
  }
}

// Both initial enable and late repair use the same guarded browser and API writes.
async function writeSubscription(intent, client, { repair = false } = {}) {
  const beforeSend = () => requireCurrent(() => isLatest(intent));
  const registration = await navigator.serviceWorker.register('/sw.js');
  if (navigator.serviceWorker.ready) await navigator.serviceWorker.ready;
  beforeSend();
  intent.observed = true;
  let subscription = await registration.pushManager.getSubscription();
  beforeSend();
  if (repair && subscription && !nativeRemovals.has(subscription.endpoint)) {
    const status = await client('/push/subscriptions/status', {
      method: 'POST', auth: 'required', body: { endpoint: subscription.endpoint }, beforeSend,
    });
    beforeSend();
    if (status?.data?.subscribed) return subscription;
  }

  const keyResponse = await client('/push/public-key', { auth: 'none' });
  beforeSend();
  const publicKey = keyResponse?.data?.publicKey;
  if (!publicKey) throw new Error('Push notifications are currently unavailable.');
  // When the old native unsubscribe already started, getSubscription() may still
  // return its endpoint. This registration is provisional until cleanup/repair ends.
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    if (!isLatest(intent)) {
      // A newer explicit enable can use the browser's subscription; otherwise remove
      // the result of the non-cancellable subscribe we started before disable/logout.
      if (!currentEnable || !isLatest(currentEnable)) {
        try {
          await trackCleanup(pushGeneration, changed => {
            if (currentEnable && isLatest(currentEnable)) return;
            changed();
            return removeInBrowser(subscription);
          });
        } catch (error) {
          console.warn('[push] Could not remove stale browser subscription:', error);
        }
      }
      return null;
    }
  }

  const { endpoint } = subscription;
  const keys = subscription.toJSON?.().keys;
  let postStarted = false;
  try {
    await client('/push/subscriptions', {
      method: 'POST', auth: 'required', body: { endpoint, keys: { p256dh: keys?.p256dh, auth: keys?.auth } },
      beforeSend: () => { beforeSend(); postStarted = true; },
    });
  } finally {
    if (postStarted && !isLatest(intent)) {
      if (!currentEnable) await removeStaleRegistration(intent, client, endpoint);
      else void repairLatestEnable();
    }
  }
  return isLatest(intent) ? subscription : null;
}

function repairLatestEnable() {
  const intent = currentEnable;
  if (!intent?.observed || !isLatest(intent)) return;
  intent.repairNeeded = true;
  intent.repair ??= intent.enable.then(async confirmed => {
    // Do not turn a failed or superseded foreground click into a background enable.
    if (!confirmed || !isLatest(intent)) { intent.repairNeeded = false; return; }
    while (intent.repairNeeded && isLatest(intent)) {
      intent.repairNeeded = false;
      if (Notification.permission !== 'granted') throw new Error('Notification permission was denied.');
      await writeSubscription(intent, intent.client, { repair: true });
    }
    if (isLatest(intent) && !hasRelevantCleanup()) intent.onRecovered?.();
  }, () => {}).catch(error => {
    if (!isLatest(intent)) return;
    currentEnable = null;
    intent.onRecoveryError?.(error);
    console.warn('[push] Could not restore notifications after late cleanup:', error);
  }).finally(() => {
    intent.repair = null;
    if (intent.repairNeeded && isLatest(intent)) return repairLatestEnable();
  });
  return intent.repair;
}

export async function subscribeToPush(options = {}) {
  if (!isPushSupported()) throw new Error('Browser notifications are not supported on this device.');
  if (currentEnable?.running && isLatest(currentEnable)) return currentEnable.enable;
  const client = requirePushApi();
  // Keep the bounded-wait behavior for a hung lookup or removal.
  pushGeneration += 1;
  const intent = { ...options, client, accountUnchanged: captureAccount(), running: true };
  currentEnable = intent;
  intent.enable = (async () => {
    try {
      const timedOut = await waitForPendingCleanup();
      if (!isLatest(intent)) return null;
      if (!client) throw new Error('Push notifications are currently unavailable.');
      if (timedOut) intent.onPendingUnsubscribeTimeout?.();
      const permission = await Notification.requestPermission();
      if (!isLatest(intent)) return null;
      if (permission !== 'granted') throw new Error('Notification permission was denied.');
      const subscription = await writeSubscription(intent, client);
      if (subscription && timedOut && !hasRelevantCleanup() && !intent.repair) intent.onRecovered?.();
      return subscription;
    } catch (error) {
      if (!isLatest(intent)) return null;
      currentEnable = null;
      throw error;
    } finally {
      intent.running = false;
    }
  })();
  return intent.enable;
}

function disablePush({ signal, browserOnly = false } = {}) {
  if (signal?.aborted || !isPushSupported()) return Promise.resolve(false);
  const generation = ++pushGeneration;
  currentEnable = null;
  const accountUnchanged = captureAccount();
  const stillCurrent = () => generation === pushGeneration && !signal?.aborted;
  return trackCleanup(generation, async changed => {
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!stillCurrent()) return false;
      const subscription = await registration?.pushManager?.getSubscription();
      if (!stillCurrent() || !subscription) return false;
      const client = !browserOnly && requirePushApi();
      if (client) {
        try {
          await client('/push/subscriptions', {
            method: 'DELETE', auth: 'required', body: { endpoint: subscription.endpoint }, signal,
            beforeSend: () => { requireCurrent(() => stillCurrent() && accountUnchanged()); changed(); },
          });
        } catch (error) {
          if (error.name !== 'AbortError' && !signal?.aborted) {
            console.warn('[push] Failed to remove subscription from backend:', error);
          }
        }
      }
      // A change of account can prevent the API delete, but local logout still drops
      // the browser subscription unless a newer push action has superseded it.
      if (!stillCurrent()) return false;
      changed();
      return await removeInBrowser(subscription);
    } catch (error) {
      if (!stillCurrent() || error.name === 'AbortError') return false;
      if (!browserOnly && !signal) throw error;
      console.warn('[push] Failed to unsubscribe:', error);
      return false;
    }
  });
}

// Browser-only: the session is already unauthenticated.
export function dropBrowserPushSubscription() {
  return disablePush({ browserOnly: true });
}

export function unsubscribeFromPush(options) {
  return disablePush(options);
}
