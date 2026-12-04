/**
 * The data owner as the background runs it: the real Canvas client, storage, clock and browser
 * events. See docs/design.md, decision 11.
 */
import { isDataAction } from './protocol';
import { browserRouterHost, extensionOrigin } from './router';
import { browser } from 'wxt/browser';
import {
  sessionFingerprint,
  surfaceUsesRequestStore,
  paneCookieStore,
} from '../../../shared/canvas/session';
import { createCanvasClient } from '../../../shared/canvas/client';
import { csrfFromCookiesApi } from '../../../shared/canvas/csrf';
import { BROWSER_KIND } from '../../../shared/platform/browserKind';
import { logFailure } from '../../../shared/platform/log';
import { hasAccess, onAccessChanged } from '../../../shared/platform/permissions';
import { canvasOriginItem, changeMarkerItem, offerItem } from '../../../shared/platform/storage';
import { seenNotesItem, settingsItem } from './storage';
import { sessionCacheItem } from './cache';
import { viewerStudentItem } from '../../file-viewer/student';
import { createDataOwner, type DataOwner, type DataOwnerDeps } from './owner';

function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function browserLanguage(): string | null {
  return typeof navigator === 'undefined' ? null : (navigator.language ?? null);
}

/** The dependencies of the data owner in the background. */
function backgroundDataDeps(extra: Pick<DataOwnerDeps, 'onUserDataCleared'>): DataOwnerDeps {
  return {
    ...extra,
    createApi: (origin) => createCanvasClient({ origin, getCsrfToken: csrfFromCookiesApi(origin) }),
    hasAccess,
    sessionFingerprint,
    surfaceUsesRequestStore,
    paneCookieStore,
    store: {
      origin: canvasOriginItem,
      settings: settingsItem,
      changeMarker: changeMarkerItem,
      seenNotes: seenNotesItem,
      offer: offerItem,
      cache: sessionCacheItem,
      viewerStudent: viewerStudentItem,
    },
    clock: { now: () => Date.now() },
    timers: {
      setTimeout: (callback, ms) => setTimeout(callback, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    browserTimeZone,
    browserLanguage,
    isFirefox: BROWSER_KIND === 'firefox',
    log: logFailure,
  };
}

export function createBackgroundDataOwner(
  extra: Pick<DataOwnerDeps, 'onUserDataCleared'> = {},
): DataOwner {
  return createDataOwner(backgroundDataDeps(extra));
}

/*
Wires the browser events that refresh or reset the data: the browser start, a window that
gains focus, a change of the saved address and a change of host access. Call it once,
synchronously, at the top level of the background. In tests, the returned function removes them.
*/
export function wireDataTriggers(owner: DataOwner): () => void {
  const report = (step: string) => (error: unknown) => logFailure(step, error);
  const onStartup = (): void => {
    owner.trigger('startup').catch(report('startup refresh'));
  };
  // Firefox for Android has no windows API.
  const windows = browser.windows as typeof browser.windows | undefined;
  const onFocus = (windowId: number): void => {
    if (windowId === windows?.WINDOW_ID_NONE) return;
    owner.trigger('focus').catch(report('focus refresh'));
  };
  const onConnect = (port: import('wxt/browser').Browser.runtime.Port): void => {
    if (
      !port.name.startsWith('weekrow-delete:') ||
      port.sender === undefined ||
      !browserRouterHost.isExtensionPage(port.sender)
    )
      return;
    let action: unknown;
    try {
      action = JSON.parse(port.name.slice('weekrow-delete:'.length));
    } catch {
      return;
    }
    if (!isDataAction(action) || action.kind !== 'deleteTask') return;
    const original = action;
    let closed = false;
    const origin = extensionOrigin(() => canvasOriginItem.getValue());
    const pending = origin.then((checked) => owner.act(original, undefined, checked));
    port.onDisconnect.addListener(() => {
      void browser.runtime.lastError;
      closed = true;
      void pending
        .then((reply) => {
          if (reply.deleteToken !== undefined)
            return origin.then((checked) =>
              owner.act(
                { ...original, kind: 'sendDelete', deleteToken: reply.deleteToken },
                undefined,
                checked,
              ),
            );
        })
        .catch(report('closed delete'));
    });
    void pending
      .then((reply) => {
        if (!closed) port.postMessage({ reply });
      })
      .catch((error: unknown) => {
        report('task delete')(error);
        if (!closed) port.postMessage({ error: 'Task delete failed' });
      });
  };
  browser.runtime.onConnect.addListener(onConnect);
  const onAlarm = (alarm: { name: string }): void => {
    if (alarm.name === 'weekrow-deletes')
      void owner.resumeDeletes().catch(report('pending deletes'));
  };
  browser.alarms.onAlarm.addListener(onAlarm);
  let alarmActive: boolean | null = null;
  const syncAlarm = async (hasPending?: boolean): Promise<void> => {
    const pending = hasPending ?? (await sessionCacheItem.hasPendingDeletes());
    if (pending === alarmActive) return;
    if (pending) {
      if (!(await browser.alarms.get('weekrow-deletes')))
        await browser.alarms.create('weekrow-deletes', { periodInMinutes: 1 });
    } else await browser.alarms.clear('weekrow-deletes');
    alarmActive = pending;
  };
  let alarmChain = Promise.resolve();
  const updateAlarm = (hasPending?: boolean): void => {
    alarmChain = alarmChain.then(() => syncAlarm(hasPending)).catch(report('delete alarm'));
  };
  const onStorage = (changes: Record<string, { newValue?: unknown }>, area: string): void => {
    if (area !== 'session') return;
    const keys = Object.keys(changes);
    if (!keys.length) updateAlarm();
    else if ('weekrowCache' in changes) {
      const pending = (changes.weekrowCache?.newValue as { pendingDeletes?: object } | undefined)
        ?.pendingDeletes;
      updateAlarm(Object.keys(pending ?? {}).length > 0);
    }
  };
  browser.storage.onChanged.addListener(onStorage);
  updateAlarm();
  void owner.resumeDeletes().catch(report('pending deletes'));
  browser.runtime.onStartup.addListener(onStartup);
  windows?.onFocusChanged.addListener(onFocus);
  const stopOrigin = canvasOriginItem.watch((origin) => {
    owner.originChanged(origin).catch(report('address change'));
  });
  const stopAccess = onAccessChanged(() => {
    owner.accessChanged().catch(report('access change'));
  });
  if (import.meta.env.MODE !== 'test') return () => undefined;
  return () => {
    browser.runtime.onConnect.removeListener(onConnect);
    browser.alarms.onAlarm.removeListener(onAlarm);
    browser.runtime.onStartup.removeListener(onStartup);
    windows?.onFocusChanged.removeListener(onFocus);
    browser.storage.onChanged.removeListener(onStorage);
    stopOrigin();
    stopAccess();
  };
}
