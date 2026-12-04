/**
 * Tells the in-page script that something changed. See docs/design.md, decisions 5 and 11.
 *
 * A content script cannot read the storage of the extension, so it gets no storage change events.
 * The background watches the same items, and after a change it sends one `weekrow:changed`
 * message, with no data, to each open tab of the saved Canvas. The script then asks again. When
 * the saved address changes, the tabs of the old address hear it too, so they remove their list.
 */
import { browser } from 'wxt/browser';
import type { PageChangedMessage } from './protocol';
import { isUsableOrigin, originMatchPattern, parseUrl } from '../../../shared/platform/address';
import { logFailure } from '../../../shared/platform/log';
import { canvasOriginItem, changeMarkerItem, watchItems } from '../../../shared/platform/storage';
import { toolsSettingsItem } from '../../../shared/settings/toolsItem';
import { seenNotesItem, settingsItem } from './storage';

/** How long a change waits for the next one, so one round of changes sends one message. */
const COALESCE_MS = 50;

const CONTEXT_MESSAGE: PageChangedMessage = { type: 'weekrow:changed' };
const DATA_MESSAGE: PageChangedMessage = { type: 'weekrow:changed', scope: 'data' };

/** Sends the message to every open tab whose page has exactly this origin. */
async function notifyTabsOf(origin: string, message: PageChangedMessage): Promise<void> {
  const pattern = originMatchPattern(origin);
  if (pattern === null) return;
  const tabs = await browser.tabs.query({ url: pattern });
  await Promise.all(
    tabs
      .filter((tab) => tab.id !== undefined && parseUrl(tab.url ?? '')?.origin === origin)
      .map((tab) =>
        // A tab with no in-page script, such as a page of the saved Canvas with no list, has no
        // receiver, and the browser then rejects the message.
        browser.tabs.sendMessage(tab.id as number, message).catch(() => undefined),
      ),
  );
}

/*
Wires the change events to the message. Call it once, synchronously, at the top level of the
background. In tests, the returned function removes the listeners.
*/
export function wirePageSync(): () => void {
  // Maps each origin to whether settings, tools or the saved address changed in the batch.
  const pending = new Map<string, boolean>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let knownOrigin: string | null | undefined;

  function flush(): void {
    timer = null;
    const batch = [...pending];
    pending.clear();
    for (const [origin, context] of batch) {
      notifyTabsOf(origin, context ? CONTEXT_MESSAGE : DATA_MESSAGE).catch((error: unknown) =>
        logFailure('page change message', error),
      );
    }
  }

  function schedule(context: boolean, ...candidates: (string | null)[]): void {
    for (const origin of candidates) {
      if (origin !== null && isUsableOrigin(origin)) {
        pending.set(origin, context || pending.get(origin) === true);
      }
    }
    if (pending.size > 0) timer ??= setTimeout(flush, COALESCE_MS);
  }

  const notifyCurrent = (context: boolean): void => {
    if (knownOrigin !== undefined) {
      schedule(context, knownOrigin);
      return;
    }
    canvasOriginItem
      .getValue()
      .then((origin) => {
        if (knownOrigin === undefined) knownOrigin = origin;
        schedule(context, knownOrigin);
      })
      .catch((error: unknown) => logFailure('page change message', error));
  };
  const stopData = watchItems([changeMarkerItem, seenNotesItem], () => notifyCurrent(false));
  const stopContext = watchItems([settingsItem, toolsSettingsItem], () => notifyCurrent(true));
  const stopOrigin = canvasOriginItem.watch((origin, previous) => {
    knownOrigin = origin;
    schedule(true, origin, previous);
  });
  if (import.meta.env.MODE !== 'test') return () => undefined;
  return () => {
    stopData();
    stopContext();
    stopOrigin();
    if (timer !== null) clearTimeout(timer);
  };
}
