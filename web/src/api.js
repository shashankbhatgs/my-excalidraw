import { drawingsWithUnsentWork, storeFor } from './store.js';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      headers: body && { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach the server");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== 'login') window.dispatchEvent(new Event('login-needed'));
    throw new ApiError(res.status, data.error ?? 'Something went wrong');
  }
  return data;
}

// Send work left over from drawings that were closed while offline.
let sending = null;
export const sendUnsentWork = () =>
  (sending ??= (async () => {
    for (const id of await drawingsWithUnsentWork()) {
      const store = storeFor(id);
      const { elements, files } = await store.load();
      try {
        for (const file of files) {
          await api('PUT', `drawings/${id}/files/${file.id}`, file);
          await store.removeFile(file.id);
        }
        if (elements.length) {
          await api('POST', `drawings/${id}/push`, { elements });
          await store.settle(elements);
        }
      } catch (err) {
        if (err.status !== 404) throw err;
        await store.clear(); // the drawing was deleted
      }
    }
  })().finally(() => (sending = null)));
