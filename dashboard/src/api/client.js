/**
 * Centralized API client for AutoTune 2.0 Dashboard.
 * Supports strict separation between Demo Mode (local JSON fixtures, zero network calls)
 * and Live Mode (configurable FastAPI base URL & WebSocket endpoint):
 * - In-flight request deduplication (prevents duplicate concurrent calls)
 * - Session-level in-memory cache with configurable TTL (Live Mode only)
 * - Graceful timeout handling and sleeping/unavailable backend classification
 * - Configurable VITE_API_BASE_URL and VITE_WS_URL without exposing secrets
 */

import { demoFixtures } from '../demo';

const DEFAULT_TIMEOUT_MS = 10000;

function normalizeBaseUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

const API_BASE_URL = normalizeBaseUrl(import.meta.env.VITE_API_BASE_URL);
const CONFIGURED_WS_URL = normalizeBaseUrl(import.meta.env.VITE_WS_URL);

// Track active client mode ('demo' | 'live'). Default is 'demo'.
let currentMode = 'demo';

// In-memory-only Bearer token for Live Mode admin actions (never persisted to storage or URLs)
let _adminToken = '';
const _authInvalidatedListeners = new Set();

function notifyAuthInvalidated() {
  for (const listener of _authInvalidatedListeners) {
    try {
      listener();
    } catch (_) {
      // Ignore listener errors
    }
  }
}

// In-memory cache for Live Mode read-only telemetry
const cacheStore = new Map();
// In-flight promise tracker for request deduplication
const inFlightRequests = new Map();

function buildHttpUrl(endpoint) {
  const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return API_BASE_URL ? `${API_BASE_URL}${path}` : path;
}

function classifyBackendState(status, isTimeout, isNetwork) {
  if (status === 401 || status === 403) {
    return 'auth_required';
  }
  if (isTimeout || status === 502 || status === 503 || status === 504) {
    return 'sleeping';
  }
  if (isNetwork || status >= 500 || status === 404) {
    return 'unavailable';
  }
  return 'unavailable';
}

function createApiError(message, details = {}) {
  const err = new Error(message);
  Object.assign(err, details);
  return err;
}

async function request(endpoint, options = {}) {
  const {
    timeout = DEFAULT_TIMEOUT_MS,
    useCache = false,
    cacheTTL = 30000,
    forceRefresh = false,
    mode: _appMode = null,
    requiresAuth = false,
    signal = null,
    headers = {},
    ...fetchOptions
  } = options;

  const fullUrl = buildHttpUrl(endpoint);
  const isGet = !fetchOptions.method || fetchOptions.method.toUpperCase() === 'GET';
  const cacheKey = `${currentMode}:${fullUrl}`;

  // 1. Check in-memory cache if applicable
  if (isGet && useCache && !forceRefresh) {
    const cached = cacheStore.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < cacheTTL)) {
      return cached.data;
    }
  }

  // 2. Check in-flight promise deduplication
  if (isGet && !forceRefresh && inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  // 3. Set up AbortController with timeout and parent signal bridging
  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);

  if (signal) {
    if (signal.aborted) {
      clearTimeout(timeoutId);
      controller.abort();
    } else {
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }

  const executeFetch = async () => {
    try {
      const requestHeaders = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        ...headers
      };
      if (requiresAuth && currentMode === 'live' && _adminToken && !requestHeaders.Authorization && !requestHeaders.authorization) {
        requestHeaders.Authorization = `Bearer ${_adminToken}`;
      }

      const res = await fetch(fullUrl, {
        ...fetchOptions,
        headers: requestHeaders,
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        let errorDetail = `HTTP ${res.status}: ${res.statusText}`;
        try {
          const errJson = await res.json();
          if (errJson.detail) errorDetail = errJson.detail;
          else if (errJson.message) errorDetail = errJson.message;
        } catch (_) {
          // Fallback to HTTP text
        }
        if (res.status === 401 && requiresAuth) {
          if (_adminToken) {
            _adminToken = '';
            notifyAuthInvalidated();
            errorDetail = `${errorDetail} Invalid or expired Admin Bearer token was cleared; please re-enter a valid token in System Settings.`;
          } else {
            errorDetail = `${errorDetail} Set an Admin Bearer token in System Settings to run Live Mode administrative actions.`;
          }
        }
        throw createApiError(errorDetail, {
          status: res.status,
          backendState: classifyBackendState(res.status, false, false)
        });
      }

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw createApiError(`Expected JSON response from ${endpoint}, received ${contentType || 'non-JSON'}`, {
          status: res.status,
          backendState: 'unavailable'
        });
      }

      const data = await res.json();

      // Store in memory cache if enabled
      if (isGet && useCache) {
        cacheStore.set(cacheKey, { data, timestamp: Date.now() });
      }

      return data;
    } catch (err) {
      clearTimeout(timeoutId);
      if (err.name === 'AbortError') {
        if (timedOut) {
          throw createApiError(`Backend timed out after ${timeout}ms (may be waking from sleep): ${endpoint}`, {
            isTimeout: true,
            backendState: 'sleeping'
          });
        }
        throw createApiError(`Request aborted: ${endpoint}`, { isAborted: true });
      }
      if (!err.backendState) {
        throw createApiError(err.message || `Cannot reach backend at ${fullUrl}`, {
          isNetworkError: true,
          backendState: 'unavailable'
        });
      }
      throw err;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  };

  const fetchPromise = executeFetch();
  if (isGet) {
    inFlightRequests.set(cacheKey, fetchPromise);
  }

  return fetchPromise;
}

function assertLiveMode(actionName) {
  if (currentMode === 'demo') {
    throw createApiError(`${actionName} is disabled in Demo Mode. Switch to Live Mode with a running backend.`, {
      isDemoBlocked: true
    });
  }
}

export const api = {
  // Mode Management
  setMode: (mode) => {
    const normalized = mode === 'live' ? 'live' : 'demo';
    if (currentMode !== normalized) {
      currentMode = normalized;
      cacheStore.clear();
    }
  },
  getMode: () => currentMode,

  // Session-only admin Bearer token management (strictly in-memory, Live Mode only)
  setAdminToken: (token) => {
    _adminToken = typeof token === 'string' ? token.trim() : '';
  },
  hasAdminToken: () => Boolean(_adminToken),
  clearAdminToken: () => {
    _adminToken = '';
  },
  onAuthInvalidated: (listener) => {
    if (typeof listener !== 'function') return () => {};
    _authInvalidatedListeners.add(listener);
    return () => _authInvalidatedListeners.delete(listener);
  },

  getConnectionInfo: () => ({
    apiBaseUrl: API_BASE_URL || '(same-origin)',
    wsUrl: api.getWebSocketUrl(),
    isCrossOrigin: Boolean(API_BASE_URL)
  }),

  // 1. System & Model Health
  getHealth: (opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getHealth());
    return request('/health/status', { useCache: true, cacheTTL: 15000, timeout: 6000, ...opts });
  },

  // 2. Overview Metrics Summary
  getOverviewSummary: (opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getOverviewSummary());
    return request('/overview/summary', { useCache: true, cacheTTL: 30000, ...opts });
  },

  // 3. Iteration History
  getIterations: (experimentId = null, opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getIterations(experimentId));
    const query = experimentId ? `?experiment_id=${encodeURIComponent(experimentId)}` : '';
    return request(`/iterations${query}`, { useCache: true, cacheTTL: 10000, ...opts });
  },

  // 3b. Experiment Study Summaries
  getExperiments: (opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getExperiments());
    return request('/experiments', { useCache: true, cacheTTL: 20000, ...opts });
  },

  // 4. Best Active Configuration
  getBestConfig: (experimentId = null, opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getBestConfig());
    const query = experimentId ? `?experiment_id=${encodeURIComponent(experimentId)}` : '';
    return request(`/best${query}`, { useCache: true, cacheTTL: 15000, ...opts });
  },

  // 5. Holdout Evaluation Score (Live Mode on-demand only)
  getHoldoutScore: (opts = {}) => {
    assertLiveMode('Blind holdout re-evaluation');
    return request('/holdout_score', { timeout: 30000, requiresAuth: true, ...opts });
  },

  // 6. Registered Applications & Adapters
  getAdapters: (opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getAdapters());
    return request('/integrations/adapters', { useCache: true, cacheTTL: 60000, ...opts });
  },

  // 6b. Single Adapter Detail (manifest + current config + health)
  getAdapterDetail: (adapterId, opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getAdapterDetail(adapterId));
    return request(`/integrations/adapters/${encodeURIComponent(adapterId)}`, { useCache: true, cacheTTL: 30000, ...opts });
  },

  // 7. Connect Remote RAG Endpoint (Live Mode mutation only)
  connectAdapter: (payload, opts = {}) => {
    assertLiveMode('Connecting a remote adapter');
    return request('/integrations/connect', {
      method: 'POST',
      body: JSON.stringify(payload),
      requiresAuth: true,
      ...opts
    });
  },

  // 8. Start Optimization Run (Live Mode mutation only)
  startRun: (payload, opts = {}) => {
    assertLiveMode('Launching an optimization run');
    return request('/run', {
      method: 'POST',
      body: JSON.stringify(payload),
      requiresAuth: true,
      ...opts
    });
  },

  // 9. Per-question Granular Evaluations
  getTrialEvaluations: (trialId, opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.getTrialEvaluations(trialId));
    return request(`/trials/${encodeURIComponent(trialId)}/evaluations`, { useCache: true, cacheTTL: 60000, ...opts });
  },

  // 10. Promotion Qualification Gate (Simulated preview in Demo Mode, live check in Live Mode)
  evaluatePromotion: (payload, opts = {}) => {
    const mode = opts.mode || currentMode;
    if (mode === 'demo') return Promise.resolve(demoFixtures.evaluatePromotionPreview());
    return request('/promotion/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeout: 30000,
      requiresAuth: true,
      ...opts
    });
  },

  // 11. Explicit Promotion Action (Live Mode mutation only)
  promoteConfig: (payload, opts = {}) => {
    assertLiveMode('Promoting candidate configuration');
    return request('/promotion/promote', {
      method: 'POST',
      body: JSON.stringify(payload),
      requiresAuth: true,
      ...opts
    });
  },

  // 11b. Download Report URL or Demo Blob
  downloadReport: (runId = 'current') => {
    if (currentMode === 'demo') {
      const md = demoFixtures.generateSampleReportMarkdown();
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `autotune_demo_report_${new Date().toISOString().slice(0, 10)}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return;
    }
    window.location.href = buildHttpUrl(`/report/${encodeURIComponent(runId)}`);
  },

  // 12. WebSocket URL Helper
  getWebSocketUrl: () => {
    if (CONFIGURED_WS_URL) {
      return CONFIGURED_WS_URL.endsWith('/ws') ? CONFIGURED_WS_URL : `${CONFIGURED_WS_URL}/ws`;
    }
    if (API_BASE_URL) {
      const wsBase = API_BASE_URL.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
      return `${wsBase}/ws`;
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    if (host.includes('5173')) {
      return 'ws://localhost:8000/ws';
    }
    return `${protocol}//${host}/ws`;
  },

  // 13. Preload telemetry (Strictly a no-op in Demo Mode so zero backend requests run)
  preloadTelemetry: async () => {
    if (currentMode === 'demo') return;
    try {
      await Promise.allSettled([
        api.getOverviewSummary({ timeout: 5000 }),
        api.getAdapters({ timeout: 5000 })
      ]);
    } catch (_) {
      // Non-fatal pre-warming
    }
  },

  // 14. Cache invalidation helper
  invalidateCache: (endpointPrefix = null) => {
    if (!endpointPrefix) {
      cacheStore.clear();
      return;
    }
    for (const key of cacheStore.keys()) {
      if (key.includes(endpointPrefix)) {
        cacheStore.delete(key);
      }
    }
  }
};
