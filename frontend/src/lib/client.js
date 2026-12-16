import { ApiError, readResponse } from './http.js';

export function createApi({ baseUrl, session, fetcher = fetch }) {
  return async function request(path, { auth = 'optional', method = 'GET', body, signal, prepareSend, beforeSend, orderPushWrite = false } = {}) {
    const context = auth === 'none' ? { token: null } : await session.credentials({ signal });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (auth === 'required' && !context.token) throw new ApiError(401, 'AUTH_REQUIRED', 'Please sign in to continue.');
    const checkAccount = () => {
      if (auth !== 'none' && !session.accountUnchanged(context.marker, context.generation)) {
        throw new ApiError(409, 'SESSION_CHANGED', 'Your account changed. Please try again.');
      }
    };
    const check = () => {
      checkAccount();
      signal?.throwIfAborted();
    };
    const send = async token => {
      // Re-read native browser state after credentials (also on replay), before
      // the synchronous dispatch fence. Never await browser work in the lock.
      if (prepareSend) { check(); await prepareSend(); }
      const dispatch = () => fetcher(baseUrl + path, {
        method, signal, credentials: 'include',
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (orderPushWrite) {
        // Credentials (including a refresh) are resolved before taking the lock.
        // Read the tombstone and send in one turn; don't hold the lock for HTTP.
        let response;
        await session.withPushLock(() => {
          check();
          const guard = beforeSend?.();
          if (typeof guard?.then === 'function') {
            void Promise.resolve(guard).catch(() => {});
            throw new TypeError('An ordered push write requires a synchronous guard');
          }
          response = dispatch();
          void response.catch(() => {});
        });
        return readResponse(await response);
      }
      check();
      const guard = beforeSend?.();
      if (typeof guard?.then === 'function') { await guard; check(); }
      return readResponse(await dispatch());
    };
    try {
      const result = await send(context.token);
      checkAccount();
      return result;
    } catch (error) {
      checkAccount();
      if (signal?.aborted) throw error;
      if (error.status !== 401 || !context.token) throw error;
      if (error.code !== 'INVALID_TOKEN' || !session.isExpired(context.token)) {
        session.invalidate(context.token);
        throw error;
      }
      const renewed = await session.refresh(context.token);
      checkAccount();
      if (!renewed) throw new ApiError(401, 'AUTH_REQUIRED', 'Please sign in again.');
      // Exactly one replay; no recursion and no replay after a changed account.
      try {
        const result = await send(renewed);
        checkAccount();
        return result;
      } catch (retryError) {
        checkAccount();
        if (retryError.status === 401) session.invalidate(renewed);
        throw retryError;
      }
    }
  };
}
