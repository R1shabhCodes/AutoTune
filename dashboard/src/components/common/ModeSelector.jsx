import React from 'react';
import { Database, Radio, CloudOff, Loader2, Moon } from 'lucide-react';

/**
 * Compact Mode Selector & Connectivity Pill for Navbar and Console Header.
 * Strictly separates Demo Mode (local fixtures) from Live Mode (FastAPI backend).
 */
export default function ModeSelector({
  dataMode = 'demo',
  backendStatus = 'idle',
  onSelectMode,
  compact = false
}) {
  const isDemo = dataMode === 'demo';

  const getLiveStatusLabel = () => {
    switch (backendStatus) {
      case 'connecting':
        return 'Connecting…';
      case 'online':
        return 'Live online';
      case 'sleeping':
        return 'Backend sleeping';
      case 'unavailable':
        return 'Backend unavailable';
      default:
        return 'Live';
    }
  };

  return (
    <div className="mode-selector-wrap">
      <div
        className="mode-segmented-control"
        role="group"
        aria-label="Data source mode"
        title="Switch between instant simulated Demo Mode and Live Backend Mode"
      >
        <button
          type="button"
          className={`mode-seg-btn ${isDemo ? 'is-active is-demo' : ''}`}
          onClick={() => onSelectMode && onSelectMode('demo')}
          aria-pressed={isDemo}
        >
          <Database size={12} />
          <span>Demo</span>
        </button>
        <button
          type="button"
          className={`mode-seg-btn ${!isDemo ? 'is-active is-live' : ''}`}
          onClick={() => onSelectMode && onSelectMode('live')}
          aria-pressed={!isDemo}
        >
          {!isDemo && backendStatus === 'connecting' ? (
            <Loader2 size={12} className="animate-spin" />
          ) : !isDemo && backendStatus === 'sleeping' ? (
            <Moon size={12} />
          ) : !isDemo && backendStatus === 'unavailable' ? (
            <CloudOff size={12} />
          ) : (
            <Radio size={12} />
          )}
          <span>Live</span>
        </button>
      </div>

      {!compact && (
        <span
          className={`mode-state-badge ${isDemo ? 'is-demo' : `is-${backendStatus}`}`}
          title={isDemo ? 'Simulated sample fixtures (zero backend calls)' : `Backend connectivity: ${backendStatus}`}
        >
          {isDemo ? 'Demo · Simulated' : getLiveStatusLabel()}
        </span>
      )}
    </div>
  );
}
