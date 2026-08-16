import { useCallback, useEffect, useRef, useState } from "react";
import type p5 from "p5";

const INTRO_DURATION = 5200;

type Particle = {
  angle: number;
  radius: number;
  speed: number;
  size: number;
  phase: number;
};

export function StartupAnimation({ onFinished }: { onFinished: () => void }) {
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const finishedRef = useRef(false);
  const [exiting, setExiting] = useState(false);

  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setExiting(true);
    window.setTimeout(onFinished, 620);
  }, [onFinished]);

  useEffect(() => {
    const host = canvasHostRef.current;
    if (!host) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const duration = reducedMotion ? 1100 : INTRO_DURATION;
    const startedAt = performance.now();
    const particles: Particle[] = Array.from({ length: reducedMotion ? 24 : 86 }, (_, index) => ({
      angle: (index / (reducedMotion ? 24 : 86)) * Math.PI * 2,
      radius: 120 + (index % 9) * 24,
      speed: 0.00012 + (index % 7) * 0.000018,
      size: 1.2 + (index % 4) * 0.65,
      phase: (index * 1.618) % Math.PI,
    }));

    let instance: p5 | null = null;
    let cancelled = false;

    const sketch = (s: p5) => {
      const easeOut = (value: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, value)), 3);
      const range = (progress: number, start: number, end: number) =>
        easeOut((progress - start) / (end - start));

      s.setup = () => {
        const canvas = s.createCanvas(host.clientWidth, host.clientHeight);
        canvas.parent(host);
        s.pixelDensity(Math.min(window.devicePixelRatio || 1, 2));
        s.strokeCap(s.ROUND);
      };

      s.windowResized = () => s.resizeCanvas(host.clientWidth, host.clientHeight);

      s.draw = () => {
        const elapsed = performance.now() - startedAt;
        const progress = Math.min(1, elapsed / duration);
        const width = s.width;
        const height = s.height;
        const cx = width / 2;
        const cy = height / 2;

        s.background(8, 11, 13);

        const context = s.drawingContext as CanvasRenderingContext2D;
        const glow = context.createRadialGradient(cx, cy, 20, cx, cy, Math.max(width, height) * 0.64);
        glow.addColorStop(0, "rgba(25, 123, 116, 0.26)");
        glow.addColorStop(0.48, "rgba(13, 54, 53, 0.14)");
        glow.addColorStop(1, "rgba(8, 11, 13, 0)");
        context.fillStyle = glow;
        s.noStroke();
        s.rect(0, 0, width, height);

        const gridAlpha = 25 * (1 - range(progress, 0.78, 1));
        s.stroke(76, 202, 188, gridAlpha);
        s.strokeWeight(1);
        const spacing = 52;
        const drift = (elapsed * 0.008) % spacing;
        for (let x = -spacing + drift; x < width + spacing; x += spacing) s.line(x, 0, x, height);
        for (let y = -spacing + drift; y < height + spacing; y += spacing) s.line(0, y, width, y);

        const particleIn = range(progress, 0, 0.34);
        const particleOut = 1 - range(progress, 0.72, 1);
        particles.forEach((particle, index) => {
          const orbit = particle.radius * (1.18 - particleIn * 0.28);
          const angle = particle.angle + elapsed * particle.speed;
          const wobble = Math.sin(elapsed * 0.0016 + particle.phase) * 10;
          const x = cx + Math.cos(angle) * (orbit + wobble);
          const y = cy + Math.sin(angle) * (orbit * 0.58 + wobble * 0.4);
          const alpha = (55 + (index % 5) * 20) * particleIn * particleOut;
          s.noStroke();
          s.fill(index % 8 === 0 ? 246 : 75, index % 8 === 0 ? 200 : 210, index % 8 === 0 ? 95 : 194, alpha);
          s.circle(x, y, particle.size * (0.8 + particleIn));
        });

        const waveIn = range(progress, 0.18, 0.42);
        const waveOut = 1 - range(progress, 0.64, 0.86);
        const waveAlpha = waveIn * waveOut;
        const surfaceY = cy + 38;
        const waveWidth = Math.min(720, width * 0.68);
        for (let layer = 0; layer < 3; layer += 1) {
          s.noFill();
          s.stroke(
            layer === 1 ? 246 : 70,
            layer === 1 ? 200 : 214,
            layer === 1 ? 95 : 202,
            (layer === 1 ? 70 : 125) * waveAlpha,
          );
          s.strokeWeight(layer === 0 ? 1.8 : 1);
          s.beginShape();
          for (let x = -waveWidth / 2; x <= waveWidth / 2; x += 8) {
            const edgeFade = Math.pow(Math.cos((x / waveWidth) * Math.PI), 2);
            const amplitude = (8 - layer * 1.8) * edgeFade * (1 - waveIn * 0.35);
            const y = surfaceY + layer * 7
              + Math.sin(x * (0.027 + layer * 0.004) + elapsed * (0.0042 - layer * 0.0006)) * amplitude;
            s.vertex(cx + x, y);
          }
          s.endShape();
        }

        const splashProgress = range(progress, 0.28, 0.55);
        for (let drop = 0; drop < 16; drop += 1) {
          const spread = ((drop % 8) - 3.5) * 34;
          const lift = Math.sin(splashProgress * Math.PI) * (20 + (drop % 5) * 7);
          const driftX = Math.sin(drop * 2.17) * 12 * splashProgress;
          const dropAlpha = 150 * Math.sin(splashProgress * Math.PI) * waveOut;
          s.noStroke();
          s.fill(83, 224, 210, dropAlpha);
          s.ellipse(cx + spread + driftX, surfaceY - lift, 2 + (drop % 3), 4 + (drop % 4));
        }

        if (progress >= 1) {
          s.noLoop();
          finish();
        }
      };
    };

    void import("p5").then(({ default: P5 }) => {
      P5.disableFriendlyErrors = true;
      if (!cancelled) instance = new P5(sketch);
    });

    return () => {
      cancelled = true;
      instance?.remove();
    };
  }, [finish]);

  return (
    <div className={`startup-animation${exiting ? " is-exiting" : ""}`} role="dialog" aria-label="PDF Guard Remover 正在启动">
      <div ref={canvasHostRef} className="startup-animation-canvas" aria-hidden="true" />
      <div className="startup-animation-copy">
        <div className="startup-animation-kicker"><span /> SECURE DOCUMENT WORKSPACE</div>
        <div className="startup-animation-title-stage">
          <h1>PDF Guard Remover</h1>
        </div>
        <p>权限解密、水印去除一站式服务助手</p>
      </div>
      <button type="button" className="startup-animation-skip" onClick={finish}>跳过开场</button>
      <div className="startup-animation-progress" aria-hidden="true"><span /></div>
    </div>
  );
}
