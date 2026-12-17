import React, { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  Sliders, Cpu, Terminal, Database, RefreshCw, AlertTriangle, Radio
} from 'lucide-react';
import Navbar from './components/Navbar';
import LandingPage from './components/LandingPage';
import NotFoundView from './views/NotFoundView';
import StatusBadge from './components/common/StatusBadge';
import MetricCard from './components/common/MetricCard';
import ErrorBoundary from './components/common/ErrorBoundary';
import ConsoleSkeleton from './components/common/ConsoleSkeleton';
import { api } from './api/client';
import { demoFixtures } from './demo';

// Lazy-load heavy console views (keeps Landing Page bundle free of Recharts & console views)
const Sidebar = lazy(() => import('./components/layout/Sidebar'));
const Header = lazy(() => import('./components/layout/Header'));
const OverviewView = lazy(() => import('./views/OverviewView'));
const TrialWorkspaceView = lazy(() => import('./views/TrialWorkspaceView'));
const LiveMonitor = lazy(() => import('./components/monitor/LiveMonitor'));
const ExperimentWizard = lazy(() => import('./components/experiment/ExperimentWizard'));
const ApplicationsView = lazy(() => import('./views/ApplicationsView'));
const PromotionsView = lazy(() => import('./views/PromotionsView'));
const EvaluationAnalyticsView = lazy(() => import('./views/EvaluationAnalyticsView'));

const VALID_CONSOLE_PAGES = [
  'overview',
  'applications',
  'evaluations',
  'experiments',
  'trials',
  'optimization',
  'promotions',
  'settings'
];

const PAGE_ALIASES = {
  '': 'overview',
  'diff': 'promotions',
  'history': 'trials',
  'monitor': 'experiments'
};

function parseRoute(pathname) {
  const clean = pathname ? pathname.replace(/\/+$/, '') : '';
  if (clean === '' || clean === '/') {
    return { view: 'home', page: 'overview' };
  }

  if (clean === '/console' || clean.startsWith('/console/')) {
    const rawSub = clean.replace(/^\/console\/?/, '').split('/')[0] || 'overview';
    const resolvedPage = PAGE_ALIASES[rawSub] || rawSub;
    if (VALID_CONSOLE_PAGES.includes(resolvedPage)) {
      return { view: 'console', page: resolvedPage };
    }
    return { view: 'not-found', page: '404' };
  }

  return { view: 'not-found', page: '404' };
}

function normalizeAdapters(val) {
  if (Array.isArray(val)) return val;
  if (Array.isArray(val?.adapters)) return val.adapters;
  return Object.entries(val || {}).map(([id, meta]) => ({
    adapter_id: id,
    name: meta.application || id,
    ...meta
  }));
}

function getInitialDataMode() {
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('mode') === 'live' ? 'live' : 'demo';
  } catch (_) {
    return 'demo';
  }
}

export default function App() {
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);

  // Mode & Backend Connectivity States (Default: Demo Mode)
  const [dataMode, setDataMode] = useState(() => {
    const initial = getInitialDataMode();
    api.setMode(initial);
    return initial;
  });
  const [backendStatus, setBackendStatus] = useState(() => (getInitialDataMode() === 'live' ? 'connecting' : 'idle'));
  const [fallbackNotice, setFallbackNotice] = useState(null);

  // Core Data States (Initialized synchronously with demo fixtures when in Demo Mode)
  const [summary, setSummary] = useState(() => (getInitialDataMode() === 'demo' ? demoFixtures.getOverviewSummary() : null));
  const [health, setHealth] = useState(() => (getInitialDataMode() === 'demo' ? demoFixtures.getHealth() : null));
  const [iterations, setIterations] = useState(() => (getInitialDataMode() === 'demo' ? demoFixtures.getIterations() : []));
  const [bestConfig, setBestConfig] = useState(() => (getInitialDataMode() === 'demo' ? demoFixtures.getBestConfig() : null));
  const [holdoutScore, setHoldoutScore] = useState(() => (getInitialDataMode() === 'demo' ? demoFixtures.getBestConfig().holdout_score : null));
  const [adapters, setAdapters] = useState(() => (getInitialDataMode() === 'demo' ? normalizeAdapters(demoFixtures.getAdapters()) : []));
  const [status, setStatus] = useState('idle');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState(null);

  // WebSocket Resiliency & Live Telemetry States
  const [wsStatus, setWsStatus] = useState('disconnected');
  const [lastEventTime, setLastEventTime] = useState(null);
  const [activeExperimentId, setActiveExperimentId] = useState(null);

  // Trials / Experiment Controls
  const [runCount, setRunCount] = useState(15);
  const [isWizardOpen, setIsWizardOpen] = useState(false);

  // Live Mode In-Memory Admin Token State (never persisted to storage)
  const [adminTokenInput, setAdminTokenInput] = useState('');
  const [hasAdminToken, setHasAdminToken] = useState(() => api.hasAdminToken());

  useEffect(() => {
    return api.onAuthInvalidated(() => {
      setHasAdminToken(false);
      setAdminTokenInput('');
    });
  }, []);

  const wsRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const pingIntervalRef = useRef(null);
  const isUnmountedRef = useRef(false);
  const reconnectDelayRef = useRef(1000);
  const prevRunStatusRef = useRef('idle');
  const liveFetchControllerRef = useRef(null);
  const dataModeRef = useRef(dataMode);
  dataModeRef.current = dataMode;

  const disconnectWebSocket = useCallback(() => {
    if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
    if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch (_) { }
      wsRef.current = null;
    }
    setWsStatus('disconnected');
  }, []);

  // Load isolated Demo Mode dataset synchronously (zero API requests, zero data mixing)
  const activateDemoDataset = useCallback((notice = null) => {
    if (liveFetchControllerRef.current) {
      liveFetchControllerRef.current.abort();
      liveFetchControllerRef.current = null;
    }
    disconnectWebSocket();
    api.clearAdminToken();
    setHasAdminToken(false);
    setAdminTokenInput('');
    api.setMode('demo');
    const demoBest = demoFixtures.getBestConfig();
    setDataMode('demo');
    setSummary(demoFixtures.getOverviewSummary());
    setHealth(demoFixtures.getHealth());
    setIterations(demoFixtures.getIterations());
    setBestConfig(demoBest);
    setHoldoutScore(demoBest.holdout_score ?? null);
    setAdapters(normalizeAdapters(demoFixtures.getAdapters()));
    setStatus('idle');
    setLoading(false);
    setErrorMsg(null);
    setActiveExperimentId('exp_demo_hybrid_v2');
    setFallbackNotice(notice);
  }, [disconnectWebSocket]);

  // Fetch Live Mode data asynchronously without blocking UI or mixing Demo data
  const fetchLiveConsoleData = useCallback(async (force = false) => {
    if (dataModeRef.current !== 'live') return;

    if (liveFetchControllerRef.current) {
      liveFetchControllerRef.current.abort();
    }
    const controller = new AbortController();
    liveFetchControllerRef.current = controller;

    setLoading(true);
    setErrorMsg(null);
    setBackendStatus((prev) => (prev === 'online' ? 'online' : 'connecting'));

    let anyCoreSuccess = false;
    let detectedFailureState = null;

    const handleSliceError = (err) => {
      if (err?.isAborted || controller.signal.aborted) return;
      if (err?.backendState === 'sleeping') {
        detectedFailureState = 'sleeping';
      } else if (!detectedFailureState) {
        detectedFailureState = err?.backendState || 'unavailable';
      }
    };

    const opts = { mode: 'live', forceRefresh: force, signal: controller.signal };

    // Fire all slices in parallel and update UI incrementally as each arrives
    const summaryP = api.getOverviewSummary(opts).then((val) => {
      if (dataModeRef.current !== 'live' || controller.signal.aborted) return;
      anyCoreSuccess = true;
      setSummary(val);
      setBackendStatus('online');
      setLoading(false);
    }).catch(handleSliceError);

    const itersP = api.getIterations(null, opts).then((val) => {
      if (dataModeRef.current !== 'live' || controller.signal.aborted) return;
      anyCoreSuccess = true;
      setIterations(Array.isArray(val) ? val : []);
      setBackendStatus('online');
      setLoading(false);
    }).catch(handleSliceError);

    const bestP = api.getBestConfig(null, opts).then((val) => {
      if (dataModeRef.current !== 'live' || controller.signal.aborted) return;
      anyCoreSuccess = true;
      setBestConfig(val);
      setBackendStatus('online');
    }).catch(handleSliceError);

    const adaptersP = api.getAdapters(opts).then((val) => {
      if (dataModeRef.current !== 'live' || controller.signal.aborted) return;
      anyCoreSuccess = true;
      setAdapters(normalizeAdapters(val));
      setBackendStatus('online');
    }).catch(handleSliceError);

    // Health check runs completely decoupled so slow/offline Ollama never blocks metrics
    const healthP = api.getHealth(opts).then((val) => {
      if (dataModeRef.current !== 'live' || controller.signal.aborted) return;
      anyCoreSuccess = true;
      setHealth(val);
      setBackendStatus('online');
    }).catch(handleSliceError);

    await Promise.allSettled([summaryP, itersP, bestP, adaptersP, healthP]);

    if (controller.signal.aborted || dataModeRef.current !== 'live') return;

    setLoading(false);

    if (!anyCoreSuccess) {
      const failState = detectedFailureState || 'unavailable';
      setBackendStatus(failState);
      const reasonText = failState === 'sleeping'
        ? 'Live backend appears to be waking up or timed out (Render cold start). Fell back cleanly to Demo Mode.'
        : 'Live backend could not be reached. Fell back cleanly to Demo Mode.';
      activateDemoDataset({
        state: failState,
        message: reasonText
      });
    }
  }, [activateDemoDataset]);

  // Explicit Mode Switcher
  const handleSelectMode = useCallback((nextMode) => {
    if (nextMode === 'demo') {
      setBackendStatus('idle');
      activateDemoDataset(null);
      return;
    }

    // Switching to Live Mode: clear demo data immediately so datasets are never mixed
    api.setMode('live');
    setDataMode('live');
    setLoading(true);
    setFallbackNotice(null);
    setBackendStatus('connecting');
    setSummary(null);
    setHealth(null);
    setIterations([]);
    setBestConfig(null);
    setHoldoutScore(null);
    setAdapters([]);
    setActiveExperimentId(null);
    setStatus('idle');
    setErrorMsg(null);
  }, [activateDemoDataset]);

  // Synchronize browser history and route state
  const navigate = useCallback((toPath) => {
    if (window.location.pathname !== toPath) {
      window.history.pushState({}, '', toPath);
    }
    setRoute(parseRoute(toPath));
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Preload console JS chunk during browser idle time on Home (zero backend calls in Demo Mode)
  useEffect(() => {
    if (route.view === 'home') {
      const schedulePreload = window.requestIdleCallback || ((cb) => setTimeout(cb, 1200));
      const cancelPreload = window.cancelIdleCallback || clearTimeout;
      const handle = schedulePreload(() => {
        import('./views/OverviewView').catch(() => {});
        if (dataMode === 'live') {
          api.preloadTelemetry();
        }
      });
      return () => cancelPreload(handle);
    }
  }, [route.view, dataMode]);

  // Re-fetch overview & health cleanly on live iteration events
  const refreshLiveTelemetry = useCallback(async () => {
    if (dataModeRef.current !== 'live') return;
    try {
      const [h, s] = await Promise.allSettled([
        api.getHealth({ mode: 'live', forceRefresh: true }),
        api.getOverviewSummary({ mode: 'live', forceRefresh: true })
      ]);
      if (dataModeRef.current !== 'live') return;
      if (h.status === 'fulfilled') setHealth(h.value);
      if (s.status === 'fulfilled') setSummary(s.value);
    } catch (e) {
      console.error('Error refreshing telemetry:', e);
    }
  }, []);

  // Resilient WebSocket Connection Manager (Strictly Live Mode + Console)
  const connectWs = useCallback(() => {
    if (isUnmountedRef.current || route.view !== 'console' || dataModeRef.current !== 'live') return;

    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const wsUrl = api.getWebSocketUrl();
    setWsStatus('connecting');

    try {
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (isUnmountedRef.current || dataModeRef.current !== 'live') return;
        setWsStatus('connected');
        reconnectDelayRef.current = 1000;

        if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
        pingIntervalRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send('ping');
            } catch (_) { }
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        if (isUnmountedRef.current || dataModeRef.current !== 'live') return;
        setWsStatus('connected');
        setLastEventTime(new Date().toLocaleTimeString());

        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'status') {
            const prev = prevRunStatusRef.current;
            prevRunStatusRef.current = msg.data;
            setStatus(msg.data);
            // Only re-fetch when transitioning from running -> idle (prevents duplicate handshake fetch)
            if (prev === 'running' && msg.data === 'idle') {
              fetchLiveConsoleData(true);
            }
          } else if (msg.type === 'iteration') {
            const iterData = msg.data;
            if (iterData.experiment_id) {
              setActiveExperimentId(iterData.experiment_id);
            }

            setIterations((prev) => {
              if (prev.some(item => item.iteration_number === iterData.iteration_number)) {
                return prev;
              }
              return [iterData, ...prev];
            });

            refreshLiveTelemetry();

            if (iterData.accepted) {
              api.getBestConfig(null, { mode: 'live', forceRefresh: true }).then((val) => {
                if (dataModeRef.current === 'live') setBestConfig(val);
              }).catch(console.error);
            }
          } else if (msg.type === 'error') {
            setErrorMsg(typeof msg.data === 'string' ? msg.data : 'Optimization task error');
          }
        } catch (err) {
          console.error('Error processing websocket message:', err);
        }
      };

      ws.onclose = () => {
        if (pingIntervalRef.current) clearInterval(pingIntervalRef.current);
        if (isUnmountedRef.current || route.view !== 'console' || dataModeRef.current !== 'live') return;

        setWsStatus('reconnecting');
        if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = setTimeout(() => {
          reconnectDelayRef.current = Math.min(10000, reconnectDelayRef.current * 1.5);
          connectWs();
        }, reconnectDelayRef.current);
      };

      ws.onerror = () => {
        // onclose will handle reconnection
      };
    } catch (e) {
      setWsStatus('disconnected');
    }
  }, [route.view, fetchLiveConsoleData, refreshLiveTelemetry]);

  // Manage Console Lifecycle: Only contact backend / open WebSocket in Live Mode inside Console
  useEffect(() => {
    isUnmountedRef.current = false;

    if (route.view === 'console' && dataMode === 'live') {
      fetchLiveConsoleData();
      connectWs();
    } else {
      disconnectWebSocket();
    }

    return () => {
      isUnmountedRef.current = true;
      if (liveFetchControllerRef.current) {
        liveFetchControllerRef.current.abort();
      }
      disconnectWebSocket();
    };
  }, [route.view, dataMode, connectWs, fetchLiveConsoleData, disconnectWebSocket]);

  // Run the optimizer (Strictly blocked in Demo Mode)
  const handleStartRun = async (customPayload = null) => {
    if (dataMode === 'demo') {
      const demoErr = new Error('Optimization execution is disabled in Demo Mode. Switch to Live Mode to run against a backend.');
      setErrorMsg(demoErr.message);
      throw demoErr;
    }

    setErrorMsg(null);
    try {
      const payload = customPayload || { iterations: runCount };
      if (payload.experiment_id) {
        setActiveExperimentId(payload.experiment_id);
      }
      if (payload.iterations) {
        setRunCount(payload.iterations);
      }

      const data = await api.startRun(payload);
      if (data.status === 'error') {
        setErrorMsg(data.message);
        throw new Error(data.message);
      } else {
        prevRunStatusRef.current = 'running';
        setStatus('running');
      }
    } catch (err) {
      const msg = err.message || 'Failed to trigger optimization run. Is backend online?';
      setErrorMsg(msg);
      throw err;
    }
  };

  // Active target app name
  const activeAppName = adapters.length > 0
    ? (adapters[0].application || adapters[0].name || adapters[0].adapter_id)
    : (dataMode === 'demo' ? 'demo-finance-rag (simulated)' : 'Finance RAG (Internal)');

  const isDemo = dataMode === 'demo';
  const connInfo = api.getConnectionInfo();

  // ROUTE 1: PUBLIC HOME / LANDING PAGE (Instant render, zero backend calls)
  if (route.view === 'home') {
    return (
      <div className="app-root mode-landing">
        <Navbar
          currentPath="/"
          onNavigate={navigate}
          status={status}
          dataMode={dataMode}
          backendStatus={backendStatus}
          onSelectMode={handleSelectMode}
        />
        <LandingPage onNavigate={navigate} />
      </div>
    );
  }

  // ROUTE 2: NOT FOUND (404 Page)
  if (route.view === 'not-found') {
    return (
      <div className="app-root mode-landing">
        <Navbar
          currentPath={window.location.pathname}
          onNavigate={navigate}
          status={status}
          dataMode={dataMode}
          backendStatus={backendStatus}
          onSelectMode={handleSelectMode}
        />
        <NotFoundView onNavigate={navigate} />
      </div>
    );
  }

  // ROUTE 3: CONSOLE / DEVELOPER WORKSPACE (/console)
  return (
    <div className="dev-workspace">
      {/* Universal Sidebar */}
      <Suspense fallback={<div style={{ width: isSidebarCollapsed ? '58px' : '220px', background: 'var(--color-paper-3)', borderRight: 'var(--rule-hair) solid var(--color-rule)', flexShrink: 0 }} />}>
        <Sidebar
          activePage={route.page}
          setActivePage={(pageId) => navigate(`/console/${pageId}`)}
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
        />
      </Suspense>

      <div className="dev-main">
        {/* Universal Top Header */}
        <Suspense fallback={<div style={{ height: '56px', background: 'var(--color-paper-3)', borderBottom: 'var(--rule-hair) solid var(--color-rule)', flexShrink: 0 }} />}>
          <Header
            health={health}
            activeApp={activeAppName}
            activePage={route.page}
            onDownloadReport={() => api.downloadReport('current')}
            wsStatus={wsStatus}
            runStatus={status}
            onNavigateHome={() => navigate('/')}
            onToggleSidebar={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
            isSidebarCollapsed={isSidebarCollapsed}
            dataMode={dataMode}
            backendStatus={backendStatus}
            onSelectMode={handleSelectMode}
          />
        </Suspense>

        {/* Clear Non-Blocking Demo / Live Mode Status Banner */}
        {isDemo ? (
          <div className={`console-mode-banner ${fallbackNotice ? 'is-fallback' : 'is-demo'}`} role="status">
            <div className="mode-banner-left">
              {fallbackNotice ? (
                <AlertTriangle size={14} style={{ color: 'var(--color-accent)', flexShrink: 0 }} />
              ) : (
                <Database size={14} style={{ color: 'var(--color-cool)', flexShrink: 0 }} />
              )}
              <span>
                {fallbackNotice ? (
                  <>
                    <strong>Live backend {fallbackNotice.state}:</strong> {fallbackNotice.message}
                  </>
                ) : (
                  <>
                    <strong>Demo Mode (Simulated Data):</strong> Exploring local sample fixtures immediately without a backend. Live mutations and optimization runs are disabled.
                  </>
                )}
              </span>
            </div>
            <div className="mode-banner-actions">
              <button
                type="button"
                className="mode-banner-btn"
                onClick={() => handleSelectMode('live')}
              >
                <Radio size={12} />
                <span>{fallbackNotice ? 'Retry Live Mode' : 'Switch to Live Mode'}</span>
              </button>
            </div>
          </div>
        ) : backendStatus !== 'online' ? (
          <div className="console-mode-banner is-connecting" role="status">
            <div className="mode-banner-left">
              <RefreshCw size={14} className={backendStatus === 'connecting' ? 'animate-spin' : ''} style={{ color: 'var(--color-cool)', flexShrink: 0 }} />
              <span>
                <strong>Live Mode ({backendStatus}):</strong>{' '}
                {backendStatus === 'connecting'
                  ? `Connecting asynchronously to ${connInfo.apiBaseUrl}… (Render Free instances may take 30–60s to wake from sleep)`
                  : 'Unable to reach live backend endpoint.'}
              </span>
            </div>
            <div className="mode-banner-actions">
              <button
                type="button"
                className="mode-banner-btn"
                onClick={() => fetchLiveConsoleData(true)}
              >
                <RefreshCw size={12} />
                <span>Retry</span>
              </button>
              <button
                type="button"
                className="mode-banner-btn secondary"
                onClick={() => handleSelectMode('demo')}
              >
                <Database size={12} />
                <span>Use Demo Mode</span>
              </button>
            </div>
          </div>
        ) : null}

        {/* Dynamic Page Content with Progressive Loading & Lazy Views */}
        <div className="dev-content-scroll">
          <ErrorBoundary key={`${dataMode}-${route.page}`} onReset={() => navigate('/console/overview')}>
            <Suspense fallback={<ConsoleSkeleton />}>
              {route.page === 'overview' && (
                <OverviewView
                  summary={summary}
                  health={health}
                  iterations={iterations}
                  loading={!isDemo && loading && !summary && iterations.length === 0}
                  error={errorMsg}
                  onRefresh={isDemo ? null : () => fetchLiveConsoleData(true)}
                  onNavigate={(pageId) => navigate(`/console/${pageId}`)}
                  isDemoMode={isDemo}
                />
              )}

              {route.page === 'experiments' && (
                <LiveMonitor
                  status={status}
                  wsStatus={isDemo ? 'simulated' : wsStatus}
                  lastEventTime={lastEventTime}
                  activeExperimentId={activeExperimentId}
                  trialBudget={isDemo ? 6 : runCount}
                  iterations={iterations}
                  bestConfig={bestConfig}
                  holdoutScore={holdoutScore}
                  errorMsg={errorMsg}
                  onOpenWizard={() => setIsWizardOpen(true)}
                  activeAppName={activeAppName}
                  isDemoMode={isDemo}
                  loading={!isDemo && loading && iterations.length === 0}
                />
              )}

              {route.page === 'trials' && (
                <TrialWorkspaceView
                  iterations={iterations}
                  bestConfig={bestConfig}
                  holdoutScore={holdoutScore}
                  status={status}
                  runCount={runCount}
                  setRunCount={setRunCount}
                  onStartRun={handleStartRun}
                  errorMsg={errorMsg}
                  onDownloadReport={() => api.downloadReport('current')}
                  adapters={adapters}
                  isDemoMode={isDemo}
                  dataMode={dataMode}
                  loading={!isDemo && loading && iterations.length === 0}
                />
              )}

              {route.page === 'applications' && (
                <ApplicationsView
                  adapters={adapters}
                  onRefresh={isDemo ? null : () => fetchLiveConsoleData(true)}
                  isDemoMode={isDemo}
                  dataMode={dataMode}
                />
              )}

              {route.page === 'evaluations' && (
                <EvaluationAnalyticsView
                  iterations={iterations}
                  holdoutScore={holdoutScore}
                  bestConfig={bestConfig}
                  onDownloadReport={() => api.downloadReport('current')}
                  isDemoMode={isDemo}
                  loading={!isDemo && loading && iterations.length === 0}
                />
              )}

              {route.page === 'optimization' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-md)' }}>
                  <div>
                    <h1 style={{ fontSize: 'var(--text-lg)', fontWeight: 600, color: 'var(--color-ink)', margin: 0 }}>
                      Hybrid Optimization Architecture
                    </h1>
                    <p style={{ fontSize: 'var(--text-xs)', color: 'var(--color-muted)', margin: 'var(--space-2xs) 0 0 0' }}>
                      Optuna TPE Bayesian exploration coupled with diagnostic failure analysis{isDemo ? ' (Demo Mode overview)' : ''}.
                    </p>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 'var(--space-sm)' }}>
                    <MetricCard title="Bayesian Engine" value="Optuna TPE" subtitle="Persistent study storage" icon={Sliders} color="var(--color-accent)" />
                    <MetricCard title="Diagnostician" value="Optimization Engine" subtitle="Diagnostic failure reasoning" icon={Cpu} color="var(--color-cool)" />
                    <MetricCard title="Generator" value="Response Engine" subtitle="Target RAG response generator" icon={Terminal} color="var(--color-cool)" />
                  </div>
                </div>
              )}

              {route.page === 'promotions' && (
                <PromotionsView
                  bestConfig={bestConfig}
                  holdoutScore={holdoutScore}
                  adapters={adapters}
                  iterations={iterations}
                  onRefresh={isDemo ? null : () => fetchLiveConsoleData(true)}
                  isDemoMode={isDemo}
                  loading={!isDemo && loading && !bestConfig}
                />
              )}

              {route.page === 'settings' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-md)' }}>
                  <div>
                    <h1 style={{ fontSize: 'var(--text-lg)', fontWeight: 600, color: 'var(--color-ink)', margin: 0 }}>
                      System Settings &amp; Connectivity
                    </h1>
                    <p style={{ fontSize: 'var(--text-xs)', color: 'var(--color-muted)', margin: 'var(--space-2xs) 0 0 0' }}>
                      Active data mode, configured API endpoint, and inference provider telemetry.
                    </p>
                  </div>

                  <div className="console-panel" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Active data mode:</span>
                      <StatusBadge status={isDemo ? 'degraded' : 'healthy'} label={isDemo ? 'Demo Mode (Simulated Fixtures)' : `Live Mode (${backendStatus})`} />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Configured API base URL:</span>
                      <span style={{ fontFamily: 'var(--font-outlier)', color: 'var(--color-ink)', fontSize: 'var(--text-xs)' }}>
                        {connInfo.apiBaseUrl}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Inference provider:</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)' }}>
                        <span style={{ fontFamily: 'var(--font-outlier)', color: 'var(--color-ink)', fontSize: 'var(--text-xs)' }}>
                          {health?.inference_url || 'Configured endpoint (http://localhost:11434)'}
                        </span>
                        <StatusBadge
                          status={isDemo ? 'idle' : (health?.ollama_available ? 'healthy' : 'degraded')}
                          label={isDemo ? 'Simulated' : (health?.ollama_available ? 'Connected' : 'Unreachable')}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Optimization engine:</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)' }}>
                        <span style={{ fontFamily: 'var(--font-outlier)', color: 'var(--color-accent)', fontSize: 'var(--text-xs)' }}>
                          {health?.optimizer?.model || (typeof health?.optimizer === 'string' ? health.optimizer : 'Not configured')}
                        </span>
                        <StatusBadge
                          status={health?.optimizer?.ready ? 'healthy' : 'degraded'}
                          label={health?.optimizer?.ready ? (isDemo ? 'Simulated' : 'Ready') : 'Not Loaded'}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Response generation engine:</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)' }}>
                        <span style={{ fontFamily: 'var(--font-outlier)', color: 'var(--color-cool)', fontSize: 'var(--text-xs)' }}>
                          {health?.generator?.model || (typeof health?.generator === 'string' ? health.generator : 'Not configured')}
                        </span>
                        <StatusBadge
                          status={health?.generator?.ready ? 'healthy' : 'degraded'}
                          label={health?.generator?.ready ? (isDemo ? 'Simulated' : 'Ready') : 'Not Loaded'}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Backend service:</span>
                      <StatusBadge
                        status={isDemo ? 'idle' : (health?.status === 'healthy' ? 'healthy' : (health?.status === 'degraded' ? 'degraded' : 'unhealthy'))}
                        label={isDemo ? 'Disconnected (Demo Mode)' : (health?.status || backendStatus || 'Unknown')}
                      />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--space-2xs) 0', borderBottom: isDemo ? 'none' : 'var(--rule-hair) solid var(--color-rule)' }}>
                      <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Admin API authorization:</span>
                      <StatusBadge
                        status={isDemo ? 'idle' : (health?.admin_configured ? 'healthy' : 'degraded')}
                        label={
                          isDemo
                            ? 'Not Used (Demo Mode)'
                            : health?.admin_configured
                              ? 'Bearer Token Enforced'
                              : (health?.auth_required ? 'Auth Required (Token Unset on Server)' : 'Auth Bypassed (Local Dev)')
                        }
                      />
                    </div>
                    {!isDemo && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-xs)', paddingTop: 'var(--space-xs)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--space-sm)', flexWrap: 'wrap' }}>
                          <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-xs)' }}>Live session Bearer token:</span>
                          <StatusBadge
                            status={hasAdminToken ? 'healthy' : 'idle'}
                            label={hasAdminToken ? 'Loaded in memory' : 'Not set (read-only)'}
                          />
                        </div>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            api.setAdminToken(adminTokenInput);
                            setHasAdminToken(api.hasAdminToken());
                            setAdminTokenInput('');
                          }}
                          style={{ display: 'flex', gap: 'var(--space-xs)', flexWrap: 'wrap', alignItems: 'center' }}
                        >
                          <input
                            type="password"
                            autoComplete="new-password"
                            value={adminTokenInput}
                            onChange={(e) => setAdminTokenInput(e.target.value)}
                            placeholder="Paste AUTOTUNE_ADMIN_TOKEN for this session"
                            aria-label="Live Mode Admin Bearer Token"
                            style={{
                              flex: '1 1 240px',
                              padding: '6px 10px',
                              fontSize: 'var(--text-xs)',
                              fontFamily: 'var(--font-outlier)',
                              background: 'var(--color-surface)',
                              color: 'var(--color-ink)',
                              border: 'var(--rule-hair) solid var(--color-rule)',
                              borderRadius: 'var(--radius-sm)'
                            }}
                          />
                          <button type="submit" className="btn-primary" style={{ padding: '6px 12px', fontSize: 'var(--text-xs)' }}>
                            Set Token
                          </button>
                          {hasAdminToken && (
                            <button
                              type="button"
                              className="btn-secondary"
                              style={{ padding: '6px 12px', fontSize: 'var(--text-xs)' }}
                              onClick={() => {
                                api.clearAdminToken();
                                setHasAdminToken(false);
                                setAdminTokenInput('');
                              }}
                            >
                              Clear
                            </button>
                          )}
                        </form>
                        <p style={{ margin: 0, fontSize: 'var(--text-2xs)', color: 'var(--color-muted)' }}>
                          Kept strictly in JavaScript memory for administrative Live Mode calls (/run, /integrations/connect, /promotion/*, /holdout_score). Cleared on tab refresh and never sent in Demo Mode.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>

      {/* Experiment Configuration Wizard Modal */}
      {isWizardOpen && (
        <Suspense fallback={null}>
          <ExperimentWizard
            isOpen={isWizardOpen}
            onClose={() => setIsWizardOpen(false)}
            onLaunch={handleStartRun}
            adapters={adapters}
            isSystemRunning={status === 'running'}
            isDemoMode={isDemo}
          />
        </Suspense>
      )}
    </div>
  );
}
