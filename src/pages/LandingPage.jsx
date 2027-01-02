import { lazy, Suspense, useCallback, useState } from 'react';
import { PublicNavbar } from '../components/layout/PublicNavbar';
import { Hero } from '../components/landing/Hero';
import { Features } from '../components/landing/Features';
import { InteractiveDemo } from '../components/landing/InteractiveDemo';
import { Pricing } from '../components/landing/Pricing';
import { Footer } from '../components/landing/Footer';
import { AmbientCanvas } from '../components/ui/AmbientCanvas';

// three.js is large, and only this page needs it.
const BlastScene = lazy(() => import('../components/landing/blast/BlastScene'));

export const LandingPage = () => {
  const [blast, setBlast] = useState(null);
  const [change, setChange] = useState(null);
  const [hasFailed, setHasFailed] = useState(false);
  const fail = useCallback(() => setHasFailed(true), []);

  return (
    <div className="min-h-screen bg-void-950 text-slate-100 font-sans relative overflow-x-hidden">
      {hasFailed ? (
        <AmbientCanvas />
      ) : (
        <Suspense fallback={null}>
          <BlastScene onReady={setBlast} onChange={setChange} onFail={fail} />
        </Suspense>
      )}
      <div className="relative z-10">
        <PublicNavbar />
        <main>
          <Hero blast={blast} change={change} />
          <Features />
          <InteractiveDemo />
          <Pricing />
        </main>
        <Footer />
      </div>
    </div>
  );
};
