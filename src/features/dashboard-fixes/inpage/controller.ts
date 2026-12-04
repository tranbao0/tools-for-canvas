/**
 * The engine of the dashboard fixes (design decision 22).
 *
 * One `MutationObserver` watches the page for the whole feature. React draws the widgets again
 * when its data changes, which removes what a fix added to a node it replaced. After each batch of
 * changes, one pass runs every enabled fix, and each fix draws again only what is missing. The
 * observer ignores the changes that the fixes make themselves, so a pass does not start another.
 * A fix that is switched off removes what it added, and the page is as Canvas draws it.
 *
 * A grade card that the fix copied shows a grade only when a server read confirms it, and that
 * read must begin after the last moment the fix could have missed a change. The fix misses a
 * change while it is off or inactive, before the first data reply, and while the observer is
 * disconnected. At each of these moments every confirmation turns stale: the copies show dots,
 * and a fresh read begins. A read that began earlier never counts.
 */
import { logFailure } from '../../../shared/platform/log';
import type { DashboardFixesSettings } from '../../../shared/settings/tools';
import type { DataMessage } from '../../weekly-list/data/protocol';
import type { DashboardData } from '../protocol';
import { announcementsFix } from './announcements';
import { isFixNode, type Fix, type FixContext } from './context';
import { gradesFix, type GradeVisibilityStore } from './grades';
import { pagerFix } from './pager';
import { peopleFix } from './people';
import { findGradeWidgets, type GradeCards } from '../../../shared/canvas/widgetDashboard';
import { FIXES_CSS } from './styles';

/** How long a batch of page changes waits for the next one. */
const BATCH_MS = 50;
const VISIBILITY_REFRESH_MS = 5_000;
const STYLE_ID = 'wr-dashboard-fixes';

export interface FixesEngineOptions {
  doc: Document;
  /** The origin of the page, which is the saved Canvas. */
  origin: string;
  send(message: DataMessage): Promise<unknown>;
}

export interface FixesEngine {
  /** Turns the engine on or off. It runs only on the saved Canvas. */
  setActive(active: boolean): void;
  /** The switches of the fixes. A fix that is off is removed. */
  setSettings(settings: DashboardFixesSettings): void;
  /** Loads the data again, for example after the background says that it changed. */
  reload(): void;
  /** Removes everything and stops. */
  stop(): void;
}

type FixKey = keyof DashboardFixesSettings;

function allFixNodes(list: NodeList): boolean {
  for (let i = 0; i < list.length; i += 1) {
    if (!isFixNode(list[i]!)) return false;
  }
  return true;
}

/** Whether a change of the page concerns the fixes: it is not their own. */
function isForeign(records: readonly MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.type === 'attributes') {
      if (!(record.target instanceof Element && record.target.closest('[data-wr-own]')))
        return true;
      continue;
    }
    const hasNodes = record.addedNodes.length > 0 || record.removedNodes.length > 0;
    if (hasNodes && allFixNodes(record.addedNodes) && allFixNodes(record.removedNodes)) continue;
    if (!(record.target instanceof Element && record.target.closest('[data-wr-own]'))) return true;
  }
  return false;
}

export function createFixesEngine(options: FixesEngineOptions): FixesEngine {
  const { doc, origin } = options;
  const gradeStore: GradeVisibilityStore = { observed: new Map() };
  const fixes: Record<FixKey, Fix> = {
    announcementsInPlace: announcementsFix(),
    allCourseGrades: gradesFix(gradeStore),
    steadyPager: pagerFix(),
    peopleList: peopleFix(),
  };
  const keys = Object.keys(fixes) as FixKey[];
  let settings: DashboardFixesSettings | null = null;
  let active = false;
  let stopped = false;
  let data: DashboardData | null = null;
  let sessionCleared = false;
  let observer: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let style: HTMLStyleElement | null = null;
  let loadSeq = 0;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionAttempt = 0;
  /** What the server confirmed for the confirmed student, or `null` while nothing is confirmed. */
  let visibility: DashboardData['gradeVisibilities'] = null;
  let showGrades: DashboardData['showGrades'];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  /** A read must begin: nothing is confirmed, or the page changed what a confirmation covers. */
  let wantRead = true;
  let reading = false;
  /** Counts the reads and the blind moments, so a read that began before one never counts. */
  let visibilitySeq = 0;
  /** Names the running or last read, so a late result can only go back to that read. */
  let readToken = '';
  let readCount = 0;
  let lastVisibilityRefresh = -Infinity;
  const engineId = Math.random().toString(36).slice(2);
  let toggleState = '';
  let nativeVisibility = new Map<string, boolean>();
  const blocks = new Map<string, string>();
  /** The fixes that have drawn something, so a switch-off knows which ones to undo. */
  const applied = new Set<FixKey>();

  function enabled(key: FixKey): boolean {
    return active && settings !== null && settings[key];
  }

  function anyEnabled(): boolean {
    return keys.some(enabled);
  }

  function renderCss(): void {
    if (!anyEnabled()) {
      style?.remove();
      style = null;
      return;
    }
    if (style === null) {
      style = doc.createElement('style');
      style.id = STYLE_ID;
      style.setAttribute('data-wr-own', 'style');
    }
    const css = [FIXES_CSS, ...blocks.values()].join('\n');
    if (style.textContent !== css) style.textContent = css;
    if (!style.isConnected) (doc.head ?? doc.documentElement).append(style);
  }

  const context: FixContext = {
    doc,
    origin,
    get data() {
      return data;
    },
    send: options.send,
    css(name, css) {
      if (css === null || css === '') blocks.delete(name);
      else blocks.set(name, css);
    },
    again: () => schedule(0),
    refreshGrades() {
      markBlind();
      schedule(0);
    },
  };

  /** Runs a step of one fix. A fix that fails never stops the others. */
  function guard(key: FixKey, step: () => void): void {
    try {
      step();
    } catch (error) {
      logFailure(`dashboard fix ${key}`, error);
    }
  }

  function run(): void {
    timer = null;
    const widgets = findGradeWidgets(doc);
    const toggles = widgets
      .map((found) => `${found.widget.getAttribute('data-testid')}:${found.gradesHidden}`)
      .join(',');
    const nextNative = new Map<string, boolean>();
    for (const found of widgets) {
      for (const card of found.cards.filter((node) => !node.hasAttribute('data-wr-card'))) {
        const id = card.getAttribute('data-testid') ?? '';
        const grade = card.querySelector('[data-testid$="-grade"]');
        if (grade) nextNative.set(id, grade.textContent !== '•••');
      }
    }
    const configChanged =
      toggles === toggleState &&
      [...nextNative].some(
        ([id, visible]) => nativeVisibility.has(id) && nativeVisibility.get(id) !== visible,
      );
    if (enabled('allCourseGrades') && toggleState && (toggles !== toggleState || configChanged)) {
      visibilitySeq += 1;
      readToken = '';
      wantRead = true;
      resetRetry();
      if (toggles !== toggleState) {
        visibility = null;
        showGrades = undefined;
        if (data) data = { ...data, gradeVisibilities: null, showGrades };
      }
    }
    toggleState = toggles;
    nativeVisibility = nextNative;
    for (const key of keys) {
      if (enabled(key) && (!sessionCleared || key === 'steadyPager')) {
        applied.add(key);
        guard(key, () => fixes[key].apply(context));
      } else if (applied.delete(key)) {
        guard(key, () => fixes[key].remove());
      }
    }
    // Capture native observations before the read begins.
    if (
      enabled('allCourseGrades') &&
      wantRead &&
      gradeStore.userId !== undefined &&
      widgets.length > 0
    ) {
      startRead();
    }
    retryIfNeeded(widgets);
    // The observer sees the changes of this pass as its own, so it does not ask for another.
    renderCss();
    observer?.takeRecords();
  }

  function schedule(ms: number): void {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(run, ms);
  }

  function watch(): void {
    if (anyEnabled()) {
      if (observer === null) {
        observer = new MutationObserver((records) => {
          if (isForeign(records)) schedule(BATCH_MS);
        });
        observer.observe(doc.body ?? doc.documentElement, {
          childList: true,
          subtree: true,
          // The inputs of the filters change their `value`, the toggle of the grades its test id,
          // and a pager moves `aria-current` to another page button.
          attributes: true,
          attributeFilter: ['value', 'data-testid', 'data-weekrow-replaced', 'aria-current'],
        });
      }
    } else if (observer !== null) {
      observer.disconnect();
      observer = null;
    }
  }

  function update(): void {
    watch();
    schedule(0);
  }

  /**
   * The fix could have missed a change: no confirmation holds any more. The copies show dots, the
   * running read stops counting, and a fresh read is wanted.
   */
  function markBlind(): void {
    visibilitySeq += 1;
    readToken = '';
    resetRetry();
    wantRead = true;
    visibility = null;
    showGrades = undefined;

    toggleState = '';
    nativeVisibility = new Map();
    if (data) data = { ...data, gradeVisibilities: null };
  }

  /** Runs a change of the state and marks the fix blind when the grades fix switched on or off. */
  function changing(change: () => void): void {
    const before = enabled('allCourseGrades');
    change();
    if (before !== enabled('allCourseGrades')) markBlind();
  }

  function resetRetry(): void {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    retryAttempt = 0;
  }

  function retryIfNeeded(widgets: readonly GradeCards[]): void {
    if (!enabled('allCourseGrades') || reading || retryTimer !== null || retryAttempt >= 3) return;
    const disagrees = widgets.some((found) => {
      const id = (found.widget.getAttribute('data-testid') ?? '').replace(/^widget-/, '');
      const contrary = found.gradesHidden;
      return (
        (contrary && showGrades?.[id] === true) ||
        data?.courses.some(
          (course) =>
            gradeStore.observed.get(id)?.get(course.id) !== contrary &&
            (showGrades?.[id] === contrary || visibility?.[id]?.[course.id] === contrary),
        )
      );
    });
    if (!disagrees) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryAttempt += 1;
      wantRead = true;
      schedule(0);
    }, [2000, 5000, 15000][retryAttempt]);
  }

  function startRead(): void {
    if (reading) {
      wantRead = true;
      return;
    }
    wantRead = false;
    reading = true;
    const seq = visibilitySeq;
    readToken = `${engineId}-${++readCount}`;
    visibility = null;
    if (data) data = { ...data, gradeVisibilities: null };
    options
      .send({ type: 'weekrow:dashboard-data', includeGradeVisibility: true, readToken })
      .then((reply) => {
        reading = false;
        if (stopped) return;
        if (seq !== visibilitySeq) {
          schedule(0);
          return;
        }
        const result = reply as DashboardData | undefined;
        // A result counts only for the student that is confirmed now.
        const confirmed = result?.userId !== undefined && result.userId === gradeStore.userId;
        visibility = confirmed ? (result?.gradeVisibilities ?? null) : null;
        showGrades = confirmed ? result?.showGrades : undefined;
        if (data) data = { ...data, gradeVisibilities: visibility, showGrades };
        schedule(0);
      })
      .catch((error: unknown) => {
        reading = false;
        if (wantRead) schedule(0);
        logFailure('grade preferences', error);
      });
  }

  function onVisibilityChange(): void {
    if (doc.visibilityState === 'visible') watchSession();
    else clearSessionTimer();
    if (
      stopped ||
      doc.visibilityState !== 'visible' ||
      !enabled('allCourseGrades') ||
      gradeStore.userId === undefined ||
      findGradeWidgets(doc).length === 0 ||
      performance.now() - lastVisibilityRefresh < VISIBILITY_REFRESH_MS
    )
      return;
    lastVisibilityRefresh = performance.now();
    resetRetry();
    startRead();
    schedule(0);
  }

  doc.addEventListener('visibilitychange', onVisibilityChange);
  doc.defaultView?.addEventListener('focus', onVisibilityChange);

  function clearStudent(): void {
    gradeStore.userId = undefined;
    gradeStore.observed.clear();
    markBlind();
    for (const key of keys) {
      if (key === 'steadyPager') continue;
      applied.delete(key);
      guard(key, () => fixes[key].remove());
    }
  }

  function clearSessionTimer(): void {
    clearTimeout(sessionTimer);
    sessionTimer = undefined;
  }

  function resetSessionRetry(): void {
    clearSessionTimer();
    sessionAttempt = 0;
  }

  function watchSession(): void {
    const delay = [2_000, 4_000, 8_000, 15_000, 30_000][sessionAttempt];
    if (
      delay === undefined ||
      sessionTimer !== undefined ||
      stopped ||
      !anyEnabled() ||
      doc.visibilityState !== 'visible' ||
      gradeStore.userId !== undefined ||
      sessionCleared
    )
      return;
    sessionTimer = setTimeout(() => {
      sessionTimer = undefined;
      sessionAttempt += 1;
      load();
    }, delay);
  }

  function reloadLists(): void {
    for (const key of applied) {
      if (key !== 'allCourseGrades' && enabled(key)) fixes[key].reload?.();
    }
  }

  function load(): void {
    const seq = (loadSeq += 1);
    if (stopped || !anyEnabled()) return;
    watchSession();
    options
      .send({ type: 'weekrow:dashboard-data' })
      .then((reply) => {
        if (seq !== loadSeq) return;
        const next = reply as DashboardData | undefined;
        if (typeof next?.origin !== 'string' || !Array.isArray(next.courses)) return;
        if (next.sessionCleared) {
          sessionCleared = true;
          resetSessionRetry();
          clearStudent();
          data = null;
          schedule(0);
          return;
        }
        if (
          next.userId === undefined &&
          next.courses.length === 0 &&
          (data !== null || sessionCleared)
        )
          return;
        const hadUser = gradeStore.userId !== undefined;
        if (next.userId !== undefined) resetSessionRetry();
        if (next.userId !== undefined && next.userId !== gradeStore.userId) {
          if (hadUser) clearStudent();
          else markBlind();
          gradeStore.userId = next.userId;
          sessionCleared = false;
        }
        // The result of a read that ended late counts only for the read that is the last one since
        // the last blind moment, and only for the confirmed student.
        if (
          next.gradeVisibilities != null &&
          !reading &&
          readToken !== '' &&
          next.visibilityToken === readToken &&
          next.userId === gradeStore.userId
        ) {
          visibility = next.gradeVisibilities;
          showGrades = next.showGrades;
        }
        // A read that ended with no result runs again when the data changes.
        if (visibility === null && !reading) wantRead = true;
        data = { ...next, gradeVisibilities: visibility, showGrades };
        if (!hadUser && next.userId !== undefined) reloadLists();
        schedule(0);
      })
      .catch((error: unknown) => logFailure('dashboard data', error));
  }

  return {
    setActive(next) {
      if (stopped || active === next) return;
      resetSessionRetry();
      changing(() => {
        active = next;
      });
      update();
      if (active) load();
      else loadSeq += 1;
    },
    setSettings(next) {
      if (stopped) return;
      const before = anyEnabled();
      changing(() => {
        settings = { ...next };
      });
      update();
      if (!anyEnabled()) resetSessionRetry();
      else if (!before) load();
    },
    reload() {
      resetSessionRetry();
      reloadLists();
      load();
    },
    stop() {
      stopped = true;
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.defaultView?.removeEventListener('focus', onVisibilityChange);
      resetRetry();
      resetSessionRetry();
      active = false;
      loadSeq += 1;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      observer?.disconnect();
      observer = null;
      for (const key of applied) guard(key, () => fixes[key].remove());
      applied.clear();
      blocks.clear();
      style?.remove();
      style = null;
    },
  };
}

/**
 * Removes what an earlier copy of the script left on the page: its nodes, its marks on the nodes
 * of Canvas and its stylesheet. Firefox destroys the context of a script when its extension
 * updates and then injects the new version, so the old copy cannot clean up after itself. Every
 * node and mark of the fixes starts with `data-wr-`.
 */
export function removeStaleFixes(doc: Document = document): void {
  doc.querySelectorAll('[data-wr-own]').forEach((node) => node.remove());
  for (const element of doc.querySelectorAll('*')) {
    for (const name of element.getAttributeNames()) {
      if (name.startsWith('data-wr-')) element.removeAttribute(name);
    }
  }
}
