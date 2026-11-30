import RandExp from 'randexp';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import type {
    ClusterSession,
    Config,
    ExecSession,
    HeaderRule,
    OperatorPreviewSession,
    OperatorSessionHttpFilter,
    OperatorSessionSummary,
    PreviewPhase,
    PreviewSession,
} from './types';
import {
    ALL_RESOURCE_TYPES,
    HEADER_SET,
    MODIFY_HEADERS,
    PREVIEW_PHASES,
    STORAGE_KEYS,
    isPreviewSession,
} from './types';
import {
    STRINGS,
    METALBEAR_EXTENSION_URL,
    CONFIG_HASH_PARAM,
    ACTIVITY_BADGE_KEY,
} from './constants';

dayjs.extend(relativeTime);

// Activity owns the badge while it shows a hit count; it restores the check mark itself.
async function activityOwnsBadge(): Promise<boolean> {
    const session = (
        chrome.storage as unknown as
            | { session?: chrome.storage.StorageArea }
            | undefined
    )?.session;
    if (!session) {
        return false;
    }
    try {
        const stored = await session.get(ACTIVITY_BADGE_KEY);
        return stored[ACTIVITY_BADGE_KEY] !== undefined;
    } catch {
        return false;
    }
}

export async function refreshIconIndicator(num: number): Promise<void> {
    if (await activityOwnsBadge()) {
        return;
    }
    void chrome.action.setBadgeTextColor({ color: '#ADD8E6' });
    if (num > 0) {
        void chrome.action.setBadgeText({ text: '✓' });
    } else {
        void chrome.action.setBadgeText({ text: '' });
    }
}

export function parseRules(
    rules: chrome.declarativeNetRequest.Rule[]
): HeaderRule[] {
    const groups = new Map<
        string,
        { id: number; header: string; value: string; scopes: string[] }
    >();
    for (const rule of rules) {
        if (
            rule.action.type !== MODIFY_HEADERS ||
            !rule.action.requestHeaders
        ) {
            continue;
        }
        const requestHeader = rule.action.requestHeaders[0];
        if (!requestHeader) {
            continue;
        }
        const header = requestHeader.header;
        const value = requestHeader.value ?? '';
        const urlFilter = rule.condition.urlFilter;
        const isWildcard = !urlFilter || urlFilter === '|';
        const key = `${header}\n${value}`;
        const group = groups.get(key);
        if (group) {
            if (!isWildcard) {
                group.scopes.push(urlFilter);
            }
            if (rule.id < group.id) {
                group.id = rule.id;
            }
        } else {
            groups.set(key, {
                id: rule.id,
                header,
                value,
                scopes: isWildcard ? [] : [urlFilter],
            });
        }
    }
    return Array.from(groups.values()).map((g) => ({
        id: g.id,
        header: g.header,
        value: g.value,
        scope:
            g.scopes.length === 0 ? STRINGS.MSG_ALL_URLS : g.scopes.join(', '),
    }));
}

/** The characters RFC 9110 allows in a field name, which is what Chrome accepts in a rule. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isValidHeaderName(name: string): boolean {
    return HEADER_NAME_RE.test(name);
}

export function buildDnrRule(
    header: string,
    value: string,
    scope?: string | string[]
): chrome.declarativeNetRequest.Rule[] {
    const patterns = Array.isArray(scope)
        ? scope.filter((p) => p.trim().length > 0)
        : scope && scope.trim().length > 0
          ? [scope]
          : [];
    const filters = patterns.length > 0 ? patterns : ['|'];
    return filters.map((urlFilter, idx) => ({
        id: idx + 1,
        priority: 1,
        action: {
            type: MODIFY_HEADERS,
            requestHeaders: [
                {
                    header,
                    operation: HEADER_SET,
                    value,
                },
            ],
        },
        condition: {
            urlFilter,
            resourceTypes: ALL_RESOURCE_TYPES,
        },
    }));
}

export function getDynamicRules(): Promise<
    chrome.declarativeNetRequest.Rule[]
> {
    return new Promise((resolve) => {
        chrome.declarativeNetRequest.getDynamicRules((rules) => {
            resolve(rules);
        });
    });
}

const XHR_RESOURCE_TYPE =
    'xmlhttprequest' as chrome.declarativeNetRequest.ResourceType;

/** In baggage merge mode, the page script owns fetch/XHR baggage so DNR must not overwrite it. */
export function isBaggageRule(rule: chrome.declarativeNetRequest.Rule) {
    return (
        rule.action.requestHeaders?.some(
            (header) => header.header.toLowerCase() === 'baggage'
        ) ?? false
    );
}

export function withBaggageMerge(
    rule: chrome.declarativeNetRequest.Rule,
    merge: boolean
): chrome.declarativeNetRequest.Rule {
    if (!isBaggageRule(rule)) {
        return rule;
    }
    const others = (rule.condition.resourceTypes ?? ALL_RESOURCE_TYPES).filter(
        (type) => type !== XHR_RESOURCE_TYPE
    );
    return {
        ...rule,
        condition: {
            ...rule.condition,
            resourceTypes: merge ? others : [...others, XHR_RESOURCE_TYPE],
        },
    };
}

export async function baggageMergeEnabled(): Promise<boolean> {
    const result = await storageGet([STORAGE_KEYS.BAGGAGE_MERGE]);
    return result[STORAGE_KEYS.BAGGAGE_MERGE] === true;
}

export const BAGGAGE_CONFIG_UPDATE = 'mirrord-baggage-config-update';

export interface BaggageConfigEntry {
    value: string;
    filters: string[];
}

export async function baggageConfig(): Promise<BaggageConfigEntry[]> {
    if (!(await baggageMergeEnabled())) {
        return [];
    }
    const entries: BaggageConfigEntry[] = [];
    for (const rule of await getDynamicRules()) {
        const header = rule.action.requestHeaders?.find(
            (h) => h.header.toLowerCase() === 'baggage'
        );
        if (header?.value === undefined) {
            continue;
        }
        const filter = rule.condition.urlFilter ?? '|';
        const existing = entries.find((e) => e.value === header.value);
        if (existing) {
            existing.filters.push(filter);
        } else {
            entries.push({ value: header.value, filters: [filter] });
        }
    }
    return entries;
}

/** Pushes the current baggage config to pages that already run the merge script. */
export async function publishBaggageConfig(force = false): Promise<void> {
    if (!force && !(await baggageMergeEnabled())) {
        return;
    }
    const entries = await baggageConfig();
    const tabs = await chrome.tabs.query({});
    await Promise.all(
        tabs.map((tab) =>
            tab.id === undefined
                ? Promise.resolve()
                : chrome.tabs
                      .sendMessage(tab.id, {
                          type: BAGGAGE_CONFIG_UPDATE,
                          entries,
                      })
                      .catch(() => undefined)
        )
    );
}

export async function updateDynamicRules(
    opts: chrome.declarativeNetRequest.UpdateRuleOptions
): Promise<void> {
    const hasBaggage = opts.addRules?.some(isBaggageRule);
    const merge = hasBaggage ? await baggageMergeEnabled() : false;
    await applyDynamicRules(
        opts.addRules && hasBaggage
            ? {
                  ...opts,
                  addRules: opts.addRules.map((rule) =>
                      withBaggageMerge(rule, merge)
                  ),
              }
            : opts
    );
}

/** Writes rules as given, without reading anything first, then refreshes open pages. */
export async function applyDynamicRules(
    update: chrome.declarativeNetRequest.UpdateRuleOptions
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        chrome.declarativeNetRequest.updateDynamicRules(update, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
    void publishBaggageConfig().catch(() => undefined);
}

export const MIRRORD_UI_CREDENTIAL_KEYS: readonly string[] = [
    STORAGE_KEYS.MIRRORD_UI_BACKEND,
    STORAGE_KEYS.MIRRORD_UI_TOKEN,
    STORAGE_KEYS.MIRRORD_UI_DISCOVERED,
];

/**
 * Explicitly configured credentials win; the popup's cookie discovery lives under its own key so it
 * can never overwrite them.
 */
export function mirrordUiCredentials(stored: Record<string, unknown>): {
    backend: string | null;
    token: string | null;
    discovered: boolean;
} {
    const explicitBackend = stored[STORAGE_KEYS.MIRRORD_UI_BACKEND];
    const token = stored[STORAGE_KEYS.MIRRORD_UI_TOKEN];
    const found = stored[STORAGE_KEYS.MIRRORD_UI_DISCOVERED] as
        | { backend?: unknown; token?: unknown }
        | undefined;
    const discoveredBackend =
        typeof found?.backend === 'string' ? found.backend : null;
    const backend =
        typeof explicitBackend === 'string' ? explicitBackend : null;
    if (typeof token === 'string' && token) {
        return {
            backend: backend ?? discoveredBackend,
            token,
            discovered: false,
        };
    }
    if (discoveredBackend && typeof found?.token === 'string') {
        return {
            backend: discoveredBackend,
            token: found.token,
            discovered: true,
        };
    }
    return {
        backend: backend ?? discoveredBackend,
        token: null,
        discovered: false,
    };
}

export function storageGet(keys: string[]): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
        chrome.storage.local.get(keys, (result) => {
            resolve(result);
        });
    });
}

export function storageSet(data: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
        chrome.storage.local.set(data, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
}

export function storageRemove(keys: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        chrome.storage.local.remove(keys, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
            } else {
                resolve();
            }
        });
    });
}

export function formatRelativeTime(iso: string | null | undefined): string {
    if (!iso) {
        return '';
    }
    const parsed = dayjs(iso);
    if (!parsed.isValid()) {
        return '';
    }
    return parsed.fromNow();
}

const PREVIEW_OWNER_USERNAME = 'preview-env';

export function normalizePreviewPhase(raw: unknown): PreviewPhase {
    return PREVIEW_PHASES.includes(raw as PreviewPhase)
        ? (raw as PreviewPhase)
        : 'unknown';
}

// Check both markers set by mirrord CLI when folding a preview into the session list.
function isFoldedPreview(session: OperatorSessionSummary): boolean {
    return (
        session.owner?.username === PREVIEW_OWNER_USERNAME &&
        session.owner.k8sUsername === PREVIEW_OWNER_USERNAME
    );
}

/**
 * Builds the session list the popup renders out of the two lists the operator publishes.
 *
 * A preview environment can reach us twice: folded into `sessions` with owner username as
 * `preview-env`, and again in dedicated `previewSessions`. The dedicated list wins - a folded
 * preview is promoted on its own only when the dedicated list does not account for it, which is the
 * backward-compatible path for the v1 API and for operators predating `previewSessions`.
 */
export function toClusterSessions(
    sessions: OperatorSessionSummary[],
    previews: OperatorPreviewSession[] | undefined
): ClusterSession[] {
    const reported = previews ?? [];
    // Matched on id — both projections use the preview's k8s uid — and, defensively, on key, so an
    // operator that ever changes how it stamps the folded entry's id cannot resurrect a duplicate.
    const reportedIds = new Set(reported.map((p) => p.id));
    const reportedKeys = new Set(reported.map((p) => p.key));

    const folded = sessions.filter(isFoldedPreview);
    const foldedFilter = (preview: OperatorPreviewSession) =>
        folded.find((s) => s.id === preview.id || s.key === preview.key)
            ?.httpFilter;

    return [
        ...sessions.filter((s) => !isFoldedPreview(s)).map(asExecSession),
        ...reported.map((preview) =>
            asPreviewSession(preview, foldedFilter(preview))
        ),
        // Fallback only: previews the dedicated list never mentioned.
        ...folded
            .filter((s) => !reportedIds.has(s.id) && !reportedKeys.has(s.key))
            .map(foldedAsPreviewSession),
    ];
}

function asExecSession(session: OperatorSessionSummary): ExecSession {
    return {
        kind: 'exec',
        id: session.id,
        key: session.key,
        namespace: session.namespace,
        owner: session.owner,
        target: session.target,
        createdAt: session.createdAt,
        ...(session.httpFilter ? { httpFilter: session.httpFilter } : {}),
    };
}

function asPreviewSession(
    preview: OperatorPreviewSession,
    httpFilter: OperatorSessionHttpFilter | null | undefined
): PreviewSession {
    const phase = normalizePreviewPhase(preview.phase);
    return {
        kind: 'preview',
        id: preview.id,
        key: preview.key,
        namespace: preview.namespace,
        target: preview.target,
        createdAt: preview.createdAt,
        phase,
        ...(phase === 'idle' && preview.idleSecs !== undefined
            ? { idleSecs: preview.idleSecs }
            : {}),
        ...(httpFilter ? { httpFilter } : {}),
    };
}

function foldedAsPreviewSession(
    session: OperatorSessionSummary
): PreviewSession {
    return {
        kind: 'preview',
        id: session.id,
        key: session.key,
        namespace: session.namespace,
        target: session.target,
        createdAt: session.createdAt,
        phase: 'unknown',
        ...(session.httpFilter ? { httpFilter: session.httpFilter } : {}),
    };
}

export type PreviewTone = 'live' | 'pending' | 'idle' | 'paused' | 'failed';

export function previewPhaseTone(preview: PreviewSession): PreviewTone | null {
    switch (preview.phase) {
        case 'ready':
            return 'live';
        case 'initializing':
        case 'waiting':
            return 'pending';
        case 'failed':
            return 'failed';
        case 'idle':
            return 'idle';
        case 'paused':
            return 'paused';
        case 'unknown':
            return null;
    }
}

export function previewPhaseLabel(preview: PreviewSession): string | null {
    switch (preview.phase) {
        case 'idle':
            return preview.idleSecs === undefined
                ? STRINGS.PREVIEW_PHASE_LABEL.idle
                : `${STRINGS.PREVIEW_PHASE_LABEL.idle} ${formatDurationSecs(preview.idleSecs)}`;
        case 'initializing':
        case 'waiting':
        case 'failed':
        case 'paused':
            return STRINGS.PREVIEW_PHASE_LABEL[preview.phase];
        case 'ready':
        case 'unknown':
            return null;
    }
}

// Whether a preview environment is currently serving, or would on the next request. `idle` counts:
// its pods are scaled to zero but traffic wakes them. `paused` does not — nothing wakes it.
export function isPreviewLive(preview: PreviewSession): boolean {
    switch (preview.phase) {
        // `unknown` means the operator never told us, so assume up, as before phases existed.
        case 'ready':
        case 'idle':
        case 'unknown':
            return true;
        case 'initializing':
        case 'waiting':
        case 'paused':
        case 'failed':
            return false;
    }
}

// A key's group is live unless it is a preview environment that is not currently serving.
export function groupTone(sessions: ClusterSession[]): PreviewTone {
    const preview = sessions.find(isPreviewSession);
    return (preview && previewPhaseTone(preview)) ?? 'live';
}

export function isGroupLive(sessions: ClusterSession[]): boolean {
    const preview = sessions.find(isPreviewSession);
    return preview ? isPreviewLive(preview) : true;
}

export function previewStatusLine(preview: PreviewSession): string {
    switch (preview.phase) {
        case 'initializing':
        case 'waiting':
            return STRINGS.MSG_PREVIEW_STARTING;
        case 'ready':
            return STRINGS.MSG_PREVIEW_READY;
        case 'idle':
            return STRINGS.MSG_PREVIEW_IDLE(
                preview.idleSecs === undefined
                    ? null
                    : formatDurationSecs(preview.idleSecs)
            );
        case 'paused':
            return STRINGS.MSG_PREVIEW_PAUSED;
        case 'failed':
            return STRINGS.MSG_PREVIEW_FAILED;
        case 'unknown':
            return STRINGS.MSG_AVAILABLE;
    }
}

const SECS_PER_MIN = 60;
const MINS_PER_HOUR = 60;

export function formatDurationSecs(secs: number): string {
    const seconds = Math.max(0, Math.floor(secs));
    const minutes = Math.floor(seconds / SECS_PER_MIN);
    const hours = Math.floor(minutes / MINS_PER_HOUR);
    if (hours > 0) {
        return `${hours}h ${minutes % MINS_PER_HOUR}m`;
    }
    if (minutes > 0) {
        return `${minutes}m ${seconds % SECS_PER_MIN}s`;
    }
    return `${seconds}s`;
}

export interface SessionGroupAggregate {
    targets: string[];
    owners: string[];
    namespaces: string[];
    earliestCreatedAt: string | null;
    // The preview environment behind this key, or `null` for a group of ordinary exec sessions. A
    // key maps to at most one preview environment.
    preview: PreviewSession | null;
}

export function aggregateSessions(
    sessions: ClusterSession[]
): SessionGroupAggregate {
    const targets = new Set<string>();
    const owners = new Set<string>();
    const namespaces = new Set<string>();
    let earliest: string | null = null;
    let preview: PreviewSession | null = null;

    for (const s of sessions) {
        const targetLabel = s.target
            ? `${s.target.kind}/${s.target.name}`
            : 'targetless';
        targets.add(targetLabel);
        if (s.kind === 'preview') {
            preview ??= s;
        } else if (s.owner?.username) {
            owners.add(s.owner.username);
        }
        namespaces.add(s.namespace);
        if (s.createdAt && (!earliest || s.createdAt < earliest)) {
            earliest = s.createdAt;
        }
    }

    return {
        targets: Array.from(targets),
        owners: Array.from(owners),
        namespaces: Array.from(namespaces),
        earliestCreatedAt: earliest,
        preview,
    };
}

// Targets are stored as `kind/name`; the UI shows just the name.
export function targetDisplayName(target: string): string {
    const slashIdx = target.indexOf('/');
    return slashIdx >= 0 ? target.slice(slashIdx + 1) : target;
}

export function encodeConfig(config: Config): string {
    return btoa(JSON.stringify(config));
}

export function buildShareUrl(config: Config): string {
    const encoded = encodeConfig(config);
    // Land on metalbear.com so the link works for recipients who don't have the extension yet;
    // the content script there forwards the payload to the result page. Carried in the hash
    // (not the query) so the base64 payload survives verbatim and never hits the server.
    return `${METALBEAR_EXTENSION_URL}#${CONFIG_HASH_PARAM}=${encoded}`;
}

export interface InjectionHint {
    header: string;
    value: string;
}

const HEADER_LINE_PATTERN = /^([A-Za-z0-9_-]+):\s?(.+)$/;
const NON_DOT_REGEX_SYNTAX = /[\\^$*+?()[\]{}|]/;

function generateLowestMatch(pattern: string): string | null {
    try {
        const re = new RandExp(pattern);
        re.max = 0;
        re.randInt = (from) => from;
        return re.gen();
    } catch {
        return null;
    }
}

function parseHeaderLine(line: string): InjectionHint | null {
    const m = HEADER_LINE_PATTERN.exec(line);
    if (!m) {
        return null;
    }
    const header = m[1];
    const value = m[2];
    if (header === undefined || value === undefined) {
        return null;
    }
    return { header, value };
}

export function deriveInjectionHint(
    headerFilter: string | null | undefined
): InjectionHint | null {
    if (!headerFilter) {
        return null;
    }
    const trimmed = headerFilter.trim();
    if (!trimmed) {
        return null;
    }
    if (!NON_DOT_REGEX_SYNTAX.test(trimmed)) {
        return parseHeaderLine(trimmed);
    }
    const generated = generateLowestMatch(trimmed);
    if (!generated) {
        return null;
    }
    return parseHeaderLine(generated);
}

const BAGGAGE_HEADER_NAME = 'baggage';
const BAGGAGE_VALUE_PREFIX = 'mirrord-session=';

export function sessionInjectionPair(session: {
    key: string;
    httpFilter?: OperatorSessionHttpFilter | null;
}): InjectionHint {
    return (
        deriveInjectionHint(session.httpFilter?.headerFilter) ?? {
            header: BAGGAGE_HEADER_NAME,
            value: `${BAGGAGE_VALUE_PREFIX}${session.key}`,
        }
    );
}
