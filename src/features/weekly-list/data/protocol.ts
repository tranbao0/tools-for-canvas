/**
 * Runtime messages between the surfaces and the data owner in the background.
 * See docs/design.md, decision 11.
 *
 * Surfaces never fetch Canvas. They ask the background for their state, send refresh requests
 * and actions, and learn about new data from the change marker in `storage.local`.
 */
import {
  isAssignmentMessage,
  type AssignmentDetailsMessage,
  type AssignmentOwnerMessage,
  type RubricReadMessage,
} from '../../assignment-view/protocol';
import { isFixMessage, type FixMessage } from '../../dashboard-fixes/protocol';
import type { ToolsSettings } from '../../../shared/settings/tools';
import { isSettings } from '../model/settings';
import type { Settings, SurfaceState } from '../model/types';
import type { SurfaceKind, TaskInput } from '../ui/contract';
import { isCanvasId, isGradeWidgetId } from '../../../shared/canvas/ids';
import { hasType, isObject } from '../../../shared/platform/shape';
import { isListTab, type AnnouncementFeedRequest } from './announcements';
import type { OverrideFlags } from './patches';

/** The extension page or surface that asks. `page` is the welcome page. */
export type RequestSurface = SurfaceKind | 'page';

/** The view a surface shows. */
export interface SurfaceRequest {
  surface: RequestSurface;
  /** 0 is the current week. */
  spanOffset: number;
  /** Missing or `undefined`: no filter. `null`: the Personal ring. */
  courseFilter?: string | null;
  /** The course of a course home page, or `null`. */
  scopeCourseId: string | null;
}

/**
 * The reply to a state request. A ready reply also names the signed-in Canvas user. The surface
 * sends that user and the `origin` of the reply with every write from its rows, and can tell that
 * the user changed under its Undo notice.
 */
export type StateReply = SurfaceState & {
  userId?: string;
  retryAt?: number;
  failedWrites?: string[];
  pendingWrites?: string[];
};

/**
 * Why a surface asks for a refresh.
 * - `visible`: the surface started or became visible again.
 * - `timer`: the 5-minute timer.
 * - `midnight`: a new day started in the Canvas time zone.
 * - `retry`: the student clicked Retry.
 * - `settings`: the student changed a setting.
 */
export type RefreshReason = 'visible' | 'timer' | 'midnight' | 'retry' | 'settings';

/** The flags of one item from before an override action, so Undo can put them back. */
export interface PreviousOverride {
  key: string;
  previous: OverrideFlags;
}

/**
 * The student and the Canvas of the rows that the student acted on. Every write carries it, and
 * the owner refuses a write when it is not the student and the Canvas of the cache.
 */
export interface ActionIdentity {
  seq?: string;
  userId: string;
  origin: string;
}

export type DataAction = ActionIdentity &
  /** Checks or unchecks every item in `keys`: one item, or the items of the "N older" list. */
  (
    | { kind: 'setDone'; keys: readonly string[]; done: boolean }
    /**
     * Undo of an override action. It carries the identity of the view like every action, so a
     * notice never writes onto the overrides of another user or school.
     */
    | { kind: 'restore'; entries: PreviousOverride[] }
    | { kind: 'createTask'; input: TaskInput }
    | { kind: 'updateTask'; noteId: string; input: TaskInput }
    | { kind: 'deleteTask'; noteId: string }
    | { kind: 'moveTaskToToday'; noteId: string }
    /** The Undo notice of a task delete ended, so the delayed DELETE is sent now. */
    | { kind: 'sendDelete'; noteId: string; deleteToken?: number }
    /** Undo of a task delete. It works until the DELETE request has started. */
    | { kind: 'cancelDelete'; noteId: string }
    /**
     * The student marks an announcement of the Announcements tab as read: `PUT .../read`. Only this
     * explicit action writes a read state (decisions 22 and 24).
     */
    | { kind: 'markAnnouncement'; courseId: string; topicId: string }
    /**
     * Undo of that mark: `DELETE .../read`.
     */
    | { kind: 'restoreAnnouncement'; courseId: string; topicId: string }
  );

type DataActionKind = DataAction['kind'];

/** Asks for the state of one view. The reply is a `StateReply`. */
interface GetStateMessage {
  type: 'weekrow:get-state';
  request: SurfaceRequest;
}

/**
 * Asks for the Announcements tab of one surface. The reply is an `AnnouncementFeed`. It is a
 * message of its own, so the state of the list stays as it is for a surface without the tab.
 */
interface AnnouncementFeedMessage {
  type: 'weekrow:announcement-feed';
  request: AnnouncementFeedRequest;
}

/** The reply is a `RefreshReply`. */
interface RefreshMessage {
  type: 'weekrow:refresh';
  reason: RefreshReason;
}

/** The reply is an `ActionReply`. */
interface ActionMessage {
  type: 'weekrow:action';
  action: DataAction;
}

/**
 * Sent from an extension page when the student accepts the "Use this Canvas?" or "Switch to this
 * Canvas?" offer. The background saves the address only when the stored offer is for `origin`.
 * The reply is an `OkReply`.
 */
interface AcceptOfferMessage {
  type: 'weekrow:accept-offer';
  origin: string;
}

/** Content scripts cannot open extension pages, so they ask the background for the welcome page. */
export interface OpenPageMessage {
  type: 'weekrow:open-page';
  page: 'welcome';
}

/**
 * Detector to background: this page is Canvas. The background saves the page origin only when no
 * address is saved yet, the sender page has that origin, and it is not a test or beta host
 * (decision 5). Another Canvas than the saved one becomes the offer for the side panel. The
 * reply is an `OkReply`, which never names the saved address.
 */
export interface CanvasDetectedMessage {
  type: 'weekrow:canvas-detected';
  origin: string;
}

/** Content script to background: a page of the saved Canvas loaded. Refreshes the planner items. */
export interface CanvasPageLoadedMessage {
  type: 'weekrow:canvas-page-loaded';
  origin: string;
}

/**
 * In-page script to background: asks for the settings. No content script can read the storage of
 * the extension, so the in-page script gets them here. The reply is a `PageContextReply`, and the
 * background answers only the page of the saved Canvas.
 */
export interface PageContextMessage {
  type: 'weekrow:page-context';
}

export interface PageContextReply {
  settings: Settings;
  /** The switches of the small tools (decision 22). */
  tools: ToolsSettings;
}

/** In-page script to background: the student changed the settings shown in place. */
interface SaveSettingsMessage {
  type: 'weekrow:save-settings';
  settings: Settings;
}

export type SeenNote = 'firstDone';

/** In-page script to background: the student saw a one-time note. */
interface MarkNoteSeenMessage {
  type: 'weekrow:mark-note-seen';
  note: SeenNote;
}

/**
 * Background to the in-page script, with `tabs.sendMessage`: the data, the settings, the notes or
 * the saved address changed, so the script asks again. It replaces the storage change events
 * that content scripts cannot get. `scope: 'data'` means only cached data or seen notes changed,
 * so scripts that only read settings, tools or the saved address can skip `weekrow:page-context`.
 */
export interface PageChangedMessage {
  type: 'weekrow:changed';
  scope?: 'data';
}

export interface GradeVisibilityMessage {
  type: 'weekrow:grade-visibility';
  widgetId: string;
  courseId: string;
  userId: string;
  visible: boolean;
}

export type DataMessage =
  | GradeVisibilityMessage
  | GetStateMessage
  | AnnouncementFeedMessage
  | RefreshMessage
  | ActionMessage
  | AcceptOfferMessage
  | PageContextMessage
  | SaveSettingsMessage
  | MarkNoteSeenMessage
  | OpenPageMessage
  | CanvasDetectedMessage
  | AssignmentDetailsMessage
  | AssignmentOwnerMessage
  | RubricReadMessage
  | FixMessage;

export interface OkReply {
  ok: true;
}

export interface RefreshReply {
  ok: true;
  /**
   * Epoch milliseconds when a full round that the 60-second limit put off can run. A visible
   * surface then asks again with its timer, because the background can stop before then.
   */
  retryAt: number | null;
}

/** What Undo needs, kept by the surface while its Undo notice shows. */
export type UndoData =
  | {
      kind: 'overrides';
      /** The signed-in user and the Canvas when the action ran. */
      userId: string;
      origin: string;
      entries: PreviousOverride[];
    }
  | { kind: 'delete'; userId: string; origin: string; noteId: string }
  | {
      kind: 'announcement';
      userId: string;
      origin: string;
      courseId: string;
      topicId: string;
    };

export interface ActionReply {
  deleteToken?: number;
  /** Set when the action can be undone. The surface shows the Undo notice and keeps this data. */
  undo: UndoData | null;
  /** Only the reply to a task create has it: whether Canvas saved the task. */
  created?: boolean;
  saved?: boolean;
  /**
   * Only the reply to an Undo has it: whether the Undo restored the item. An Undo that cannot
   * restore says so, and the surface tells the student.
   */
  restored?: boolean;
  /**
   * Only the reply to an Undo has it: the sign-in check refused the Undo, so nothing was
   * restored. The surface shows the Undo notice again.
   */
  refused?: true;
}

export interface CourseChoice {
  id: string;
  name: string;
}

export const OK_REPLY: OkReply = { ok: true };

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

const REQUEST_SURFACES: readonly string[] = ['panel', 'inpage', 'page'];
const REFRESH_REASONS: readonly string[] = ['visible', 'timer', 'midnight', 'retry', 'settings'];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^\d{2}:\d{2}$/;

export function isSurfaceRequest(value: unknown): value is SurfaceRequest {
  if (!isObject(value)) return false;
  const filter = value['courseFilter'];
  return (
    isString(value['surface']) &&
    REQUEST_SURFACES.includes(value['surface']) &&
    Number.isInteger(value['spanOffset']) &&
    (filter === undefined || isStringOrNull(filter)) &&
    isStringOrNull(value['scopeCourseId'])
  );
}

export function isAnnouncementFeedRequest(value: unknown): value is AnnouncementFeedRequest {
  if (!isObject(value)) return false;
  const tab = value['tab'];
  const scope = value['scopeCourseId'];
  return (
    (value['surface'] === 'panel' || value['surface'] === 'inpage') &&
    (scope === null || isCanvasId(scope)) &&
    typeof value['force'] === 'boolean' &&
    (tab === null || isListTab(tab))
  );
}

export function isTaskInput(value: unknown): value is TaskInput {
  if (!isObject(value)) return false;
  const time = value['time'];
  return (
    isNonEmptyString(value['title']) &&
    isString(value['date']) &&
    DATE_PATTERN.test(value['date']) &&
    (time === null || (isString(time) && TIME_PATTERN.test(time))) &&
    isStringOrNull(value['courseId']) &&
    isStringOrNull(value['details'])
  );
}

function isFlags(value: unknown): value is OverrideFlags {
  return (
    isObject(value) &&
    typeof value['markedComplete'] === 'boolean' &&
    typeof value['dismissed'] === 'boolean'
  );
}

function isPreviousOverride(value: unknown): value is PreviousOverride {
  return isObject(value) && isNonEmptyString(value['key']) && isFlags(value['previous']);
}

/** The most items one action may name. A student has far fewer in view. */
export const MAX_ACTION_KEYS = 2000;

export function isDataAction(value: unknown): value is DataAction {
  if (
    !isObject(value) ||
    !isString(value['kind']) ||
    !isNonEmptyString(value['userId']) ||
    !isNonEmptyString(value['origin']) ||
    (value['seq'] !== undefined && (!isNonEmptyString(value['seq']) || value['seq'].length > 36))
  )
    return false;
  const kind = value['kind'] as DataActionKind;
  switch (kind) {
    case 'setDone':
      return (
        Array.isArray(value['keys']) &&
        value['keys'].length > 0 &&
        value['keys'].length <= MAX_ACTION_KEYS &&
        value['keys'].every(isNonEmptyString) &&
        typeof value['done'] === 'boolean'
      );
    case 'restore':
      return (
        Array.isArray(value['entries']) &&
        value['entries'].length <= MAX_ACTION_KEYS &&
        value['entries'].every(isPreviousOverride)
      );
    case 'createTask':
      return isTaskInput(value['input']);
    case 'updateTask':
      return isNonEmptyString(value['noteId']) && isTaskInput(value['input']);
    case 'markAnnouncement':
      return isCanvasId(value['courseId']) && isCanvasId(value['topicId']);
    case 'restoreAnnouncement':
      return isCanvasId(value['courseId']) && isCanvasId(value['topicId']);
    case 'deleteTask':
    case 'moveTaskToToday':
    case 'sendDelete':
    case 'cancelDelete':
      return isNonEmptyString(value['noteId']);
    default:
      return false;
  }
}

export function isGetStateMessage(value: unknown): value is GetStateMessage {
  return hasType(value, 'weekrow:get-state') && isDataMessage(value);
}

export function isRefreshMessage(value: unknown): value is RefreshMessage {
  return hasType(value, 'weekrow:refresh') && isDataMessage(value);
}

export function isAnnouncementFeedMessage(value: unknown): value is AnnouncementFeedMessage {
  return hasType(value, 'weekrow:announcement-feed') && isDataMessage(value);
}

export function isActionMessage(value: unknown): value is ActionMessage {
  return hasType(value, 'weekrow:action') && isDataMessage(value);
}

export function isAcceptOfferMessage(value: unknown): value is AcceptOfferMessage {
  return hasType(value, 'weekrow:accept-offer') && isDataMessage(value);
}

export function isPageContextMessage(value: unknown): value is PageContextMessage {
  return hasType(value, 'weekrow:page-context') && isDataMessage(value);
}

export function isPageChangedMessage(value: unknown): value is PageChangedMessage {
  return hasType(value, 'weekrow:changed');
}

export function isSaveSettingsMessage(value: unknown): value is SaveSettingsMessage {
  return hasType(value, 'weekrow:save-settings') && isDataMessage(value);
}

export function isMarkNoteSeenMessage(value: unknown): value is MarkNoteSeenMessage {
  return hasType(value, 'weekrow:mark-note-seen') && isDataMessage(value);
}

export function isOpenPageMessage(value: unknown): value is OpenPageMessage {
  return hasType(value, 'weekrow:open-page') && isDataMessage(value);
}

export function isCanvasDetectedMessage(value: unknown): value is CanvasDetectedMessage {
  return hasType(value, 'weekrow:canvas-detected') && isDataMessage(value);
}

export function isCanvasPageLoadedMessage(value: unknown): value is CanvasPageLoadedMessage {
  return hasType(value, 'weekrow:canvas-page-loaded') && isString(value['origin']);
}

export function isDataMessage(value: unknown): value is DataMessage {
  if (!isObject(value)) return false;
  switch (value['type']) {
    case 'weekrow:grade-visibility':
      return (
        isGradeWidgetId(value['widgetId']) &&
        isCanvasId(value['courseId']) &&
        isCanvasId(value['userId']) &&
        typeof value['visible'] === 'boolean'
      );
    case 'weekrow:get-state':
      return isSurfaceRequest(value['request']);
    case 'weekrow:announcement-feed':
      return isAnnouncementFeedRequest(value['request']);
    case 'weekrow:refresh':
      return isString(value['reason']) && REFRESH_REASONS.includes(value['reason']);
    case 'weekrow:action':
      return isDataAction(value['action']);
    case 'weekrow:accept-offer':
    case 'weekrow:canvas-detected':
      return isNonEmptyString(value['origin']);
    case 'weekrow:page-context':
      return true;
    case 'weekrow:save-settings':
      return isSettings(value['settings']);
    case 'weekrow:mark-note-seen':
      return value['note'] === 'firstDone';
    case 'weekrow:open-page':
      return value['page'] === 'welcome';
    default:
      return isAssignmentMessage(value) || isFixMessage(value);
  }
}
