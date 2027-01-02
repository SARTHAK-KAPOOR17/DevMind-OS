import { useEffect, useRef } from 'react';
import { createBlastScene } from './scene';

/** The project as crystals behind the landing page. `onReady` gets what the page needs to break a file. */
export default function BlastScene({ onReady, onChange, onFail }) {
  const holder = useRef(null);
  const label = useRef(null);

  useEffect(() => {
    // Each run needs its own canvas: a canvas whose picture was ended can't start again.
    const canvas = document.createElement('canvas');
    canvas.className = 'block w-full h-full';
    holder.current.append(canvas);
    let scene = null;
    try {
      scene = createBlastScene(canvas, label.current, {
        isCalm: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        onChange,
      });
      onReady(scene);
    } catch (error) {
      console.warn('The 3D picture could not start:', error.message);
      onFail();
    }
    return () => {
      scene?.dispose();
      canvas.remove();
      onReady(null);
    };
  }, [onReady, onChange, onFail]);

  return (
    <div ref={holder} aria-hidden="true" className="fixed inset-0 z-0 pointer-events-none">
      <span ref={label} className="absolute left-0 top-0 z-10 rounded bg-void-950/85 px-2 py-0.5 font-mono text-[11px] text-rose-300 opacity-0 transition-opacity" />
    </div>
  );
}
