import { Loader2 } from 'lucide-react';
import { useServerStarting } from '../../services/server';

/** Shown on every page while people have to wait for a sleeping server. */
export const ServerStarting = () => {
  const isStarting = useServerStarting();
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex justify-center p-4 font-sans">
      {isStarting && (
        <div className="flex max-w-md items-start gap-3 rounded-xl border border-cyber-cyan/40 bg-void-900 px-4 py-3 text-sm text-slate-100 shadow-2xl">
          <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-cyber-cyan motion-reduce:animate-none" aria-hidden="true" />
          <p>
            <strong className="font-semibold text-white">The server is starting.</strong> It sleeps when nobody uses it. This usually takes less than a minute, and then everything continues by itself.
          </p>
        </div>
      )}
    </div>
  );
};
