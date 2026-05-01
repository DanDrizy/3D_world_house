import { useRef, useState, useCallback } from "react";
import { useThreeScene } from "./useThreeScene";
import "./App.css";

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [dayNight, setDayNight] = useState(1);
  const [showHelp, setShowHelp] = useState(true);

  useThreeScene(canvasRef, dayNight);

  const handleSlider = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setDayNight(parseFloat(e.target.value));
  }, []);

  const isDay = dayNight > 0.5;
  const timeLabel =
    dayNight < 0.15
      ? "Midnight"
      : dayNight < 0.35
        ? "Night"
        : dayNight < 0.55
          ? "Dusk / Dawn"
          : dayNight < 0.75
            ? "Golden Hour"
            : "Midday";

  const sunPos = `${dayNight * 100}%`;

  return (
    <div className="app">
      <canvas ref={canvasRef} className="three-canvas" />

      {showHelp && (
        <div className="help-overlay" onClick={() => setShowHelp(false)}>
          <div className="help-card">
            <div className="help-icon">🏠</div>
            <h2>House Viewer</h2>
            <p>Click anywhere on the scene to enter first-person mode</p>
            <div className="controls-grid">
              <kbd>W A S D</kbd>
              <span>Move</span>
              <kbd>Mouse</kbd>
              <span>Look around</span>
              <kbd>Space</kbd>
              <span>Move up</span>
              <kbd>Q / Ctrl</kbd>
              <span>Move down</span>
              <kbd>Shift</kbd>
              <span>Sprint</span>
              <kbd>Esc</kbd>
              <span>Exit camera</span>
            </div>
            <button className="start-btn">Click to Start →</button>
          </div>
        </div>
      )}

      <div className="ui-panel">
        <div className="time-track">
          <div className="celestial-track">
            <div
              className={`celestial-body ${isDay ? "sun" : "moon"}`}
              style={{ left: sunPos }}
            />
          </div>
          <div className="slider-row">
            <span className="icon">🌙</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.001}
              value={dayNight}
              onChange={handleSlider}
              className="day-night-slider"
            />
            <span className="icon">☀️</span>
          </div>
          <div className="time-label">{timeLabel}</div>
        </div>
      </div>

      <div className="esc-hint">Press ESC to release cursor</div>
    </div>
  );
}
